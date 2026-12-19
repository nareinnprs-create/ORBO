import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import type { WorkItem, WorkQueue } from "../src/work/queue";
import {
  configured,
  evidenceBrief,
  MAX_RESEARCH_SOURCES,
  parallelSources,
  type ResearchRequest,
  type ResearchTransport,
  requestedUrls,
  runResearchTask,
  selectParallelConnector,
  sourcesFromResult,
} from "../src/work/research";
import {
  createResearchRoutes,
  receiptDetail,
} from "../src/work/research-routes";
import {
  offerResearch,
  researchPayload,
  runClaimedResearch,
  startResearchSweep,
  sweepResearch,
} from "../src/work/research-runner";
import type { Task, TaskLedger, TaskReceipt, TaskRun } from "../src/work/tasks";

/**
 * The research pipeline and its Work producer/runner (WS-04; 08 §2; 09 §2).
 *
 * No database, no network and no vendor: the transport is a stub recording each governed call,
 * and the ledger/queue are in-memory fakes over the real interfaces. What is under test is the
 * contract — sample vs live, requested URLs, evidence-only brief with limitations, governed
 * transport routing (authenticated Parallel preferred), offer/start/finish/receipt discipline,
 * idempotent replay, and a failure that is a row rather than a throw.
 */

function memoryLedger(
  now: () => Date = () => new Date("2026-12-19T00:00:00.000Z"),
) {
  const tasks = new Map<string, Task>();
  const runs = new Map<string, TaskRun>();
  const receipts = new Map<string, TaskReceipt>();
  let n = 0;
  const ledger: TaskLedger = {
    async offer(input) {
      for (const task of tasks.values())
        if (task.key === input.key) return { task, offered: false };
      const task: Task = {
        id: `task_${++n}`,
        key: input.key,
        producer: input.producer,
        scheduledFor: input.scheduledFor,
        status: "open",
        createdAt: now(),
      };
      tasks.set(task.id, task);
      return { task, offered: true };
    },
    async startRun(taskId) {
      const task = tasks.get(taskId);
      if (!task) throw new Error("That task does not exist.");
      if (task.status !== "open") throw new Error("That task has already run.");
      task.status = "running";
      const run: TaskRun = {
        id: `run_${++n}`,
        taskId,
        status: "running",
        startedAt: now(),
        finishedAt: null,
        error: null,
      };
      runs.set(run.id, run);
      return run;
    },
    async finishRun(runId, status, error) {
      const run = runs.get(runId);
      if (!run) throw new Error("That run does not exist.");
      if (run.status !== "running") return run;
      run.status = status;
      run.finishedAt = now();
      run.error = error ?? null;
      const task = tasks.get(run.taskId);
      if (task) task.status = status;
      return run;
    },
    async recordReceipt(runId, input) {
      for (const receipt of receipts.values())
        if (receipt.runId === runId) return receipt;
      const run = runs.get(runId);
      if (!run) throw new Error("That run does not exist.");
      if (run.status === "running")
        throw new Error("an open run has no outcome to receipt");
      const receipt: TaskReceipt = {
        id: `receipt_${++n}`,
        taskId: run.taskId,
        runId,
        kind: "receipt",
        title: input.title,
        detail: input.detail,
        at: now(),
      };
      receipts.set(receipt.id, receipt);
      return receipt;
    },
    async runForTask(taskId) {
      return [...runs.values()].find((run) => run.taskId === taskId) ?? null;
    },
    async receiptForRun(runId) {
      return (
        [...receipts.values()].find((receipt) => receipt.runId === runId) ??
        null
      );
    },
    async setReceiptDetail(receiptId, detail) {
      const receipt = receipts.get(receiptId);
      if (receipt) receipts.set(receiptId, { ...receipt, detail });
    },
    async counts() {
      return { tasks: tasks.size, runs: runs.size, receipts: receipts.size };
    },
  };
  return { ledger, tasks, runs, receipts };
}

