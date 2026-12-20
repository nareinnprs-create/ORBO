import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import {
  type AgentRunRecord,
  type CompactionRecord,
  createDashboardRoutes,
  type DashboardStore,
  estimateTokens,
  fallbackSummary,
  type InterjectionRecord,
} from "../src/parity/dashboard";
import {
  createModelRouteStore,
  createModelRoutes,
  exceedsCostLimit,
  type ModelRouteRecord,
  type ModelRouteStore,
  resolveRoute,
  routesFromEnvironment,
} from "../src/parity/models";
import {
  createPlanRoutes,
  goalJudgePrompt,
  type PlanRunRecord,
  type PlanStore,
  parseJudgeVerdict,
  runGoalLoop,
} from "../src/parity/plan";
import {
  createSideQuestionRoutes,
  sideQuestionPrompt,
} from "../src/parity/side-question";
import {
  createSubagentRoutes,
  createSubagentService,
  type SubagentMessageRecord,
  type SubagentRecord,
  SubagentRefusedError,
  type SubagentStore,
} from "../src/parity/subagents";
import {
  createTraceRoutes,
  replayFromSources,
  type TraceStore,
} from "../src/parity/traces";
import {
  createWorkflowRoutes,
  runHookWithTimeout,
  type WorkflowRecord,
  type WorkflowStore,
  workflowInstructions,
} from "../src/parity/workflows";
import {
  createWorktreeRoutes,
  createWorktreeService,
  type WorktreeGit,
  type WorktreeRecord,
  type WorktreeStore,
} from "../src/parity/worktrees";
import type { TaskLedger, TaskReceipt, TaskRun } from "../src/work/tasks";

/** In-memory audit store: rows are kept for assertions. */
function memoryAudit(): AuditStore & {
  rows: {
    eventType: string;
    targetType: string;
    targetId?: string;
    payload: Record<string, unknown>;
  }[];
} {
  const rows: {
    eventType: string;
    targetType: string;
    targetId?: string;
    payload: Record<string, unknown>;
  }[] = [];
  return {
    rows,
    async insert(event) {
      rows.push(event as (typeof rows)[number]);
    },
  };
}

function memoryLedger(): TaskLedger {
  const tasks = new Map<
    string,
    {
      id: string;
      key: string;
      producer: { kind: string; id: string };
      scheduledFor: Date;
      status: "open" | "running" | "succeeded" | "failed";
      createdAt: Date;
    }
  >();
  const runs = new Map<string, TaskRun>();
  const receipts = new Map<string, TaskReceipt>();
  let n = 0;
  return {
    async offer(input) {
      for (const task of tasks.values())
        if (task.key === input.key)
          return { task: task as never, offered: false };
      const task = {
        id: `task_${++n}`,
        key: input.key,
        producer: input.producer as never,
        scheduledFor: input.scheduledFor,
        status: "open" as const,
        createdAt: new Date(),
      };
      tasks.set(task.id, task);
      return { task: task as never, offered: true };
    },
    async startRun(taskId) {
      const task = tasks.get(taskId);
      if (task?.status !== "open") throw new Error("not open");
      task.status = "running";
      const run: TaskRun = {
        id: `task_run_${++n}`,
        taskId,
        status: "running",
        startedAt: new Date(),
        finishedAt: null,
        error: null,
      };
      runs.set(run.id, run);
      return run;
    },
    async finishRun(runId, status, error) {
      const run = runs.get(runId);
      if (!run) throw new Error("no run");
      run.status = status;
      run.finishedAt = new Date();
      run.error = error ?? null;
      const task = tasks.get(run.taskId);
      if (task) task.status = status;
      return run;
    },
    async recordReceipt(runId, input) {
      const receipt: TaskReceipt = {
        id: `task_event_${++n}`,
        taskId: runs.get(runId)?.taskId ?? "",
        runId,
        kind: "receipt",
        title: input.title,
        detail: input.detail,
        at: new Date(),
      };
      receipts.set(runId, receipt);
      return receipt;
    },
    async runForTask(taskId) {
      for (const run of runs.values()) if (run.taskId === taskId) return run;
      return null;
    },
    async receiptForRun(runId) {
      return receipts.get(runId) ?? null;
    },
    async findByKey(key) {
      for (const task of tasks.values())
        if (task.key === key) return task as never;
      return null;
    },
    async counts() {
      return { tasks: tasks.size, runs: runs.size, receipts: receipts.size };
    },
  };
}

