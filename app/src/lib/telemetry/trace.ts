/**
 * G46 - structured client traces.
 *
 * A run's trace is the ordered stream the G8 trace viewer replays: agent steps, tool calls,
 * handoffs and the like, posted to `POST /api/traces` with a `runId`. The client already knows
 * the run id (the AG-UI run and the trace share it) and the events it sees; this is the thin
 * recorder that batches them and posts them once per run, never blocking the turn.
 *
 * Each recorded event is `{ kind, event }` where `kind` is a short label ("agent.step",
 * "tool.call", "turn.done", ...) and `event` is a small JSON object. A failed POST is retried on
 * the next flush and dropped after a bounded number of attempts - a trace is observability, not
 * the turn itself.
 */

export type TraceEventInput = { kind: string; event: Record<string, unknown> };

export type TraceRecorder = {
  record(kind: string, event?: Record<string, unknown>): void;
  flush(): Promise<boolean>;
  pending(): TraceEventInput[];
  readonly runId: string;
};

const MAX_PENDING = 200;

/** The real transport: one JSON POST to the G8 trace endpoint. */
async function postTrace(
  runId: string,
  events: TraceEventInput[],
  threadId?: string | null,
): Promise<boolean> {
  const response = await fetch("/api/traces", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runId,
      ...(threadId ? { threadId } : {}),
      events,
    }),
  });
  return response.ok;
}

export function createTraceRecorder(options: {
  runId: string;
  threadId?: string | null;
  send?: (
    runId: string,
    events: TraceEventInput[],
    threadId?: string | null,
  ) => Promise<boolean>;
}): TraceRecorder {
  const send = options.send ?? postTrace;
  let pending: TraceEventInput[] = [];
  let inFlight: Promise<boolean> | null = null;

  const recorder: TraceRecorder = {
    runId: options.runId,
    record(kind, event = {}) {
      if (pending.length >= MAX_PENDING) return;
      pending.push({ kind: kind.slice(0, 120), event });
    },
    pending() {
      return [...pending];
    },
    flush() {
      if (inFlight) return inFlight;
      if (pending.length === 0) return Promise.resolve(true);
      const batch = pending;
      pending = [];
      inFlight = send(options.runId, batch, options.threadId ?? null)
        .catch(() => false)
        .then((ok) => {
          inFlight = null;
          // A failed batch goes back to the head so the next flush carries it, but only while
          // there is room; the cap bounds what a permanently failing endpoint can hold.
          if (!ok) pending = [...batch, ...pending].slice(-MAX_PENDING);
          return ok;
        });
      return inFlight;
    },
  };
  return recorder;
}
