import { describe, expect, test } from "bun:test";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { LLMock } from "@copilotkit/aimock";
import { Hono } from "hono";
import type { AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { type RuntimeModel, resolveRuntimeAgents } from "../src/copilot";
import {
  enterPlanModeFromChat,
  modelRoutingForRun,
  parseGoalCommand,
  parsePlanCommand,
  planModeInstruction,
  runGoalFromChat,
  taskClassForInitiator,
} from "../src/parity/chat-turn";
import {
  exceedsCostLimit,
  type ModelRouteRecord,
  type ModelRouteStore,
  resolveRoute,
} from "../src/parity/models";
import {
  createPlanRoutes,
  type PlanRunRecord,
  type PlanStore,
} from "../src/parity/plan";
import {
  createSideQuestionRoutes,
  MAX_SIDE_CONTEXT,
  sideQuestionPrompt,
} from "../src/parity/side-question";
import {
  createSubagentRoutes,
  createSubagentService,
  type SubagentMessageRecord,
  type SubagentRecord,
  type SubagentStore,
} from "../src/parity/subagents";
import {
  createWorkflowRoutes,
  fireHooks,
  runWorkflow,
  type WorkflowRecord,
  type WorkflowStore,
  type WorkflowTurnRunner,
} from "../src/parity/workflows";
import {
  createWorktreeRoutes,
  createWorktreeService,
  type WorktreeGit,
  type WorktreeRecord,
  type WorktreeStore,
} from "../src/parity/worktrees";
import type { TaskLedger, TaskReceipt, TaskRun } from "../src/work/tasks";

const model: RuntimeModel = { provider: "openai", defaultModel: "gpt-5.5" };

function memoryAudit(): AuditStore & {
  rows: { eventType: string; targetType: string; targetId?: string }[];
} {
  const rows: { eventType: string; targetType: string; targetId?: string }[] =
    [];
  return {
    rows,
    async insert(event) {
      rows.push(event as (typeof rows)[number]);
    },
  };
}

function harness(actor = { id: "user_1", role: "user" as const }) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  return app;
}