function memoryPlanStore(): PlanStore {
  const rows = new Map<string, PlanRunRecord>();
  const owners = new Map<string, string>();
  return {
    async create(input) {
      const record: PlanRunRecord = {
        id: `plan_${rows.size + 1}`,
        taskId: input.taskId ?? null,
        mode: input.mode,
        source: input.source ?? "api",
        threadId: input.threadId ?? null,
        condition: input.condition ?? null,
        status: input.status ?? "open",
        iterations: 0,
        transcript: input.transcript ?? [],
        verdict: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      rows.set(record.id, record);
      owners.set(record.id, input.ownerUserId);
      return record;
    },
    async planModeForThread(ownerUserId, threadId) {
      return (
        [...rows.values()].find(
          (row) =>
            owners.get(row.id) === ownerUserId &&
            row.mode === "plan" &&
            row.source === "chat" &&
            row.threadId === threadId &&
            (row.status === "open" || row.status === "running"),
        ) ?? null
      );
    },
    async get(_ownerUserId, id) {
      const row = rows.get(id);
      return row?.id ? row : null;
    },
    async list() {
      return [...rows.values()];
    },
    async update(_ownerUserId, id, patch) {
      const row = rows.get(id);
      if (!row) return null;
      Object.assign(row, patch, { updatedAt: new Date().toISOString() });
      return row;
    },
    async remove(_ownerUserId, id) {
      owners.delete(id);
      return rows.delete(id);
    },
  };
}

function memorySubagentStore(): SubagentStore {
  const rows = new Map<string, SubagentRecord>();
  const messages: SubagentMessageRecord[] = [];
  return {
    async create(input) {
      const record: SubagentRecord = {
        id: `subagent_${rows.size + 1}`,
        parentId: input.parentId ?? null,
        agentId: input.agentId,
        channelId: input.channelId ?? null,
        threadId: input.threadId,
        title: input.title,
        status: "queued",
        budget: input.budget ?? 3,
        transcript: [],
        result: null,
        error: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      rows.set(record.id, record);
      return record;
    },
    async get(_owner, id) {
      return rows.get(id) ?? null;
    },
    async list(_owner, options) {
      const all = [...rows.values()];
      if (options?.parentId === undefined) return all;
      return all.filter((row) => row.parentId === options.parentId);
    },
    async children(_owner, parentId) {
      return [...rows.values()].filter((row) => row.parentId === parentId);
    },
    async update(_owner, id, patch) {
      const row = rows.get(id);
      if (!row) return null;
      Object.assign(row, patch, { updatedAt: new Date().toISOString() });
      return row;
    },
    async message(input) {
      const record: SubagentMessageRecord = {
        id: `msg_${messages.length + 1}`,
        subagentId: input.subagentId,
        direction: input.direction,
        text: input.text,
        createdAt: new Date().toISOString(),
      };
      messages.push(record);
      return record;
    },
    async messages(_owner, subagentId) {
      return messages.filter((m) => m.subagentId === subagentId);
    },
    async countChildren(_owner, parentId) {
      return [...rows.values()].filter((row) => row.parentId === parentId)
        .length;
    },
  };
}

function memoryWorktreeStore(): WorktreeStore {
  const rows = new Map<string, WorktreeRecord>();
  return {
    async create(input) {
      const record: WorktreeRecord = {
        id: `wt_${rows.size + 1}`,
        repository: input.repository,
        baseRef: input.baseRef,
        branch: input.branch,
        worktreePath: input.worktreePath,
        host: input.host,
        hostUrl: input.hostUrl ?? null,
        status: "active",
        sessionId: input.sessionId,
        threadId: input.threadId ?? null,
        result: null,
        error: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      rows.set(record.id, record);
      return record;
    },
    async get(_owner, id) {
      return rows.get(id) ?? null;
    },
    async bySession(_owner, sessionId) {
      return (
        [...rows.values()].find((row) => row.sessionId === sessionId) ?? null
      );
    },
    async list() {
      return [...rows.values()];
    },
    async update(_owner, id, patch) {
      const row = rows.get(id);
      if (!row) return null;
      Object.assign(row, patch, { updatedAt: new Date().toISOString() });
      return row;
    },
  };
}

function memoryDashboardStore(): DashboardStore {
  const runs = new Map<string, AgentRunRecord>();
  const interjections: InterjectionRecord[] = [];
  const compactions: CompactionRecord[] = [];
  return {
    async claim(input) {
      const running = [...runs.values()].filter((r) => r.status === "running");
      if (running.length >= input.maxRunning) {
        const { DashboardRefusedError } = await import(
          "../src/parity/dashboard"
        );
        throw new DashboardRefusedError("At most running", 429);
      }
      const taken = new Set(running.map((r) => r.slot));
      let slot = 0;
      while (taken.has(slot)) slot++;
      const run: AgentRunRecord = {
        id: `run_${runs.size + 1}`,
        agentId: input.agentId,
        channelId: input.channelId ?? null,
        threadId: input.threadId ?? null,
        slot,
        status: "running",
        summary: input.summary ?? "",
        startedAt: new Date().toISOString(),
        finishedAt: null,
      };
      runs.set(run.id, run);
      return run;
    },
    async get(_owner, id) {
      return runs.get(id) ?? null;
    },
    async listRunning() {
      return [...runs.values()].filter((r) => r.status === "running");
    },
    async finish(_owner, id, status) {
      const run = runs.get(id);
      if (run?.status !== "running") return null;
      run.status = status;
      run.finishedAt = new Date().toISOString();
      return run;
    },
    async interject(input) {
      const record: InterjectionRecord = {
        id: `interject_${interjections.length + 1}`,
        runId: input.runId,
        text: input.text,
        kind: input.kind,
        deliveredAt: null,
        createdAt: new Date().toISOString(),
      };
      interjections.push(record);
      return record;
    },
    async interjections(_owner, runId) {
      return interjections.filter((i) => i.runId === runId);
    },
    async deliverPending(_owner, runId) {
      const pending = interjections.filter(
        (i) => i.runId === runId && i.deliveredAt === null,
      );
      for (const item of pending) item.deliveredAt = new Date().toISOString();
      return pending;
    },
    async recordCompaction(input) {
      const record: CompactionRecord = {
        id: `compact_${compactions.length + 1}`,
        threadId: input.threadId,
        channelId: input.channelId ?? null,
        summary: input.summary,
        messageCount: input.messageCount,
        tokensBefore: input.tokensBefore,
        tokensAfter: input.tokensAfter,
        createdAt: new Date().toISOString(),
      };
      compactions.push(record);
      return record;
    },
    async latestCompaction(_owner, threadId) {
      return (
        [...compactions].reverse().find((c) => c.threadId === threadId) ?? null
      );
    },
  };
}

function memoryModelStore(): ModelRouteStore {
  const rows = new Map<string, ModelRouteRecord>();
  return {
    async list() {
      return [...rows.values()];
    },
    async upsert(input) {
      const record: ModelRouteRecord = {
        id: `route_${rows.size + 1}`,
        ownerUserId: input.ownerUserId,
        taskClass: input.taskClass,
        chain: input.chain,
        costLimitMicros: input.costLimitMicros,
        updatedAt: new Date().toISOString(),
      };
      rows.set(`${input.ownerUserId ?? "global"}:${input.taskClass}`, record);
      return record;
    },
    async remove(ownerUserId, taskClass) {
      return rows.delete(`${ownerUserId ?? "global"}:${taskClass}`);
    },
    async recordUsage() {},
    async spentToday() {
      return 0;
    },
  };
}

function memoryWorkflowStore(): WorkflowStore {
  const rows = new Map<string, WorkflowRecord>();
  return {
    async get(_owner, id) {
      return rows.get(id) ?? null;
    },
    async bySlug(slug) {
      return [...rows.values()].find((r) => r.slug === slug) ?? null;
    },
    async list() {
      return [...rows.values()];
    },
    async upsert(input) {
      const existing = [...rows.values()].find((r) => r.slug === input.slug);
      if (existing) {
        Object.assign(existing, input, { updatedAt: new Date().toISOString() });
        return existing;
      }
      const record: WorkflowRecord = {
        id: `workflow_${rows.size + 1}`,
        ownerUserId: input.ownerUserId,
        slug: input.slug,
        title: input.title,
        description: input.description,
        kind: input.kind,
        definition: input.definition,
        skillSlug: input.skillSlug ?? input.slug,
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      rows.set(record.id, record);
      return record;
    },
    async setEnabled(ownerUserId, slug, enabled) {
      const row = [...rows.values()].find(
        (r) => r.slug === slug && r.ownerUserId === ownerUserId,
      );
      if (!row) return null;
      row.enabled = enabled;
      return row;
    },
    async remove(ownerUserId, slug) {
      const row = [...rows.values()].find(
        (r) => r.slug === slug && r.ownerUserId === ownerUserId,
      );
      if (!row) return false;
      rows.delete(row.id);
      return true;
    },
  };
}

function memoryTraceStore(): TraceStore {
  const events = new Map<
    string,
    {
      id: string;
      seq: number;
      kind: string;
      event: Record<string, unknown>;
      at: string;
    }[]
  >();
  return {
    async append(input) {
      const list = events.get(input.runId) ?? [];
      const start = list.length;
      const added = input.events.map((item, index) => ({
        id: `trace_${start + index + 1}`,
        seq: start + index + 1,
        kind: item.kind,
        event: item.event,
        at: new Date().toISOString(),
      }));
      events.set(input.runId, [...list, ...added]);
      return added;
    },
    async list(_owner, runId) {
      const list = events.get(runId);
      if (!list) return null;
      return {
        runId,
        threadId: null,
        agentId: null,
        events: list,
        source: "trace",
      };
    },
    async recent() {
      return [];
    },
  };
}

/** A Hono app with a fixed actor, for route tests without auth. */
function harness(actor = { id: "user_1", role: "user" as const }) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (context, next) => {
    context.set("actor", {
      id: actor.id,
      name: actor.id,
      role: actor.role,
    } as never);
    await next();
  });
  return app;
}

describe("G1 plan mode and goal-condition loop", () => {
  test("judge verdict parser accepts JSON and rejects prose", () => {
    expect(parseJudgeVerdict('{"satisfied": true, "reason": "done"}')).toEqual({
      satisfied: true,
      reason: "done",
    });
    expect(parseJudgeVerdict("I think so")).toBeNull();
    expect(parseJudgeVerdict('{"satisfied": "yes"}')).toBeNull();
  });

  test("goal loop iterates until the judge is satisfied and records the ledger", async () => {
    const store = memoryPlanStore();
    const ledger = memoryLedger();
    let calls = 0;
    const result = await runGoalLoop(
      {
        store,
        ledger,
        judge: async () =>
          JSON.stringify({
            satisfied: calls >= 2,
            reason: calls >= 2 ? "done" : "not yet",
          }),
        agent: async () => {
          calls++;
          return `answer ${calls}`;
        },
      },
      { ownerUserId: "user_1", condition: "Say hello", runId: "r1" },
    );
    expect(result.satisfied).toBe(true);
    expect(result.iterations).toBe(2);
    expect(result.run.status).toBe("satisfied");
    expect(result.run.taskId).toBe("task_1");
    const task = await ledger.findByKey("goal:user_1:r1");
    expect(task?.status).toBe("succeeded");
    const run = task ? await ledger.runForTask(task.id) : null;
    expect(run?.status).toBe("succeeded");
    const receipt = run ? await ledger.receiptForRun(run.id) : null;
    expect(receipt?.title).toBe("Goal condition satisfied");
  });

  test("goal loop stops at the iteration cap and marks unsatisfied", async () => {
    const store = memoryPlanStore();
    const result = await runGoalLoop(
      {
        store,
        judge: async () =>
          JSON.stringify({ satisfied: false, reason: "still no" }),
        agent: async () => "working",
        maxIterations: 3,
      },
      { ownerUserId: "user_1", condition: "Impossible", runId: "r2" },
    );
    expect(result.satisfied).toBe(false);
    expect(result.iterations).toBe(3);
    expect(result.run.status).toBe("unsatisfied");
  });

  test("judge prompt carries the condition and transcript", () => {
    const prompt = goalJudgePrompt("Ship the release", [
      { role: "assistant", text: "I shipped it." },
    ]);
    expect(prompt).toContain("Ship the release");
    expect(prompt).toContain("Assistant: I shipped it.");
  });

  test("plan route creates a plan flag and refuses goal without a condition", async () => {
    const app = harness();
    const audit = memoryAudit();
    app.route(
      "/api/plan",
      createPlanRoutes(
        { store: memoryPlanStore(), auditStore: audit },
        async (_c, next) => next(),
      ),
    );
    const plan = await app.request("/api/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "plan" }),
    });
    expect(plan.status).toBe(201);
    const planBody = (await plan.json()) as { run: PlanRunRecord };
    expect(planBody.run.mode).toBe("plan");
    expect(audit.rows[0]?.targetType).toBe("plan_run");

    const refused = await app.request("/api/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "goal" }),
    });
    expect(refused.status).toBe(400);

    const unavailable = await app.request("/api/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "goal", condition: "Done" }),
    });
    expect(unavailable.status).toBe(503);

    const list = await app.request("/api/plan");
    expect(((await list.json()) as { runs: PlanRunRecord[] }).runs.length).toBe(
      1,
    );
  });

  test("goal route runs the loop with the injected judge", async () => {
    const app = harness();
    app.route(
      "/api/plan",
      createPlanRoutes(
        {
          store: memoryPlanStore(),
          ledger: memoryLedger(),
          judge: async () => JSON.stringify({ satisfied: true, reason: "ok" }),
          agent: async () => "done",
        },
        async (_c, next) => next(),
      ),
    );
    const response = await app.request("/api/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "goal", condition: "Answer the question" }),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      satisfied: boolean;
      iterations: number;
      run: PlanRunRecord;
    };
    expect(body.satisfied).toBe(true);
    expect(body.iterations).toBe(1);
    expect(body.run.condition).toBe("Answer the question");
  });
});