function memoryQueue() {
  const items = new Map<
    string,
    { kind: string; key: string; payload: Record<string, unknown> }
  >();
  const finished: string[] = [];
  const released: string[] = [];
  const queue: WorkQueue = {
    async offer(item) {
      if (items.has(`${item.kind}:${item.key}`)) return "already";
      items.set(`${item.kind}:${item.key}`, {
        kind: item.kind,
        key: item.key,
        payload: item.payload ?? {},
      });
      return "queued";
    },
    async claim(input) {
      const claimed: WorkItem[] = [];
      for (const item of items.values()) {
        if (claimed.length >= (input.limit ?? 1)) break;
        if (item.kind !== input.kind) continue;
        if (finished.includes(item.key)) continue;
        claimed.push({ ...item, attempts: 1 });
      }
      return claimed;
    },
    async renew() {
      return true;
    },
    async finish(input) {
      finished.push(input.key);
      return true;
    },
    async release(input) {
      released.push(input.key);
      return true;
    },
    async purge() {
      return 0;
    },
  };
  return { queue, items, finished, released };
}

type Call = { ref: string; args: Record<string, unknown> };

function stubTransport(
  options: {
    search?: unknown;
    fetch?: unknown;
    granted?: string[];
    servers?: { id: string; title: string; url: string }[];
    fail?: string;
  } = {},
) {
  const calls: Call[] = [];
  const transport: ResearchTransport = {
    async callTool(input) {
      calls.push({ ref: input.ref, args: input.args });
      if (options.fail && input.ref.includes(options.fail))
        return { text: "provider exploded", isError: true };
      const payload = input.ref.endsWith("web_search")
        ? (options.search ?? {
            results: [
              {
                url: "https://a.example/1",
                title: "A",
                excerpts: ["alpha evidence"],
              },
            ],
          })
        : (options.fetch ?? {
            results: [
              {
                url: "https://a.example/1",
                title: "A",
                excerpts: ["alpha evidence from the page"],
              },
            ],
          });
      return { text: JSON.stringify(payload), isError: false };
    },
    async listForAgent() {
      return {
        tools: (
          options.granted ?? ["parallel/web_search", "parallel/web_fetch"]
        ).map((ref) => ({ ref, toolName: ref.split("/")[1] ?? ref })),
      };
    },
    async listServers() {
      return (
        options.servers ?? [
          {
            id: "parallel",
            title: "Parallel Search",
            url: "https://search.parallel.ai/mcp",
          },
        ]
      );
    },
  };
  return { transport, calls };
}

describe("requestedUrls", () => {
  test("extracts sentence URLs without trailing punctuation", () => {
    expect(
      requestedUrls("Read https://example.com/a, then https://example.org/b."),
    ).toEqual(["https://example.com/a", "https://example.org/b"]);
  });

  test("splits markdown link labels from their destinations and de-duplicates", () => {
    expect(
      requestedUrls(
        "[https://a.example](https://b.example) and https://a.example",
      ),
    ).toEqual(["https://a.example", "https://b.example"]);
  });

  test("drops an unbalanced closing bracket", () => {
    expect(requestedUrls("(see https://example.com/page)")).toEqual([
      "https://example.com/page",
    ]);
  });
});

describe("sourcesFromResult", () => {
  test("reads structuredContent and keeps at most five sources", () => {
    const results = Array.from({ length: 7 }, (_, i) => ({
      url: `https://s${i}.example/`,
      title: `S${i}`,
      excerpts: [`text ${i}`],
    }));
    const sources = sourcesFromResult({ structuredContent: { results } });
    expect(sources).toHaveLength(MAX_RESEARCH_SOURCES);
    expect(sources[0]).toEqual({
      title: "S0",
      url: "https://s0.example/",
      text: "text 0",
    });
  });

  test("reads a JSON text part when there is no structured content", () => {
    const sources = sourcesFromResult({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            results: [{ url: "https://x.example/", excerpts: ["from text"] }],
          }),
        },
      ],
    });
    expect(sources).toEqual([
      {
        title: "https://x.example/",
        url: "https://x.example/",
        text: "from text",
      },
    ]);
  });

  test("discards malformed, credential-bearing and empty sources with a warning", () => {
    const warnings: string[] = [];
    const sources = sourcesFromResult(
      {
        structuredContent: {
          results: [
            {
              url: "https://user:pass@x.example/",
              excerpts: ["no credentials"],
            },
            { url: "https://empty.example/", excerpts: ["  "] },
            { url: "ftp://x.example/", excerpts: ["not http"] },
            { url: "https://ok.example/", excerpts: ["kept"] },
          ],
          errors: [{ message: "one page failed" }],
        },
      },
      (line) => warnings.push(line),
    );
    expect(sources.map((source) => source.url)).toEqual([
      "https://ok.example/",
    ]);
    expect(warnings.some((line) => line.includes("3 malformed or empty"))).toBe(
      true,
    );
    expect(
      warnings.some((line) => line.includes("1 source extraction error")),
    ).toBe(true);
  });

  test("an isError result is a failure, not an empty list", () => {
    expect(() => sourcesFromResult({ isError: true })).toThrow(
      /could not complete/,
    );
  });

  test("invalid JSON is refused", () => {
    expect(() =>
      sourcesFromResult({ content: [{ type: "text", text: "not json" }] }),
    ).toThrow(/invalid response/);
  });
});

