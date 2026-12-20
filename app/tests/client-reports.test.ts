import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  breadcrumbs,
  captureReport,
  createTraceRecorder,
  flushSpool,
  installClientReports,
  newReportId,
  readSpool,
  record,
  resetClientReportsForTests,
} from "@/lib/telemetry";
import { settleReactWork } from "./settle-react-work";

/**
 * G46 client telemetry: the spool survives a crash, the ack drops what the server stored, and the
 * trace recorder batches structured events to the G8 trace endpoint.
 *
 * The harness is this repository's: GlobalRegistrator in beforeAll/afterAll, cleanup in afterEach.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => resetClientReportsForTests());
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

test("a crash report lands in the spool with its breadcrumb trail", () => {
  record("info", "opened /channel/new");
  record("warn", "slow network");
  const report = captureReport("crash", new Error("boom"), {
    client: "web test",
  });

  expect(report.kind).toBe("crash");
  expect(report.message).toBe("boom");
  expect(report.stack).toContain("boom");
  expect(report.breadcrumbs.map((b) => b.message)).toEqual([
    "opened /channel/new",
    "slow network",
  ]);
  expect(readSpool()).toHaveLength(1);
  expect(readSpool()[0]?.id).toBe(report.id);
});

test("an ANR report is captured with kind anr", () => {
  const report = captureReport(
    "anr",
    new Error("main thread unresponsive for 5000ms"),
  );
  expect(report.kind).toBe("anr");
  expect(readSpool()[0]?.kind).toBe("anr");
});

test("flush drops only the reports the server acknowledged, and keeps the rest", async () => {
  const first = captureReport("crash", new Error("one"));
  const second = captureReport("crash", new Error("two"));
  const seen: string[] = [];

  const result = await flushSpool(async (report) => {
    seen.push(report.id);
    // The second one is "lost" on the wire this round.
    return report.id === first.id;
  });

  expect(seen).toEqual([first.id, second.id]);
  expect(result.acked).toEqual([first.id]);
  expect(result.remaining).toBe(1);
  expect(readSpool().map((r) => r.id)).toEqual([second.id]);
});

test("a replay of an already-acked id is not re-sent after the spool was drained", async () => {
  captureReport("crash", new Error("once"));
  const first = await flushSpool(async () => true);
  expect(first.acked).toHaveLength(1);
  expect(readSpool()).toHaveLength(0);

  const again = await flushSpool(async () => true);
  expect(again.sent).toBe(0);
  expect(again.remaining).toBe(0);
});

test("a throwing transport keeps the spool intact for the next visit", async () => {
  captureReport("crash", new Error("offline"));
  const result = await flushSpool(async () => {
    throw new Error("network down");
  });
  expect(result.remaining).toBe(1);
  expect(readSpool()).toHaveLength(1);
});

test("the window-level reporter turns an uncaught error into a crash report", async () => {
  const sent: string[] = [];
  const dispose = installClientReports({
    send: async (report) => {
      sent.push(report.id);
      return true;
    },
    heartbeatMs: 60_000,
  });
  try {
    const event = new ErrorEvent("error", {
      message: "uncaught boom",
      error: new Error("uncaught boom"),
    });
    window.dispatchEvent(event);
    await settleReactWork();
    expect(sent).toHaveLength(1);
    expect(readSpool()).toHaveLength(0);
  } finally {
    dispose();
  }
});

test("report ids are unique", () => {
  const ids = new Set(Array.from({ length: 50 }, () => newReportId()));
  expect(ids.size).toBe(50);
});

test("the trace recorder batches events and posts them once per run", async () => {
  const batches: { runId: string; kinds: string[] }[] = [];
  const recorder = createTraceRecorder({
    runId: "run-1",
    threadId: "thread-1",
    send: async (runId, events) => {
      batches.push({ runId, kinds: events.map((e) => e.kind) });
      return true;
    },
  });

  recorder.record("agent.step", { step: 1 });
  recorder.record("tool.call", { tool: "search" });
  expect(recorder.pending()).toHaveLength(2);

  const ok = await recorder.flush();
  expect(ok).toBe(true);
  expect(batches).toEqual([
    { runId: "run-1", kinds: ["agent.step", "tool.call"] },
  ]);
  expect(recorder.pending()).toHaveLength(0);
});

test("a failed trace flush keeps the batch for the next attempt", async () => {
  let fail = true;
  const recorder = createTraceRecorder({
    runId: "run-2",
    send: async () => !fail,
  });
  recorder.record("agent.step");
  expect(await recorder.flush()).toBe(false);
  expect(recorder.pending()).toHaveLength(1);

  fail = false;
  expect(await recorder.flush()).toBe(true);
  expect(recorder.pending()).toHaveLength(0);
});

test("breadcrumbs are bounded", () => {
  for (let i = 0; i < 80; i++) record("info", `line ${i}`);
  expect(breadcrumbs()).toHaveLength(40);
  expect(breadcrumbs()[0]?.message).toBe("line 40");
});