describe("G2 subagents", () => {
  test("spawn enforces the delegation budget and records refusals", async () => {
    const audit = memoryAudit();
    const service = createSubagentService({
      store: memorySubagentStore(),
      auditStore: audit,
      runner: async ({ title }) => ({ text: `done: ${title}` }),
    });
    const first = await service.spawn("user_1", null, {
      agentId: "bot_a",
      title: "Research",
      budget: 1,
    });
    expect(first.status).toBe("queued");
    // First child under `first` is allowed; the second is over the parent's budget of 1.
    await service.spawn("user_1", first.id, {
      agentId: "bot_b",
      title: "Child one",
    });
    await expect(
      service.spawn("user_1", first.id, {
        agentId: "bot_c",
        title: "Child two",
      }),
    ).rejects.toBeInstanceOf(SubagentRefusedError);
    expect(
      audit.rows.some((r) => r.payload.reason === "delegation_budget"),
    ).toBe(true);
  });

  test("messaging a running subagent records an interjection and transcripts stay per-subagent", async () => {
    const service = createSubagentService({
      store: memorySubagentStore(),
      runner: async ({ instruction, transcript }) => ({
        text: `reply to ${instruction} (${transcript.length})`,
      }),
    });
    const parent = await service.spawn("user_1", null, {
      agentId: "bot_a",
      title: "Parent",
    });
    // Spawn without an instruction (stays queued), then run explicitly.
    const child = await service.spawn("user_1", parent.id, {
      agentId: "bot_b",
      title: "Child",
    });
    const sent = await service.send("user_1", child.id, "Do the thing");
    // A message to a queued subagent starts it in the background; wait for completion.
    expect(sent.message.text).toBe("Do the thing");
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = await service.store.get("user_1", child.id);
      if (
        current &&
        current.status !== "queued" &&
        current.status !== "running"
      )
        break;
      await Bun.sleep(5);
    }
    const ran = (await service.store.get("user_1", child.id))!;
    expect(ran.status).toBe("completed");
    expect(ran.transcript.length).toBe(2);
    expect(ran.result).toContain("reply to Do the thing");
    const found = await service.get("user_1", child.id);
    expect(
      found?.messages.some(
        (m) => m.direction === "in" && m.text === "Do the thing",
      ),
    ).toBe(true);
    const parentFound = await service.get("user_1", parent.id);
    expect(parentFound?.messages.length).toBe(0);
  });

  test("subagent routes spawn in parallel and refuse an over-budget parent", async () => {
    const app = harness();
    const service = createSubagentService({
      store: memorySubagentStore(),
      runner: async ({ title }) => ({ text: title }),
    });
    app.route(
      "/api/subagents",
      createSubagentRoutes(service, async (_c, next) => next()),
    );
    const response = await app.request("/api/subagents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "bot_a",
        title: "Parent",
        budget: 1,
      }),
    });
    expect(response.status).toBe(201);
    const parent = ((await response.json()) as { subagent: SubagentRecord })
      .subagent;

    const parallel = await app.request(`/api/subagents?parentId=${parent.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "bot_b",
        title: "Batch",
        parallel: [
          { agentId: "bot_b", title: "One" },
          { agentId: "bot_c", title: "Two" },
        ],
      }),
    });
    expect(parallel.status).toBe(409);
  });

  test("message route stores a message and 404s an unknown subagent", async () => {
    const app = harness();
    const service = createSubagentService({ store: memorySubagentStore() });
    app.route(
      "/api/subagents",
      createSubagentRoutes(service, async (_c, next) => next()),
    );
    const spawned = await service.spawn("user_1", null, {
      agentId: "bot_a",
      title: "Child",
    });
    const sent = await app.request(`/api/subagents/${spawned.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Please check the logs" }),
    });
    expect(sent.status).toBe(201);
    const listed = await app.request(`/api/subagents/${spawned.id}/messages`);
    const body = (await listed.json()) as { messages: SubagentMessageRecord[] };
    expect(body.messages[0]?.text).toBe("Please check the logs");
    const missing = await app.request("/api/subagents/nope/messages");
    expect(missing.status).toBe(404);
  });
});