/** An LLMock-backed OpenAI-compatible endpoint with the base URL saved and restored. */
async function withModelFixture(
  body: (llm: LLMock) => Promise<void>,
): Promise<void> {
  const llm = new LLMock();
  const originalBase = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = await llm.start();
  llm.onMessage(/.*/, { type: "text", content: "Fixture reply." });
  try {
    await body(llm);
  } finally {
    if (originalBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = originalBase;
    await llm.stop();
  }
}

/** `resolveRuntimeAgents` takes its optional collaborators positionally; name the two we use. */
function runtimeAgents(extras: {
  planModeForThread?: (threadId: string) => Promise<string | null>;
  modelRoutingForRun?: (input: {
    runId: string;
    threadId: string;
  }) => ReturnType<typeof modelRoutingForRun> | null;
}) {
  return resolveRuntimeAgents(
    () => [
      {
        id: "bot",
        name: "Bot",
        type: "built_in" as const,
        systemPrompt: "Be helpful.",
      },
    ],
    model,
    async () => "synthetic-key",
    undefined, // stallGuard
    undefined, // loadTools
    undefined, // signRun
    undefined, // computerGuidance
    undefined, // loadVendors
    undefined, // selection
    undefined, // agentFetch
    undefined, // handoff
    undefined, // onlyBotId
    undefined, // loadInstructions
    undefined, // initiator
    undefined, // loadAttachment
    undefined, // markAttachmentsSent
    undefined, // acquireLearnedSkills
    undefined, // loadPersonalMemory
    undefined, // loadPersonalContext
    undefined, // loadWorkspaceContext
    undefined, // loadServerInstructions
    extras.planModeForThread,
    extras.modelRoutingForRun,
  );
}

function runInput(threadId = "thread-1", runId = "run-1"): RunAgentInput {
  return {
    threadId,
    runId,
    messages: [{ id: "user-1", role: "user", content: "Hello there." }],
    tools: [],
    context: [],
    state: {},
    forwardedProps: {},
  };
}

async function collect(
  agent: {
    run(input: RunAgentInput): { subscribe(o: unknown): unknown };
  },
  input: RunAgentInput,
): Promise<BaseEvent[]> {
  const events: BaseEvent[] = [];
  await new Promise<void>((resolve) => {
    agent.run(input).subscribe({
      next: (event: BaseEvent) => events.push(event),
      error: () => resolve(),
      complete: () => resolve(),
    });
  });
  return events;
}

function memoryRoutes(
  routes: ModelRouteRecord[],
  spent: number,
): ModelRouteStore & { usage: { model: string; taskClass: string }[] } {
  const usage: { model: string; taskClass: string }[] = [];
  return {
    usage,
    async list() {
      return routes;
    },
    async upsert() {
      throw new Error("not used");
    },
    async remove() {
      return false;
    },
    async recordUsage(input) {
      usage.push({ model: input.model, taskClass: input.taskClass });
    },
    async spentToday() {
      return spent;
    },
  };
}

function route(
  taskClass: ModelRouteRecord["taskClass"],
  chain: string[],
  costLimitMicros: number | null,
): ModelRouteRecord {
  return {
    id: `route_${taskClass}`,
    ownerUserId: "user_1",
    taskClass,
    chain,
    costLimitMicros,
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------
// G5 — model routing in the live model call
// ---------------------------------------------------------------------------------------------

describe("G5 model routing in the agent loop", () => {
  test("a routed task class sends the request to the routed model and records usage", async () => {
    await withModelFixture(async (llm) => {
      const routes = memoryRoutes(
        [
          route(
            "default",
            ["openai/routed-model", "openai/fallback-model"],
            10_000,
          ),
        ],
        0,
      );
      const agents = await runtimeAgents({
        modelRoutingForRun: () =>
          modelRoutingForRun({
            routes,
            ownerUserId: "user_1",
          }),
      });
      const events = await collect(agents.bot!, runInput());
      expect(events.some((event) => event.type === EventType.RUN_ERROR)).toBe(
        false,
      );
      const body = llm.getRequests()[0]?.body as { model?: unknown };
      expect(body.model).toBe("routed-model");
      // The run recorded the route at start, and the routed model's usage on finish.
      expect(routes.usage.some((u) => u.model === "openai/routed-model")).toBe(
        true,
      );
    });
  });

  test("a fallback candidate is used when the first is unavailable", async () => {
    await withModelFixture(async (llm) => {
      const routes = memoryRoutes(
        [route("default", ["openai/primary", "openai/secondary"], null)],
        0,
      );
      const agents = await runtimeAgents({
        modelRoutingForRun: () =>
          modelRoutingForRun({
            routes,
            ownerUserId: "user_1",
            available: (candidate) => candidate !== "openai/primary",
          }),
      });
      await collect(agents.bot!, runInput());
      const body = llm.getRequests()[0]?.body as { model?: unknown };
      expect(body.model).toBe("secondary");
    });
  });

  test("a cost limit already reached refuses the run before any model call", async () => {
    await withModelFixture(async (llm) => {
      const routes = memoryRoutes(
        [route("default", ["openai/routed-model"], 500)],
        500,
      );
      const agents = await runtimeAgents({
        modelRoutingForRun: () =>
          modelRoutingForRun({
            routes,
            ownerUserId: "user_1",
          }),
      });
      const events = await collect(agents.bot!, runInput());
      const error = events.find((event) => event.type === EventType.RUN_ERROR);
      expect(error).toBeDefined();
      expect(
        error && "message" in error ? String(error.message) : "",
      ).toContain("cost limit");
      expect(llm.getRequests()).toHaveLength(0);
    });
  });

  test("automation task class is used for routine initiators and default otherwise", () => {
    expect(taskClassForInitiator({ kind: "routine" })).toBe("automation");
    expect(taskClassForInitiator({ kind: "responsibility" })).toBe(
      "automation",
    );
    expect(taskClassForInitiator({ kind: "person" })).toBe("default");
    expect(taskClassForInitiator(undefined)).toBe("default");
  });

  test("resolveRoute + exceedsCostLimit agree with the store's spent total", async () => {
    const routes = [route("fast", ["openai/fast"], 1000)];
    const resolved = await resolveRoute({ routes, taskClass: "fast" });
    expect(resolved?.model).toBe("openai/fast");
    expect(exceedsCostLimit(resolved!, 1000)).toBe(true);
    expect(exceedsCostLimit(resolved!, 999)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// G1 — plan mode prompt injection
// ---------------------------------------------------------------------------------------------

describe("G1 plan mode prompt injection", () => {
  test("a conversation in plan mode gets the plan-mode instruction in its prompt", async () => {
    await withModelFixture(async (llm) => {
      const asked: string[] = [];
      const agents = await runtimeAgents({
        planModeForThread: async (threadId) => {
          asked.push(threadId);
          return threadId === "thread-plan"
            ? planModeInstruction("Ship the release notes")
            : null;
        },
      });
      await collect(agents.bot!, runInput("thread-plan"));
      expect(asked).toEqual(["thread-plan"]);
      const body = JSON.stringify(llm.getRequests()[0]?.body);
      expect(body).toContain("PLAN MODE IS ON");
      expect(body).toContain("Ship the release notes");
    });
  });

  test("a conversation not in plan mode gets no plan-mode instruction", async () => {
    await withModelFixture(async (llm) => {
      const agents = await runtimeAgents({
        planModeForThread: async () => null,
      });
      await collect(agents.bot!, runInput("thread-other"));
      expect(JSON.stringify(llm.getRequests()[0]?.body)).not.toContain(
        "PLAN MODE IS ON",
      );
    });
  });

  test("planModeInstruction names the condition when there is one", () => {
    expect(planModeInstruction()).toContain("PLAN MODE IS ON");
    expect(planModeInstruction("Keep it short")).toContain("Keep it short");
  });
});

// ---------------------------------------------------------------------------------------------
// G1/G30 — `/goal` and `/plan` chat commands
// ---------------------------------------------------------------------------------------------

function memoryPlanStore(): PlanStore & { rows: PlanRunRecord[] } {
  const rows: PlanRunRecord[] = [];
  return {
    rows,
    async create(input) {
      const record: PlanRunRecord = {
        id: `plan_${rows.length + 1}`,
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
      rows.push(record);
      return record;
    },
    async planModeForThread(_owner, threadId) {
      return (
        rows.find(
          (row) =>
            row.mode === "plan" &&
            row.source === "chat" &&
            row.threadId === threadId &&
            (row.status === "open" || row.status === "running"),
        ) ?? null
      );
    },
    async get(_owner, id) {
      return rows.find((row) => row.id === id) ?? null;
    },
    async list() {
      return [...rows];
    },
    async update(_owner, id, patch) {
      const row = rows.find((r) => r.id === id);
      if (!row) return null;
      Object.assign(row, patch, { updatedAt: new Date().toISOString() });
      return row;
    },
    async remove(_owner, id) {
      const index = rows.findIndex((row) => row.id === id);
      if (index === -1) return false;
      rows.splice(index, 1);
      return true;
    },
  };
}

function memoryLedger(): TaskLedger {
  const runs = new Map<string, TaskRun>();
  const receipts = new Map<string, TaskReceipt>();
  let n = 0;
  return {
    async offer(input) {
      return {
        task: {
          id: `task_${++n}`,
          key: input.key,
          producer: input.producer as never,
          scheduledFor: input.scheduledFor,
          status: "open",
          createdAt: new Date(),
        } as never,
        offered: true,
      };
    },
    async startRun(taskId) {
      const run = {
        id: `run_${++n}`,
        taskId,
        status: "running",
        startedAt: new Date(),
      } as unknown as TaskRun;
      runs.set(run.id, run);
      return run;
    },
    async runForTask(taskId) {
      return [...runs.values()].find((run) => run.taskId === taskId) ?? null;
    },
    async finishRun(runId, status, error) {
      const run = runs.get(runId);
      if (run) Object.assign(run, { status, error: error ?? null });
      return run ?? null;
    },
    async recordReceipt(runId, input) {
      receipts.set(runId, input as TaskReceipt);
      return input as TaskReceipt;
    },
    async list() {
      return { tasks: [], runs: [] };
    },
  } as unknown as TaskLedger;
}

describe("G1/G30 /goal and /plan chat commands", () => {
  test("parseGoalCommand reads the condition and ignores other text", () => {
    expect(parseGoalCommand("/goal the tests pass")).toBe("the tests pass");
    expect(parseGoalCommand("  /goal   spaced   ")).toBe("spaced");
    expect(parseGoalCommand("/goal")).toBeNull();
    expect(parseGoalCommand("/goals are not commands")).toBeNull();
    expect(parseGoalCommand("hello")).toBeNull();
  });

  test("parsePlanCommand matches only a bare /plan", () => {
    expect(parsePlanCommand("/plan")).toBe(true);
    expect(parsePlanCommand("  /plan  ")).toBe(true);
    expect(parsePlanCommand("/plan something")).toBe(false);
    expect(parsePlanCommand("/planner")).toBe(false);
  });

  test("runGoalFromChat drives the goal loop through the turn agent and judge", async () => {
    const store = memoryPlanStore();
    const ledger = memoryLedger();
    const instructions: string[] = [];
    const outcome = await runGoalFromChat({
      text: "/goal the report is published",
      ownerUserId: "user_1",
      runId: "run-goal-1",
      agentId: "bot",
      agent: async (instruction, iteration) => {
        instructions.push(`[${iteration}] ${instruction}`);
        return `Attempt ${iteration}: published the report.`;
      },
      judge: async () =>
        '{"satisfied": true, "reason": "The transcript shows the report was published."}',
      plan: { store, ledger },
    });
    expect(outcome.kind).toBe("ran");
    if (outcome.kind !== "ran") return;
    expect(outcome.result.satisfied).toBe(true);
    expect(outcome.result.iterations).toBe(1);
    expect(outcome.result.run.source).toBe("api");
    expect(outcome.result.run.taskId).not.toBeNull();
    expect(instructions[0]).toContain(
      "Goal condition: the report is published",
    );
    expect(instructions[0]).toContain("First attempt");
    expect(store.rows).toHaveLength(1);
  });

  test("runGoalFromChat loops until the judge is satisfied", async () => {
    const store = memoryPlanStore();
    let judged = 0;
    const outcome = await runGoalFromChat({
      text: "/goal done",
      ownerUserId: "user_1",
      runId: "run-goal-2",
      agent: async (_instruction, iteration) => `Answer ${iteration}`,
      judge: async () => {
        judged++;
        return judged >= 2
          ? '{"satisfied": true, "reason": "Done."}'
          : '{"satisfied": false, "reason": "Not yet."}';
      },
      plan: { store, maxIterations: 5 },
    });
    expect(outcome.kind).toBe("ran");
    if (outcome.kind !== "ran") return;
    expect(outcome.result.satisfied).toBe(true);
    expect(outcome.result.iterations).toBe(2);
    // The second iteration's prompt carries the first attempt's transcript.
    expect(outcome.result.run.transcript.length).toBe(4);
  });

  test("runGoalFromChat leaves ordinary text alone", async () => {
    const outcome = await runGoalFromChat({
      text: "what is on my plate",
      ownerUserId: "user_1",
      runId: "run-x",
      agent: async () => {
        throw new Error("must not run");
      },
      judge: async () => {
        throw new Error("must not judge");
      },
      plan: { store: memoryPlanStore() },
    });
    expect(outcome.kind).toBe("not-goal");
  });

  test("enterPlanModeFromChat opens one chat plan row per thread", async () => {
    const store = memoryPlanStore();
    const first = await enterPlanModeFromChat({
      store,
      ownerUserId: "user_1",
      threadId: "thread-1",
    });
    expect(first?.mode).toBe("plan");
    expect(first?.source).toBe("chat");
    expect(first?.threadId).toBe("thread-1");
    const second = await enterPlanModeFromChat({
      store,
      ownerUserId: "user_1",
      threadId: "thread-1",
    });
    expect(second?.id).toBe(first?.id);
    expect(store.rows).toHaveLength(1);
    expect(await store.planModeForThread("user_1", "thread-1")).not.toBeNull();
    expect(await store.planModeForThread("user_1", "thread-2")).toBeNull();
  });

  test("the plan route still creates an api-sourced row", async () => {
    const app = harness();
    const store = memoryPlanStore();
    app.route(
      "/api/plan",
      createPlanRoutes({ store }, async (_c, next) => next()),
    );
    const response = await app.request("/api/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "plan" }),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { run: PlanRunRecord };
    expect(body.run.source).toBe("api");
    expect(body.run.threadId).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// G6 — workflow run execution and hooks
// ---------------------------------------------------------------------------------------------

function memoryWorkflowStore(initial: WorkflowRecord[] = []): WorkflowStore {
  const rows = new Map<string, WorkflowRecord>(
    initial.map((row) => [row.slug, row]),
  );
  return {
    async get(ownerUserId, id) {
      return (
        [...rows.values()].find(
          (row) =>
            row.id === id &&
            (row.ownerUserId === ownerUserId || row.ownerUserId === null),
        ) ?? null
      );
    },
    async bySlug(slug) {
      return rows.get(slug) ?? null;
    },
    async list(ownerUserId, kind) {
      return [...rows.values()].filter(
        (row) =>
          (row.ownerUserId === ownerUserId || row.ownerUserId === null) &&
          (kind ? row.kind === kind : true),
      );
    },
    async upsert(input) {
      const existing = rows.get(input.slug);
      const record: WorkflowRecord = {
        id: existing?.id ?? `workflow_${rows.size + 1}`,
        ownerUserId: input.ownerUserId,
        slug: input.slug,
        title: input.title,
        description: input.description,
        kind: input.kind,
        definition: input.definition,
        skillSlug: input.skillSlug ?? input.slug,
        enabled: existing?.enabled ?? true,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      rows.set(input.slug, record);
      return record;
    },
    async setEnabled(ownerUserId, slug, enabled) {
      const row = rows.get(slug);
      if (!row || row.ownerUserId !== ownerUserId) return null;
      row.enabled = enabled;
      return row;
    },
    async remove(ownerUserId, slug) {
      const row = rows.get(slug);
      if (!row || row.ownerUserId !== ownerUserId) return false;
      return rows.delete(slug);
    },
  };
}

function workflowRecord(
  overrides: Partial<WorkflowRecord> &
    Pick<WorkflowRecord, "slug" | "kind" | "definition">,
): WorkflowRecord {
  return {
    id: `workflow_${overrides.slug}`,
    ownerUserId: "user_1",
    title: overrides.slug,
    description: "",
    skillSlug: overrides.slug,
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("G6 workflow and hook execution", () => {
  test("POST /api/workflows/:slug/run runs each step through the turn runner", async () => {
    const app = harness();
    const audit = memoryAudit();
    const store = memoryWorkflowStore([
      workflowRecord({
        slug: "release",
        kind: "workflow",
        definition: {
          kind: "workflow",
          steps: [
            { name: "Test", instruction: "Run the test suite" },
            {
              name: "Tag",
              instruction: "Create the release tag",
              agentId: "tagger",
            },
          ],
        },
      }),
    ]);
    const calls: { instruction: string; agentId?: string; step: string }[] = [];
    const runTurn: WorkflowTurnRunner = async (input) => {
      calls.push({
        instruction: input.instruction,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        step: input.step,
      });
      return `done: ${input.step}`;
    };
    app.route(
      "/api/workflows",
      createWorkflowRoutes(
        { store, auditStore: audit, runTurn },
        async (_c, next) => next(),
      ),
    );
    const response = await app.request("/api/workflows/release/run", {
      method: "POST",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      steps: { name: string; status: string; reply?: string }[];
    };
    expect(body.status).toBe("completed");
    expect(body.steps).toEqual([
      { name: "Test", status: "completed", reply: "done: Test" },
      { name: "Tag", status: "completed", reply: "done: Tag" },
    ]);
    expect(calls.map((call) => call.instruction)).toEqual([
      "Run the test suite",
      "Create the release tag",
    ]);
    expect(calls[1]?.agentId).toBe("tagger");
    expect(audit.rows.some((row) => row.targetType === "workflow")).toBe(true);
  });

  test("a failed step stops the workflow and reports which step failed", async () => {
    const app = harness();
    const store = memoryWorkflowStore([
      workflowRecord({
        slug: "release",
        kind: "workflow",
        definition: {
          kind: "workflow",
          steps: [
            { name: "Test", instruction: "Run the test suite" },
            { name: "Tag", instruction: "Create the release tag" },
          ],
        },
      }),
    ]);
    const runTurn: WorkflowTurnRunner = async (input) => {
      if (input.step === "Test") throw new Error("the tests failed");
      return "ok";
    };
    app.route(
      "/api/workflows",
      createWorkflowRoutes({ store, runTurn }, async (_c, next) => next()),
    );
    const response = await app.request("/api/workflows/release/run", {
      method: "POST",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      steps: { name: string; status: string; error?: string }[];
    };
    expect(body.status).toBe("failed");
    expect(body.steps).toHaveLength(1);
    expect(body.steps[0]).toMatchObject({
      name: "Test",
      status: "failed",
    });
    expect(body.steps[0]?.error).toContain("the tests failed");
  });

  test("before_run and after_run hooks fire around the steps, each with its timeout", async () => {
    const app = harness();
    const store = memoryWorkflowStore([
      workflowRecord({
        slug: "release",
        kind: "workflow",
        definition: {
          kind: "workflow",
          steps: [{ name: "Test", instruction: "Run the test suite" }],
        },
      }),
      workflowRecord({
        slug: "check-log",
        kind: "hook",
        definition: {
          kind: "hook",
          hook: {
            trigger: "before_run",
            action: "Check the change log",
            timeoutMs: 1000,
          },
        },
      }),
      workflowRecord({
        slug: "slow-hook",
        kind: "hook",
        definition: {
          kind: "hook",
          hook: { trigger: "after_run", action: "Summarise", timeoutMs: 10 },
        },
      }),
      workflowRecord({
        slug: "off-hook",
        kind: "hook",
        enabled: false,
        definition: {
          kind: "hook",
          hook: {
            trigger: "before_run",
            action: "Must not fire",
            timeoutMs: 1000,
          },
        },
      }),
    ]);
    const seen: string[] = [];
    const runTurn: WorkflowTurnRunner = async (input) => {
      seen.push(`${input.workflowSlug}:${input.step}`);
      if (input.workflowSlug === "slow-hook") {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return "ok";
    };
    app.route(
      "/api/workflows",
      createWorkflowRoutes({ store, runTurn }, async (_c, next) => next()),
    );
    const response = await app.request("/api/workflows/release/run", {
      method: "POST",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      hooks: {
        before: { trigger: string; status: string }[];
        after: { trigger: string; status: string; error?: string }[];
      };
    };
    expect(body.status).toBe("completed");
    expect(body.hooks.before).toHaveLength(1);
    expect(body.hooks.before[0]).toMatchObject({
      trigger: "before_run",
      status: "completed",
    });
    expect(body.hooks.after).toHaveLength(1);
    expect(body.hooks.after[0]).toMatchObject({
      trigger: "after_run",
      status: "timed_out",
    });
    expect(seen).toEqual([
      "check-log:before_run",
      "release:Test",
      "slow-hook:after_run",
    ]);
  });

  test("a hook record is refused by the run route and an unconfigured runner is a 503", async () => {
    const app = harness();
    const store = memoryWorkflowStore([
      workflowRecord({
        slug: "check-log",
        kind: "hook",
        definition: {
          kind: "hook",
          hook: { trigger: "before_run", action: "Check", timeoutMs: 1000 },
        },
      }),
      workflowRecord({
        slug: "release",
        kind: "workflow",
        definition: {
          kind: "workflow",
          steps: [{ name: "Test", instruction: "Run the test suite" }],
        },
      }),
    ]);
    app.route(
      "/api/workflows",
      createWorkflowRoutes({ store }, async (_c, next) => next()),
    );
    const hookRun = await app.request("/api/workflows/check-log/run", {
      method: "POST",
    });
    expect(hookRun.status).toBe(400);
    const unconfigured = await app.request("/api/workflows/release/run", {
      method: "POST",
    });
    expect(unconfigured.status).toBe(503);
    const missing = await app.request("/api/workflows/nope/run", {
      method: "POST",
    });
    expect(missing.status).toBe(404);
  });

  test("runWorkflow and fireHooks are usable directly", async () => {
    const workflow = workflowRecord({
      slug: "direct",
      kind: "workflow",
      definition: {
        kind: "workflow",
        steps: [{ name: "One", instruction: "Do one thing" }],
      },
    });
    const result = await runWorkflow(workflow, "user_1", async () => "reply");
    expect(result.status).toBe("completed");
    expect(result.steps[0]).toEqual({
      name: "One",
      status: "completed",
      reply: "reply",
    });
    const hook = workflowRecord({
      slug: "h",
      kind: "hook",
      definition: {
        kind: "hook",
        hook: { trigger: "after_run", action: "After", timeoutMs: 1000 },
      },
    });
    const outcomes = await fireHooks(
      [hook],
      "after_run",
      "user_1",
      async () => "x",
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.status).toBe("completed");
    expect(
      await fireHooks([hook], "before_run", "user_1", async () => "x"),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// G7 — side question with the current transcript excerpt
// ---------------------------------------------------------------------------------------------

describe("G7 side question from chat", () => {
  test("the prompt carries the transcript excerpt, capped, and the no-tools rule", () => {
    const prompt = sideQuestionPrompt({
      question: "What is it doing?",
      runContext: "Running the test suite",
      transcript: "Person: fix the build\nAssistant: I am running the tests.",
    });
    expect(prompt).toContain("no tools");
    expect(prompt).toContain("Running the test suite");
    expect(prompt).toContain("Person: fix the build");
    expect(prompt).toContain("Question: What is it doing?");
    const long = sideQuestionPrompt({
      question: "q",
      transcript: "x".repeat(MAX_SIDE_CONTEXT + 500),
    });
    expect(long).toContain("x".repeat(MAX_SIDE_CONTEXT));
    expect(long).not.toContain("x".repeat(MAX_SIDE_CONTEXT + 1));
  });

  test("the route answers from a stub model with the transcript the chat sent", async () => {
    const app = harness();
    const prompts: string[] = [];
    app.route(
      "/api/side-questions",
      createSideQuestionRoutes(
        {
          ask: async (prompt) => {
            prompts.push(prompt);
            return "It is running the tests.";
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
        runId: "run-1",
        agentId: "bot",
        transcript: "Assistant: Running the test suite now.",
      }),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { answer: string }).answer).toBe(
      "It is running the tests.",
    );
    expect(prompts[0]).toContain("Assistant: Running the test suite now.");
    expect(prompts[0]).toContain("You have no tools");
  });
});

// ---------------------------------------------------------------------------------------------
// G2/G3 — subagent and worktree runners execute through the service
// ---------------------------------------------------------------------------------------------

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
    async list() {
      return [...rows.values()];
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
      return messages.filter((message) => message.subagentId === subagentId);
    },
    async countChildren(_owner, parentId) {
      return [...rows.values()].filter((row) => row.parentId === parentId)
        .length;
    },
  };
}

function memoryWorktreeStore(): WorktreeStore & {
  rows: Map<string, WorktreeRecord>;
} {
  const rows = new Map<string, WorktreeRecord>();
  return {
    rows,
    async create(input) {
      const record: WorktreeRecord = {
        id: `worktree_${rows.size + 1}`,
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

function fakeGit(): WorktreeGit {
  return {
    async addWorktree() {},
    async removeWorktree() {},
    async rootOf(path) {
      return path;
    },
  };
}

describe("G2/G3 subagent and worktree runners", () => {
  test("a subagent run executes through the bound runner and records its result", async () => {
    const store = memorySubagentStore();
    const calls: { threadId: string; instruction: string; agentId: string }[] =
      [];
    const service = createSubagentService({
      store,
      runner: async (input) => {
        calls.push({
          threadId: input.threadId,
          instruction: input.instruction,
          agentId: input.agentId,
        });
        return { text: "The subagent finished." };
      },
    });
    const spawned = await service.spawn("user_1", null, {
      agentId: "worker",
      title: "Investigate",
    });
    const finished = await service.run(
      "user_1",
      spawned.id,
      "Find the failing test",
    );
    expect(finished.status).toBe("completed");
    expect(finished.result).toBe("The subagent finished.");
    expect(calls[0]).toMatchObject({
      threadId: spawned.threadId,
      instruction: "Find the failing test",
      agentId: "worker",
    });
    expect(finished.transcript.at(-1)?.text).toBe("The subagent finished.");
  });

  test("a worktree run executes through the bound runner in the worktree path", async () => {
    const store = memoryWorktreeStore();
    const calls: {
      worktreePath: string;
      branch: string;
      instruction: string;
    }[] = [];
    const service = createWorktreeService({
      store,
      git: fakeGit(),
      runner: async (input) => {
        calls.push({
          worktreePath: input.worktreePath,
          branch: input.branch,
          instruction: input.instruction,
        });
        return { text: "Changed the test file.", details: { files: 1 } };
      },
    });
    const created = await service.create("user_1", {
      repository: "/repo",
    });
    const ran = await service.run("user_1", created.id, "Fix the failing test");
    expect(ran.status).toBe("completed");
    expect(ran.result).toMatchObject({
      text: "Changed the test file.",
      files: 1,
    });
    expect(calls[0]).toMatchObject({
      worktreePath: created.worktreePath,
      branch: created.branch,
      instruction: "Fix the failing test",
    });
  });

  test("the subagent and worktree routes answer through the bound services", async () => {
    const app = harness();
    const subagents = createSubagentService({
      store: memorySubagentStore(),
      runner: async () => ({ text: "ok" }),
    });
    const worktrees = createWorktreeService({
      store: memoryWorktreeStore(),
      git: fakeGit(),
      runner: async () => ({ text: "ok" }),
    });
    app.route(
      "/api/subagents",
      createSubagentRoutes(subagents, async (_c, next) => next()),
    );
    app.route(
      "/api/worktrees",
      createWorktreeRoutes(worktrees, async (_c, next) => next()),
    );
    const spawned = await app.request("/api/subagents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "worker",
        title: "Investigate",
        instruction: "Find it",
      }),
    });
    expect(spawned.status).toBe(201);
    const created = await app.request("/api/worktrees", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repository: "/repo" }),
    });
    expect(created.status).toBe(201);
  });
});
