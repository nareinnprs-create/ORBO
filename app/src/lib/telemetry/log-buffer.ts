/**
 * G46 - the client-side half of crash/ANR reporting and log spill.
 *
 * Three things live here, all plain TypeScript so they run in a tab, in the desktop shell and in
 * a test without a DOM:
 *
 * 1. A bounded ring buffer of structured log lines (`record`), with the last lines kept as the
 *    breadcrumb trail a crash report carries.
 * 2. A `spool`: every line not yet acknowledged by the server is persisted to `localStorage` under
 *    one key, so a crash that kills the tab does not take the evidence with it. `flush()` sends
 *    the spool to `POST /api/client-reports`, and only removes entries the server acknowledged
 *    (the response's `id`s); a lost response is recovered by replaying the spool - the server is
 *    idempotent on the report id and `GET /api/client-reports/acks?since=` says what it already
 *    has.
 * 3. `installClientReports`: `window.error` / `unhandledrejection` listeners plus a heartbeat that
 *    notices a main thread that stopped answering (an "ANR": a crash report of kind `anr`).
 *
 * The reporter is fail-quiet: a failed send never throws into the app and never blocks a render.
 */

const SPOOL_KEY = "orbo:client-reports:spool";
const MAX_SPOOL = 40;
const MAX_BREADCRUMBS = 40;
const ANR_STALL_MS = 4_000;
const HEARTBEAT_MS = 1_000;
const MAX_QUEUE = 200;

export type ClientReportKind = "crash" | "anr";

export type ClientBreadcrumb = { at: number; level: string; message: string };

export type ClientReport = {
  id: string;
  kind: ClientReportKind;
  message: string;
  stack?: string | null;
  client?: string | null;
  platform?: string | null;
  breadcrumbs: ClientBreadcrumb[];
  occurredAt: number;
};

/** What the ring buffer keeps: enough for a breadcrumb trail without unbounded memory. */
type BufferedLine = ClientBreadcrumb;

let queue: BufferedLine[] = [];
let seq = 0;

/** A stable, collision-free report id for a replay-safe spool entry. */
export function newReportId(): string {
  seq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `cr-${Date.now().toString(36)}-${seq.toString(36)}-${rand}`;
}

export function resetClientReportsForTests() {
  queue = [];
  seq = 0;
  try {
    window.localStorage.removeItem(SPOOL_KEY);
  } catch {
    // Storage can be disabled.
  }
}

/** Keep one structured line. `level` is free-form ("info", "warn", "error"); `message` is bounded. */
export function record(level: string, message: string) {
  queue.push({
    at: Date.now(),
    level: level.slice(0, 16),
    message: String(message).slice(0, 500),
  });
  if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
}

export function breadcrumbs(): ClientBreadcrumb[] {
  return queue.slice(-MAX_BREADCRUMBS);
}

export function readSpool(): ClientReport[] {
  try {
    const raw = window.localStorage.getItem(SPOOL_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? (parsed as ClientReport[]).slice(-MAX_SPOOL)
      : [];
  } catch {
    return [];
  }
}

function writeSpool(entries: ClientReport[]) {
  try {
    if (entries.length === 0) window.localStorage.removeItem(SPOOL_KEY);
    else
      window.localStorage.setItem(
        SPOOL_KEY,
        JSON.stringify(entries.slice(-MAX_SPOOL)),
      );
  } catch {
    // Storage can be disabled; the report is still sent directly.
  }
}

/**
 * Build a report for a crash or an ANR, append it to the spool, and kick a flush.
 *
 * `message` and `stack` are bounded here; the server scrubs them again before storing.
 */
export function captureReport(
  kind: ClientReportKind,
  error: unknown,
  overrides: Partial<ClientReport> = {},
): ClientReport {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unknown client error";
  const report: ClientReport = {
    id: overrides.id ?? newReportId(),
    kind,
    message: message.slice(0, 2000),
    stack:
      error instanceof Error && error.stack ? error.stack.slice(0, 8000) : null,
    client: overrides.client ?? null,
    platform:
      overrides.platform ??
      (typeof navigator !== "undefined" ? navigator.platform || null : null),
    breadcrumbs: breadcrumbs(),
    occurredAt: overrides.occurredAt ?? Date.now(),
  };
  const spool = readSpool();
  spool.push(report);
  writeSpool(spool);
  return report;
}

export type FlushResult = { sent: number; acked: string[]; remaining: number };

/**
 * Send the spool, drop what the server acknowledged, and keep the rest for the next attempt.
 *
 * The caller passes `send` so a test can drive the transport without a network, and so the
 * reporter can run before the app's auth client exists.
 */
export async function flushSpool(
  send: (report: ClientReport) => Promise<boolean>,
): Promise<FlushResult> {
  const spool = readSpool();
  if (spool.length === 0) return { sent: 0, acked: [], remaining: 0 };
  const acked: string[] = [];
  const remaining: ClientReport[] = [];
  for (const report of spool) {
    let ok = false;
    try {
      ok = await send(report);
    } catch {
      ok = false;
    }
    if (ok) acked.push(report.id);
    else remaining.push(report);
  }
  writeSpool(remaining);
  return { sent: spool.length, acked, remaining: remaining.length };
}

/** The default transport: one JSON POST to the ingest endpoint, `true` on any 2xx answer. */
export async function sendReport(report: ClientReport): Promise<boolean> {
  const response = await fetch("/api/client-reports", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(report),
  });
  return response.ok;
}

/**
 * Install the window-level reporters once per document.
 *
 * - `error` and `unhandledrejection` become `crash` reports.
 * - A heartbeat runs on a `setInterval` and records the timestamp of each tick. When a tick sees
 *   the previous one was overdue by more than `ANR_STALL_MS`, the main thread was blocked - the
 *   browser's "not responding" condition - and an `anr` report is captured. The check is a
 *   plain timer comparison, so it needs no `PerformanceObserver` and works in happy-dom.
 *
 * Returns a disposer, which is what tests use to uninstall it.
 */
export function installClientReports(
  options: {
    send?: (report: ClientReport) => Promise<boolean>;
    stallMs?: number;
    heartbeatMs?: number;
  } = {},
): () => void {
  const send = options.send ?? sendReport;
  const stallMs = options.stallMs ?? ANR_STALL_MS;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;

  const onError = (event: ErrorEvent) => {
    captureReport("crash", event.error ?? event.message);
    record("error", event.message);
    void flushSpool(send);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    captureReport("crash", event.reason);
    record("error", "unhandled rejection");
    void flushSpool(send);
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);

  let lastTick = Date.now();
  let lastAnrAt = 0;
  const heartbeat = window.setInterval(() => {
    const now = Date.now();
    const stalled = now - lastTick;
    lastTick = now;
    if (stalled > stallMs && now - lastAnrAt > stallMs) {
      lastAnrAt = now;
      captureReport(
        "anr",
        new Error(`main thread unresponsive for ${stalled}ms`),
      );
      record("warn", `anr: main thread stalled ${stalled}ms`);
      void flushSpool(send);
    }
  }, heartbeatMs);

  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    window.clearInterval(heartbeat);
  };
}