describe("G3 cloud/background agents and worktrees", () => {
  function fakeGit(root = "/repo"): WorktreeGit & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      async addWorktree(input) {
        calls.push(`add:${input.branch}:${input.baseRef}`);
      },
      async removeWorktree(input) {
        calls.push(`remove:${input.worktreePath}`);
      },
      async rootOf() {
        return root;
      },
    };
  }

  test("create makes a fresh worktree with a unique branch and session id", async () => {
    const git = fakeGit();
    const service = createWorktreeService({
      store: memoryWorktreeStore(),
      git,
      worktreeRoot: (repo) => `${repo}/.orbo-worktrees`,
      runner: async ({ instruction, worktreePath }) => ({
        text: `ran ${instruction} in ${worktreePath}`,
      }),
    });
    const first = await service.create("user_1", {
      repository: "/repo",
      host: "cloud",
    });
    const second = await service.create("user_1", { repository: "/repo" });
    expect(first.host).toBe("cloud");
    expect(first.branch).not.toBe(second.branch);
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(git.calls.some((c) => c.startsWith("add:orbo/run/"))).toBe(true);

    const ran = await service.run("user_1", first.id, "fix the test");
    expect(ran.status).toBe("completed");
    expect(ran.result?.text).toContain("fix the test");
  });

  test("resume by session id continues the same worktree", async () => {
    const service = createWorktreeService({
      store: memoryWorktreeStore(),
      git: fakeGit(),
      runner: async ({ instruction }) => ({ text: `resumed: ${instruction}` }),
    });
    const created = await service.create("user_1", { repository: "/repo" });
    const resumed = await service.resume(
      "user_1",
      created.sessionId,
      "next step",
    );
    expect(resumed.id).toBe(created.id);
    expect(resumed.result?.text).toBe("resumed: next step");
    await expect(
      service.resume("user_1", "missing-session", "x"),
    ).rejects.toThrow(/session id/i);
  });

  test("worktree routes create, run, resume and refuse a non-repository", async () => {
    const app = harness();
    const service = createWorktreeService({
      store: memoryWorktreeStore(),
      git: fakeGit(),
      runner: async ({ instruction }) => ({ text: `ok ${instruction}` }),
    });
    app.route(
      "/api/worktrees",
      createWorktreeRoutes(service, async (_c, next) => next()),
    );
    const created = await app.request("/api/worktrees", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repository: "/repo", host: "local" }),
    });
    expect(created.status).toBe(201);
    const worktree = ((await created.json()) as { worktree: WorktreeRecord })
      .worktree;

    const resumed = await app.request(
      `/api/worktrees/sessions/${worktree.sessionId}/resume`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ instruction: "continue" }),
      },
    );
    expect(resumed.status).toBe(200);
    const resumedBody = (await resumed.json()) as { worktree: WorktreeRecord };
    expect(resumedBody.worktree.result?.text).toBe("ok continue");

    const notRepo = createWorktreeService({
      store: memoryWorktreeStore(),
      git: {
        async addWorktree() {},
        async removeWorktree() {},
        async rootOf() {
          return null;
        },
      },
    });
    await expect(
      notRepo.create("user_1", { repository: "/tmp" }),
    ).rejects.toThrow(/not a git repository/i);
  });
});