describe("selectParallelConnector", () => {
  test("prefers the authenticated connector when both are granted", async () => {
    const { transport } = stubTransport({
      servers: [
        { id: "parallel", title: "Parallel", url: "" },
        { id: "parallel-authenticated", title: "Parallel (key)", url: "" },
      ],
      granted: [
        "parallel/web_search",
        "parallel/web_fetch",
        "parallel-authenticated/web_search",
        "parallel-authenticated/web_fetch",
      ],
    });
    expect(await selectParallelConnector(transport, "bot")).toBe(
      "parallel-authenticated",
    );
  });

  test("falls back to anonymous and refuses when a tool is not granted", async () => {
    const anonymous = stubTransport({
      servers: [
        { id: "parallel", title: "Parallel", url: "" },
        { id: "parallel-authenticated", title: "Parallel (key)", url: "" },
      ],
      granted: [
        "parallel/web_search",
        "parallel/web_fetch",
        "parallel-authenticated/web_search",
      ],
    });
    expect(await selectParallelConnector(anonymous.transport, "bot")).toBe(
      "parallel",
    );
    const none = stubTransport({ granted: ["parallel/web_search"] });
    expect(await selectParallelConnector(none.transport, "bot")).toBeNull();
  });
});

describe("parallelSources through the governed transport", () => {
  test("searches then fetches through the granted connector", async () => {
    const { transport, calls } = stubTransport();
    const pages = await parallelSources({
      transport,
      botId: "bot-1",
      actorId: "actor-1",
      objective: "What is new in batteries?",
      sessionId: "session-1",
    });
    expect(pages).toHaveLength(1);
    expect(calls.map((call) => call.ref)).toEqual([
      "parallel/web_search",
      "parallel/web_fetch",
    ]);
    expect(calls[0]?.args.session_id).toBe("session-1");
    expect(calls[1]?.args.urls).toEqual(["https://a.example/1"]);
  });

  test("explicit URLs skip the search call and are capped at five", async () => {
    const urls = Array.from({ length: 7 }, (_, i) => `https://s${i}.example/`);
    const { transport, calls } = stubTransport({
      fetch: { results: urls.map((url) => ({ url, excerpts: ["evidence"] })) },
    });
    const warnings: string[] = [];
    const pages = await parallelSources({
      transport,
      botId: "bot-1",
      actorId: "actor-1",
      objective: "compare",
      urls,
      onWarning: (line) => warnings.push(line),
    });
    expect(calls.map((call) => call.ref)).toEqual(["parallel/web_fetch"]);
    const sent = calls[0]?.args.urls;
    expect(Array.isArray(sent) ? sent.length : 0).toBe(5);
    expect(pages).toHaveLength(5);
    expect(warnings.some((line) => line.includes("first five URLs"))).toBe(
      true,
    );
  });

  test("a provider error result becomes a failure, not silent empty evidence", async () => {
    const { transport } = stubTransport({ fail: "web_search" });
    await expect(
      parallelSources({
        transport,
        botId: "bot-1",
        actorId: "actor-1",
        objective: "anything",
      }),
    ).rejects.toThrow(/Parallel could not complete/);
  });

  test("an empty search result is refused rather than inventing sources", async () => {
    const { transport } = stubTransport({ search: { results: [] } });
    await expect(
      parallelSources({
        transport,
        botId: "bot-1",
        actorId: "actor-1",
        objective: "anything",
      }),
    ).rejects.toThrow(/found no usable sources/);
  });

  test("no granted Parallel connector fails closed before any call", async () => {
    const { transport, calls } = stubTransport({ granted: [] });
    await expect(
      parallelSources({
        transport,
        botId: "bot-1",
        actorId: "actor-1",
        objective: "anything",
      }),
    ).rejects.toThrow(/not configured/);
    expect(calls).toHaveLength(0);
  });

  test("an aborted signal stops before any call", async () => {
    const { transport, calls } = stubTransport();
    const controller = new AbortController();
    controller.abort();
    await expect(
      parallelSources({
        transport,
        botId: "bot-1",
        actorId: "actor-1",
        objective: "anything",
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("configured", () => {
  test("sample needs nothing; live needs a transport or the browser worker", () => {
    expect(configured({ mode: "sample" }, undefined)).toBe(true);
    expect(configured({ mode: "live" }, undefined)).toBe(false);
    expect(configured({ mode: "live" }, stubTransport().transport)).toBe(true);
    expect(
      configured(
        {
          mode: "live",
          provider: "browser",
          browserUrl: "http://b",
          browserSecret: "s",
        },
        undefined,
      ),
    ).toBe(true);
    expect(
      configured(
        { mode: "live", provider: "disabled" },
        stubTransport().transport,
      ),
    ).toBe(false);
  });
});

describe("evidenceBrief", () => {
  test("quotes sources and appends limitations", () => {
    const brief = evidenceBrief(
      "topic",
      [{ title: "A", url: "https://a.example/", text: "alpha" }],
      ["one page missing"],
    );
    expect(brief).toContain("Research brief: topic");
    expect(brief).toContain("https://a.example/");
    expect(brief).toContain("Limitations:");
    expect(brief).toContain("- one page missing");
  });
});

describe("runResearchTask on the unified ledger", () => {
  const base = (
    ledger: TaskLedger,
  ): ResearchRequest & { ledger: TaskLedger } => ({
    ledger,
    key: "research:r1",
    objective: "Battery trends",
    botId: "bot-1",
    actorId: "actor-1",
    at: new Date("2026-12-19T00:00:00.000Z"),
  });

  test("sample mode writes one task, run and receipt with no transport call", async () => {
    const { ledger } = memoryLedger();
    const { transport, calls } = stubTransport();
    const result = await runResearchTask({
      ...base(ledger),
      config: { mode: "sample" },
      transport,
    });
    expect(result.offered).toBe(true);
    expect(result.task.producer).toEqual({
      kind: "research",
      id: "research-pipeline",
    });
    expect(result.run.status).toBe("succeeded");
    expect(result.receipt.title).toBe("Research sample ready");
    expect(result.result?.sample).toBe(true);
    expect(result.result?.sources.length).toBe(2);
    expect(calls).toHaveLength(0);
  });

  test("live Parallel mode writes an evidence brief citing the sources", async () => {
    const { ledger } = memoryLedger();
    const { transport, calls } = stubTransport();
    const result = await runResearchTask({
      ...base(ledger),
      config: { mode: "live" },
      transport,
    });
    expect(result.run.status).toBe("succeeded");
    expect(result.receipt.title).toBe("Research brief ready");
    expect(result.result?.sample).toBe(false);
    expect(result.result?.sources[0]?.url).toBe("https://a.example/1");
    expect(result.result?.text).toContain("https://a.example/1");
    expect(calls).toHaveLength(2);
  });

  test("the same key replays the existing triple without calling the pipeline again", async () => {
    const { ledger, tasks, runs, receipts } = memoryLedger();
    const { transport, calls } = stubTransport();
    const first = await runResearchTask({
      ...base(ledger),
      config: { mode: "live" },
      transport,
    });
    const second = await runResearchTask({
      ...base(ledger),
      config: { mode: "live" },
      transport,
    });
    expect(second.offered).toBe(false);
    expect(second.task.id).toBe(first.task.id);
    expect(second.run.id).toBe(first.run.id);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(calls).toHaveLength(2);
    expect(tasks.size).toBe(1);
    expect(runs.size).toBe(1);
    expect(receipts.size).toBe(1);
  });

  test("a live failure closes the run as failed and receipts the reason instead of throwing", async () => {
    const { ledger } = memoryLedger();
    const { transport } = stubTransport({ fail: "web_fetch" });
    const result = await runResearchTask({
      ...base(ledger),
      key: "research:broken",
      config: { mode: "live" },
      transport,
    });
    expect(result.run.status).toBe("failed");
    expect(result.run.error).toContain("Parallel could not complete");
    expect(result.receipt.title).toBe("Research failed");
    expect(result.receipt.detail).toContain("Parallel could not complete");
    expect(result.result).toBeNull();
  });

  test("an unconfigured live request fails the run rather than returning an empty brief", async () => {
    const { ledger } = memoryLedger();
    const result = await runResearchTask({
      ...base(ledger),
      key: "research:unconfigured",
      config: { mode: "live" },
    });
    expect(result.run.status).toBe("failed");
    expect(result.run.error).toContain("Live mode is not configured");
  });

  test("the browser provider uses the injected capture, never a socket", async () => {
    const { ledger } = memoryLedger();
    const captured: string[] = [];
    const result = await runResearchTask({
      ...base(ledger),
      key: "research:browser",
      objective: "Read https://example.com/page",
      config: {
        mode: "live",
        provider: "browser",
        browserUrl: "http://browser",
        browserSecret: "x".repeat(24),
      },
      capture: async (url) => {
        captured.push(url);
        return { url, title: "Example", text: "Captured body text" };
      },
    });
    expect(result.run.status).toBe("succeeded");
    expect(captured).toEqual(["https://example.com/page"]);
    expect(result.result?.sources[0]).toEqual({
      title: "Example",
      url: "https://example.com/page",
      excerpt: "Captured body text",
    });
  });

  test("limitations are appended once and reported on the receipt", async () => {
    const { ledger } = memoryLedger();
    const { transport } = stubTransport({
      fetch: {
        results: [{ url: "https://a.example/1", excerpts: ["ok"] }],
        warnings: ["partial coverage"],
      },
    });
    const result = await runResearchTask({
      ...base(ledger),
      key: "research:limited",
      objective: "Read https://a.example/1 and https://b.example/2",
      requestedUrls: ["https://a.example/1", "https://b.example/2"],
      config: { mode: "live" },
      transport,
    });
    expect(result.run.status).toBe("succeeded");
    expect(result.result?.limitations.length).toBeGreaterThan(0);
    expect(result.result?.text).toContain("Limitations:");
    expect(result.receipt.detail).toContain("limitation");
  });
});

describe("research producer and queue runner", () => {
  test("offerResearch offers the key to the queue once and reports a replay", async () => {
    const { queue } = memoryQueue();
    const payload = {
      objective: "Battery trends",
      botId: "bot-1",
      actorId: "actor-1",
    };
    const first = await offerResearch({ queue, key: "research:q1", payload });
    expect(first).toEqual({ queued: "queued" });
    const second = await offerResearch({ queue, key: "research:q1", payload });
    expect(second).toEqual({ queued: "already" });
  });

  test("researchPayload rejects an incomplete payload", () => {
    expect(researchPayload({ objective: "x", botId: "b" })).toBeNull();
    expect(
      researchPayload({ objective: " ", botId: "b", actorId: "a" }),
    ).toBeNull();
    expect(
      researchPayload({
        objective: "x",
        botId: "b",
        actorId: "a",
        requestedUrls: ["u"],
      }),
    ).toEqual({
      objective: "x",
      botId: "b",
      actorId: "a",
      requestedUrls: ["u"],
    });
  });

  test("a claimed research item runs through the ledger and finishes the queue item", async () => {
    const { ledger, runs } = memoryLedger();
    const { queue, finished } = memoryQueue();
    const { transport, calls } = stubTransport();
    await offerResearch({
      queue,
      key: "research:q2",
      payload: {
        objective: "Battery trends",
        botId: "bot-1",
        actorId: "actor-1",
      },
    });
    const count = await sweepResearch({
      queue,
      ledger,
      owner: "worker-1",
      transport,
      config: { mode: "live" },
    });
    expect(count).toBe(1);
    expect(finished).toEqual(["research:q2"]);
    expect([...runs.values()][0]?.status).toBe("succeeded");
    expect(calls).toHaveLength(2);
  });

  test("a malformed payload is released with a reason, not run", async () => {
    const { ledger, runs } = memoryLedger();
    const { queue, released } = memoryQueue();
    const result = await runClaimedResearch(
      { queue, ledger, owner: "worker-1" },
      {
        kind: "research",
        key: "research:bad",
        payload: { objective: "x" },
        attempts: 1,
      },
    );
    expect(result).toBe(false);
    expect(released).toEqual(["research:bad"]);
    expect(runs.size).toBe(0);
  });

  test("a failed research run still finishes the queue item (the ledger owns the failure)", async () => {
    const { ledger } = memoryLedger();
    const { queue, finished, released } = memoryQueue();
    const { transport } = stubTransport({ fail: "web_search" });
    await offerResearch({
      queue,
      key: "research:q3",
      payload: {
        objective: "Battery trends",
        botId: "bot-1",
        actorId: "actor-1",
      },
    });
    await sweepResearch({
      queue,
      ledger,
      owner: "worker-1",
      transport,
      config: { mode: "live" },
    });
    expect(finished).toEqual(["research:q3"]);
    expect(released).toEqual([]);
  });

  test("a ledger fault releases the queue item for retry and is reported", async () => {
    const { ledger } = memoryLedger();
    const { queue, released } = memoryQueue();
    const errors: unknown[] = [];
    await offerResearch({
      queue,
      key: "research:q4",
      payload: {
        objective: "Battery trends",
        botId: "bot-1",
        actorId: "actor-1",
      },
    });
    await sweepResearch({
      queue,
      ledger,
      owner: "worker-1",
      onError: (error) => errors.push(error),
      runTask: async () => {
        throw new Error("ledger offline");
      },
    });
    expect(released).toEqual(["research:q4"]);
    expect(errors).toHaveLength(1);
  });

  test("startResearchSweep runs due items on its schedule, logs outcomes and stops on stop()", async () => {
    const { ledger, runs } = memoryLedger();
    const { queue, finished } = memoryQueue();
    const { transport } = stubTransport();
    await offerResearch({
      queue,
      key: "research:q5",
      payload: {
        objective: "Battery trends",
        botId: "bot-1",
        actorId: "actor-1",
      },
    });
    const timers: Array<{ run: () => void; ms: number }> = [];
    const lines: Record<string, unknown>[] = [];
    const sweep = startResearchSweep(
      {
        queue,
        ledger,
        owner: "replica-1",
        transport,
        config: { mode: "live" },
      },
      {
        everyMs: 1234,
        schedule: (run, ms) => {
          timers.push({ run, ms });
          return {};
        },
        log: (line) => lines.push(line),
      },
    );
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(1234);
    timers[0]?.run();
    await Bun.sleep(10);
    expect(finished).toEqual(["research:q5"]);
    expect([...runs.values()][0]?.status).toBe("succeeded");
    expect(lines).toEqual([{ claimed: 1 }]);
    // The next tick is scheduled after the run, then stop() ends the loop.
    expect(timers).toHaveLength(2);
    sweep.stop();
    timers[1]?.run();
    await Bun.sleep(10);
    expect(timers).toHaveLength(2);
  });

  test("startResearchSweep logs a failing claim without stopping the loop", async () => {
    const { ledger } = memoryLedger();
    const { queue } = memoryQueue();
    const timers: Array<() => void> = [];
    const errors: unknown[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      startResearchSweep(
        {
          queue: {
            ...queue,
            claim: async () => {
              throw new Error("database down");
            },
          },
          ledger,
          owner: "replica-1",
        },
        {
          schedule: (run) => {
            timers.push(run);
            return {};
          },
          log: () => {},
        },
      );
      timers[0]?.();
      await Bun.sleep(10);
    } finally {
      console.error = originalError;
    }
    expect(timers).toHaveLength(2);
    expect(
      errors.some((args) =>
        JSON.stringify(args).includes("research-sweep-error"),
      ),
    ).toBe(true);
  });

  test("the API process starts the research sweep and stops it on shutdown", () => {
    const source = readFileSync(
      join(import.meta.dir, "..", "src", "index.ts"),
      "utf8",
    );
    expect(source).toContain('from "./work/research-runner"');
    expect(source).toContain("const researchSweep = startResearchSweep({");
    expect(source).toContain('owner: workOwner("research")');
    expect(source).toContain("researchSweep.stop();");
  });
});

describe("GET /api/research route", () => {
  const actor = { id: "actor-1", email: "actor@example.test", role: "user" };
  const asActor =
    (who: typeof actor) =>
    async (
      context: { set: (key: string, value: unknown) => void },
      next: () => Promise<void>,
    ) => {
      context.set("actor", who);
      await next();
    };
  const row = (
    overrides: Partial<{
      id: string;
      key: string;
      producerKind:
        | "routine"
        | "proactive"
        | "finance"
        | "monitor"
        | "research";
      producerId: string;
      scheduledFor: Date;
      status: "open" | "running" | "succeeded" | "failed";
      createdAt: Date;
    }> = {},
  ) => ({
    id: "task_1",
    key: "research:actor-1:run-1",
    producerKind: "research" as const,
    producerId: "research-pipeline",
    scheduledFor: new Date("2026-12-19T00:00:00.000Z"),
    status: "succeeded" as const,
    createdAt: new Date("2026-12-19T00:00:00.000Z"),
    ...overrides,
  });

  function appWith(options: {
    rows?: ReturnType<typeof row>[];
    ledger?: TaskLedger;
  }) {
    const { queue } = memoryQueue();
    const { transport } = stubTransport();
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/research",
      createResearchRoutes(
        {
          ledger: options.ledger ?? memoryLedger().ledger,
          queue,
          canUseBot: async () => true,
          transport,
          taskSource: {
            listResearchTasks: async () => options.rows ?? [],
          },
        },
        asActor(actor) as never,
      ),
    );
    return { app };
  }

  test("answers an empty list when the deployment has no task source", async () => {
    const { queue } = memoryQueue();
    const { transport } = stubTransport();
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/research",
      createResearchRoutes(
        {
          ledger: memoryLedger().ledger,
          queue,
          canUseBot: async () => true,
          transport,
        },
        asActor(actor) as never,
      ),
    );
    const response = await app.request("/api/research");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ runs: [] });
  });

  test("lists only this actor's research tasks, newest first as the source returns them", async () => {
    const { app } = appWith({
      rows: [
        row({ id: "task_2", key: "research:actor-1:run-2" }),
        // A source that leaks another actor's row or another producer kind is filtered here too.
        row({ id: "task_3", key: "research:actor-2:run-3" }),
        row({
          id: "task_4",
          key: "research:actor-1:run-4",
          producerKind: "routine",
        }),
      ],
    });
    const response = await app.request("/api/research");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      runs: { task: { id: string; key: string } }[];
    };
    expect(body.runs.map((entry) => entry.task.id)).toEqual(["task_2"]);
    expect(body.runs[0]?.task.key).toBe("research:actor-1:run-2");
  });

  test("shapes a stored brief and a failed run's error", async () => {
    const { ledger } = memoryLedger();
    // One succeeded task with a brief receipt, one failed task with an error and no brief.
    const ok = await ledger.offer({
      key: "research:actor-1:ok",
      producer: { kind: "research", id: "research-pipeline" },
      scheduledFor: new Date("2026-12-19T00:00:00.000Z"),
    });
    const okRun = await ledger.startRun(ok.task.id);
    await ledger.finishRun(okRun.id, "succeeded");
    const okReceipt = await ledger.recordReceipt(okRun.id, {
      title: "Research brief ready",
      detail: "Read 1 source(s).",
    });
    await ledger.setReceiptDetail?.(
      okReceipt.id,
      receiptDetail({
        sample: false,
        text: "The brief.",
        sources: [{ title: "A", url: "https://a.example/1", excerpt: "x" }],
        limitations: ["partial coverage"],
      }),
    );
    const bad = await ledger.offer({
      key: "research:actor-1:bad",
      producer: { kind: "research", id: "research-pipeline" },
      scheduledFor: new Date("2026-12-19T00:00:00.000Z"),
    });
    const badRun = await ledger.startRun(bad.task.id);
    await ledger.finishRun(badRun.id, "failed", "Parallel could not complete.");
    await ledger.recordReceipt(badRun.id, {
      title: "Research failed",
      detail: "The research request failed: Parallel could not complete.",
    });
    const { app } = appWith({
      ledger,
      rows: [
        row({ id: ok.task.id, key: ok.task.key }),
        row({ id: bad.task.id, key: bad.task.key, status: "failed" }),
      ],
    });
    const response = await app.request("/api/research");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      runs: {
        task: { id: string };
        run: { status: string } | null;
        receipt: { id: string } | null;
        brief?: { text: string; sample: boolean; limitations: string[] };
        error?: string;
      }[];
    };
    const byId = new Map(body.runs.map((entry) => [entry.task.id, entry]));
    const okEntry = byId.get(ok.task.id);
    expect(okEntry?.brief).toEqual({
      text: "The brief.",
      sample: false,
      sources: [{ title: "A", url: "https://a.example/1", excerpt: "x" }],
      limitations: ["partial coverage"],
    });
    expect(okEntry?.error).toBeUndefined();
    const badEntry = byId.get(bad.task.id);
    expect(badEntry?.run?.status).toBe("failed");
    expect(badEntry?.error).toBe("Parallel could not complete.");
    // A plain-text failure receipt is not a brief.
    expect(badEntry?.brief).toBeUndefined();
  });
});