describe("G4 multi-agent dashboard and /compact", () => {
  test("concurrency cap refuses a run past the max", async () => {
    const store = memoryDashboardStore();
    await store.claim({ ownerUserId: "user_1", agentId: "a", maxRunning: 2 });
    await store.claim({ ownerUserId: "user_1", agentId: "b", maxRunning: 2 });
    await expect(
      store.claim({ ownerUserId: "user_1", agentId: "c", maxRunning: 2 }),
    ).rejects.toThrow(/at most/i);
  });

  test("interjection is delivered once and in order", async () => {
    const store = memoryDashboardStore();
    const run = await store.claim({
      ownerUserId: "user_1",
      agentId: "a",
      maxRunning: 2,
    });
    await store.interject({
      ownerUserId: "user_1",
      runId: run.id,
      text: "first",
      kind: "queue",
    });
    await store.interject({
      ownerUserId: "user_1",
      runId: run.id,
      text: "second",
      kind: "interject",
    });
    const delivered = await store.deliverPending("user_1", run.id);
    expect(delivered.map((d) => d.text)).toEqual(["first", "second"]);
    expect(await store.deliverPending("user_1", run.id)).toEqual([]);
  });

  test("dashboard routes enforce the cap and accept an interjection mid-run", async () => {
    const app = harness();
    const store = memoryDashboardStore();
    app.route(
      "/api/agents/dashboard",
      createDashboardRoutes({ store, maxRunning: () => 1 }, async (_c, next) =>
        next(),
      ),
    );
    const first = await app.request("/api/agents/dashboard/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "a" }),
    });
    expect(first.status).toBe(201);
    const run = ((await first.json()) as { run: AgentRunRecord }).run;

    const second = await app.request("/api/agents/dashboard/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "b" }),
    });
    expect(second.status).toBe(429);

    const interject = await app.request(
      `/api/agents/dashboard/runs/${run.id}/interject`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Change the plan" }),
      },
    );
    expect(interject.status).toBe(201);

    const list = await app.request("/api/agents/dashboard");
    const body = (await list.json()) as {
      running: AgentRunRecord[];
      cap: number;
    };
    expect(body.running.length).toBe(1);
    expect(body.cap).toBe(1);

    const finish = await app.request(
      `/api/agents/dashboard/runs/${run.id}/finish`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "completed" }),
      },
    );
    expect(finish.status).toBe(200);
  });

  test("/compact summarises messages and records token counts", async () => {
    const app = harness();
    const store = memoryDashboardStore();
    app.route(
      "/api/agents/dashboard",
      createDashboardRoutes(
        {
          store,
          summarize: async () => "Summary of the thread",
        },
        async (_c, next) => next(),
      ),
    );
    const response = await app.request("/api/agents/dashboard/compact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: "thread_1",
        messages: [
          { role: "user", text: "We decided to ship on Friday." },
          { role: "assistant", text: "Acknowledged." },
        ],
      }),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { compaction: CompactionRecord };
    expect(body.compaction.summary).toBe("Summary of the thread");
    expect(body.compaction.messageCount).toBe(2);
    expect(body.compaction.tokensAfter).toBeLessThan(
      body.compaction.tokensBefore,
    );
    expect(estimateTokens("abcd")).toBe(1);
    expect(fallbackSummary([{ role: "user", text: "hello" }])).toContain(
      "hello",
    );
  });
});

describe("G5 model routing", () => {
  test("environment routes parse chains and cost limits", () => {
    const routes = routesFromEnvironment({
      ORBO_MODEL_ROUTE_FAST: "openai/gpt-5-mini, anthropic/claude-haiku",
      ORBO_MODEL_COST_LIMIT_FAST: "500000",
    });
    expect(routes).toEqual([
      {
        taskClass: "fast",
        chain: ["openai/gpt-5-mini", "anthropic/claude-haiku"],
        costLimitMicros: 500000,
      },
    ]);
  });

  test("resolveRoute walks the fallback chain and reports fallbacks", async () => {
    const routes: ModelRouteRecord[] = [
      {
        id: "r1",
        ownerUserId: "user_1",
        taskClass: "default",
        chain: ["openai/gpt-5", "anthropic/claude-sonnet", "openai/gpt-5-mini"],
        costLimitMicros: 1000,
        updatedAt: new Date().toISOString(),
      },
    ];
    const resolved = await resolveRoute({
      routes,
      taskClass: "default",
      available: (candidate) => candidate !== "openai/gpt-5",
    });
    expect(resolved?.model).toBe("anthropic/claude-sonnet");
    expect(resolved?.fallbacks).toEqual(["openai/gpt-5-mini"]);
    expect(exceedsCostLimit(resolved!, 1000)).toBe(true);
    expect(exceedsCostLimit(resolved!, 999)).toBe(false);
    expect(
      await resolveRoute({
        routes,
        taskClass: "default",
        available: () => false,
      }),
    ).toBeNull();
  });

  test("model routes upsert, resolve and enforce admin-only global writes", async () => {
    const app = harness({ id: "user_1", role: "user" });
    const audit = memoryAudit();
    app.route(
      "/api/model-routes",
      createModelRoutes(
        { store: memoryModelStore(), auditStore: audit },
        async (_c, next) => next(),
      ),
    );
    const saved = await app.request("/api/model-routes", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskClass: "fast",
        chain: ["openai/gpt-5-mini", "openai/gpt-5-nano"],
        costLimitMicros: 250000,
      }),
    });
    expect(saved.status).toBe(200);
    expect(audit.rows[0]?.targetType).toBe("model_route");

    const resolved = await app.request(
      "/api/model-routes/resolve?taskClass=fast&spentMicros=100",
    );
    const body = (await resolved.json()) as {
      route: { model: string; fallbacks: string[] };
      overCostLimit: boolean;
    };
    expect(body.route.model).toBe("openai/gpt-5-mini");
    expect(body.route.fallbacks).toEqual(["openai/gpt-5-nano"]);
    expect(body.overCostLimit).toBe(false);

    const global = await app.request("/api/model-routes", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskClass: "default",
        chain: ["openai/gpt-5"],
        global: true,
      }),
    });
    expect(global.status).toBe(403);

    const unknown = await app.request(
      "/api/model-routes/resolve?taskClass=bogus",
    );
    expect(unknown.status).toBe(400);
  });

  test("store lists effective routes with owner overriding the environment default", async () => {
    const rows: ModelRouteRecord[] = [];
    const store = createModelRouteStore(
      {
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: async () => rows,
            }),
          }),
        }),
      } as never,
      { ORBO_MODEL_ROUTE_DEFAULT: "openai/gpt-5" },
    );
    rows.push({
      id: "r1",
      ownerUserId: "user_1",
      taskClass: "default",
      chain: ["anthropic/claude-sonnet"],
      costLimitMicros: null,
      updatedAt: new Date(),
    } as never);
    const list = await store.list("user_1");
    expect(list.find((r) => r.taskClass === "default")?.chain).toEqual([
      "anthropic/claude-sonnet",
    ]);
    // Task classes with no configured route are not listed; resolveRoute answers null for them.
    expect(list.find((r) => r.taskClass === "fast")).toBeUndefined();
  });
});

describe("G6 workflows and hooks", () => {
  test("workflow upsert mirrors instructions into the skills store and toggles enabled", async () => {
    const app = harness();
    const audit = memoryAudit();
    const installed: { slug: string; instructions: string }[] = [];
    app.route(
      "/api/workflows",
      createWorkflowRoutes(
        {
          store: memoryWorkflowStore(),
          auditStore: audit,
          skills: {
            async installSkill(input) {
              installed.push({
                slug: input.slug,
                instructions: input.instructions,
              });
            },
            async uninstallSkill() {},
          },
        },
        async (_c, next) => next(),
      ),
    );
    const created = await app.request("/api/workflows", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Release checklist",
        kind: "workflow",
        steps: [
          { name: "Test", instruction: "Run the test suite" },
          { name: "Tag", instruction: "Create the release tag" },
        ],
      }),
    });
    expect(created.status).toBe(201);
    const workflow = ((await created.json()) as { workflow: WorkflowRecord })
      .workflow;
    expect(workflow.slug).toBe("release-checklist");
    expect(installed[0]?.slug).toBe("release-checklist");
    expect(installed[0]?.instructions).toContain("Run the test suite");

    const toggled = await app.request(
      "/api/workflows/release-checklist/enabled",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(toggled.status).toBe(200);
    expect(
      ((await toggled.json()) as { workflow: WorkflowRecord }).workflow.enabled,
    ).toBe(false);
  });

  test("hook definitions default the timeout and runHookWithTimeout aborts a slow hook", async () => {
    const app = harness();
    app.route(
      "/api/workflows",
      createWorkflowRoutes({ store: memoryWorkflowStore() }, async (_c, next) =>
        next(),
      ),
    );
    const created = await app.request("/api/workflows", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Audit before run",
        kind: "hook",
        hook: { trigger: "before_run", action: "Check the change log" },
      }),
    });
    const workflow = ((await created.json()) as { workflow: WorkflowRecord })
      .workflow;
    expect(workflow.definition).toEqual({
      kind: "hook",
      hook: {
        trigger: "before_run",
        action: "Check the change log",
        timeoutMs: 15000,
      },
    });
    expect(workflowInstructions(workflow.definition)).toContain("before_run");

    const timedOut = await runHookWithTimeout(
      () => new Promise((resolve) => setTimeout(() => resolve("late"), 200)),
      10,
    );
    expect(timedOut.timedOut).toBe(true);

    const ok = await runHookWithTimeout(async () => "fast", 1000);
    expect(ok).toEqual({ timedOut: false, value: "fast" });
  });
});

describe("G7 side-question agent", () => {
  test("answers without tools and refuses when no model is configured", async () => {
    const app = harness();
    const prompts: string[] = [];
    app.route(
      "/api/side-questions",
      createSideQuestionRoutes(
        {
          ask: async (prompt) => {
            prompts.push(prompt);
            return "It is checking the test results.";
          },
        },
        async (_c, next) => next(),
      ),
    );
    const response = await app.request("/api/side-questions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        question: "What is it doing?",
        runContext: "Running tests",
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { answer: string };
    expect(body.answer).toBe("It is checking the test results.");
    expect(prompts[0]).toContain("no tools");
    expect(prompts[0]).toContain("What is it doing?");
    expect(sideQuestionPrompt({ question: "q" })).toContain("Question: q");

    const unconfigured = harness();
    unconfigured.route(
      "/api/side-questions",
      createSideQuestionRoutes({}, async (_c, next) => next()),
    );
    const refused = await unconfigured.request("/api/side-questions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "Anything?" }),
    });
    expect(refused.status).toBe(503);
  });
});

describe("G8 traces and replay", () => {
  test("trace append assigns sequence numbers and reads back in order", async () => {
    const store = memoryTraceStore();
    await store.append({
      ownerUserId: "user_1",
      runId: "run_1",
      events: [{ kind: "step", event: { n: 1 } }],
    });
    await store.append({
      ownerUserId: "user_1",
      runId: "run_1",
      events: [
        { kind: "tool", event: { name: "search" } },
        { kind: "done", event: {} },
      ],
    });
    const trace = await store.list("user_1", "run_1");
    expect(trace?.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(trace?.events.map((e) => e.kind)).toEqual(["step", "tool", "done"]);
  });

  test("replay rebuilds events from the task ledger and audit rows", async () => {
    const ledger = memoryLedger();
    const offered = await ledger.offer({
      key: "run_1",
      producer: { kind: "goal", id: "user_1" },
      scheduledFor: new Date(),
    });
    const run = await ledger.startRun(offered.task.id);
    await ledger.finishRun(run.id, "succeeded");
    await ledger.recordReceipt(run.id, { title: "Done", detail: "All good" });

    const auditReader = {
      async list() {
        return {
          events: [
            {
              id: "a1",
              actorUserId: "user_1",
              initiatorKind: "person",
              initiatorId: null,
              eventType: "configuration.changed",
              targetType: "run",
              targetId: "run_1",
              payload: { note: "hi" },
              createdAt: "2026-12-19T00:00:01.000Z",
            },
          ],
          nextCursor: null,
        };
      },
    };
    const replayed = await replayFromSources({
      runId: "run_1",
      ownerUserId: "user_1",
      ledger,
      auditReader: auditReader as never,
    });
    const kinds = replayed.events.map((e) => e.kind);
    expect(kinds).toContain("ledger.task");
    expect(kinds).toContain("ledger.run");
    expect(kinds).toContain("ledger.receipt");
    expect(kinds).toContain("audit.configuration.changed");
  });

  test("trace routes record events, replay and toggle /debug", async () => {
    const app = harness();
    const audit = memoryAudit();
    app.route(
      "/api/traces",
      createTraceRoutes(
        { store: memoryTraceStore(), auditStore: audit },
        async (_c, next) => next(),
      ),
    );
    const appended = await app.request("/api/traces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runId: "run_1",
        agentId: "bot_a",
        events: [{ kind: "step", event: { n: 1 } }],
      }),
    });
    expect(appended.status).toBe(201);
    const read = await app.request("/api/traces/run_1");
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      trace: { events: { kind: string }[] };
    };
    expect(body.trace.events[0]?.kind).toBe("step");

    const debug = await app.request("/api/traces/run_1/debug", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(debug.status).toBe(200);
    expect(audit.rows[0]?.targetType).toBe("run_debug");

    const missing = await app.request("/api/traces/never_seen");
    expect(missing.status).toBe(404);
  });
});
