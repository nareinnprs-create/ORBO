import { describe, expect, test } from "bun:test";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import type { ResponsibilityStore } from "../src/responsibilities/types";
import {
  createSavingsGoal,
  isSavingsGoal,
  SAVINGS_GOAL_CATEGORY,
  SAVINGS_GOAL_MILESTONES,
  savingsGoalInput,
  savingsGoalMilestones,
} from "../src/work/finance";
import { createFinanceRoutes } from "../src/work/finance-routes";
import type { Task, TaskLedger, TaskReceipt, TaskRun } from "../src/work/tasks";

/**
 * Finance over HTTP (24 §2c, F-04): CSV import, the summary read, and the
 * savings-goal action. The ledger and goals store are in-memory doubles here —
 * the durable ledger sequence is pinned in `finance.test.ts` — so what this
 * pins is the transport: the status codes, the replay key, the envelope, the
 * row-carrying failure, and the goal's category and two fixed milestones.
 */

const EXAMPLE_CSV = [
  "date,description,amount,category",
  "2026-09-01,Salary,-4200,Income",
  "2026-09-02,Groceries,82.40,Food",
  "2026-09-03,Subscription,12.99,Fun",
  "2026-09-04,Coffee,3.50,Food",
].join("\n");

const actor = { id: "u1", email: "u1@example.test", role: "user" } as never;

function memoryLedger(): TaskLedger {
  const tasks = new Map<string, Task>();
  const runs = new Map<string, TaskRun>();
  const receipts = new Map<string, TaskReceipt>();
  let n = 0;
  return {
    async offer(input) {
      const existing = tasks.get(input.key);
      if (existing) return { task: existing, offered: false };
      n += 1;
      const task: Task = {
        id: `task-${n}`,
        key: input.key,
        producer: input.producer,
        scheduledFor: input.scheduledFor,
        status: "open",
        createdAt: new Date(),
      };
      tasks.set(input.key, task);
      return { task, offered: true };
    },
    async startRun(taskId) {
      n += 1;
      const run: TaskRun = {
        id: `run-${n}`,
        taskId,
        status: "running",
        startedAt: new Date(),
        finishedAt: null,
        error: null,
      };
      runs.set(taskId, run);
      return run;
    },
    async finishRun(runId, status, error) {
      const run = [...runs.values()].find(
        (candidate) => candidate.id === runId,
      );
      if (!run) throw new Error("missing run");
      const finished = {
        ...run,
        status,
        error: error ?? null,
        finishedAt: new Date(),
      };
      runs.set(run.taskId, finished);
      return finished;
    },
    async recordReceipt(runId, input) {
      const run = [...runs.values()].find(
        (candidate) => candidate.id === runId,
      );
      if (!run) throw new Error("missing run");
      const existing = receipts.get(runId);
      if (existing) return existing;
      n += 1;
      const receipt: TaskReceipt = {
        id: `event-${n}`,
        taskId: run.taskId,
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
      return runs.get(taskId) ?? null;
    },
    async receiptForRun(runId) {
      return receipts.get(runId) ?? null;
    },
    async findByKey(key) {
      return tasks.get(key) ?? null;
    },
    async counts() {
      return {
        tasks: tasks.size,
        runs: runs.size,
        receipts: receipts.size,
      };
    },
  };
}

const created: unknown[] = [];
const goalsStore = {
  async create(_owner: string, input: unknown) {
    created.push(input);
    return {
      id: "goal-1",
      ...(input as Record<string, unknown>),
    } as never;
  },
} as unknown as Pick<ResponsibilityStore, "create">;

const goalRows: {
  id: string;
  title: string;
  milestones: { id: string; title: string; done: boolean }[];
}[] = [];

function as(id = "u1") {
  const signedIn: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", actor);
    await next();
  };
  void id;
  return new Hono().route(
    "/api/finance",
    createFinanceRoutes(
      {
        ledger: memoryLedger(),
        goals: goalsStore,
        listGoals: async () => goalRows as never,
      },
      signedIn,
    ),
  );
}

function post(path: string, body: unknown) {
  return as().request(`/api/finance${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("finance import route", () => {
  test("a valid CSV answers 201 with the report, task, run and receipt", async () => {
    const response = await post("/imports", { csv: EXAMPLE_CSV, key: "k1" });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      key: string;
      report: { spending: number; saved: number; count: number };
      task: { producer: { kind: string; id: string } };
      run: { status: string };
      receipt: { title: string; detail: string };
      offered: boolean;
    };
    expect(body.key).toBe("k1");
    expect(body.offered).toBe(true);
    expect(body.report.spending).toBe(98.89);
    expect(body.report.saved).toBe(4101.11);
    expect(body.task.producer).toEqual({
      kind: "finance",
      id: "finance-import",
    });
    expect(body.run.status).toBe("succeeded");
    expect(body.receipt.title).toBe("Spending tracker");
    expect(body.receipt.detail).toBe("4 transactions · 98.89 spent");
  });

  test("the same key imports once and answers offered: false", async () => {
    const app = as();
    const send = () =>
      app.request("http://orbo.local/api/finance/imports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ csv: EXAMPLE_CSV, key: "replay" }),
      });
    const first = (await (await send()).json()) as {
      task: { id: string };
      offered: boolean;
    };
    const second = (await (await send()).json()) as {
      task: { id: string };
      offered: boolean;
    };
    expect(first.offered).toBe(true);
    expect(second.offered).toBe(false);
    expect(second.task.id).toBe(first.task.id);
  });

  test("an invalid CSV answers 422 with the failed run and the row-carrying reason", async () => {
    const response = await post("/imports", {
      csv: "date,description,amount,category\nnot-a-date,Coffee,10,Food",
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as {
      report: unknown;
      run: { status: string; error: string };
      receipt: { title: string; detail: string };
    };
    expect(body.report).toBeNull();
    expect(body.run.status).toBe("failed");
    expect(body.run.error).toContain("Row 2 needs an ISO date");
    expect(body.receipt.title).toBe("Import failed");
    expect(body.receipt.detail).toContain("Row 2 needs an ISO date");
  });

  test("a body without CSV text is refused 400", async () => {
    const response = await post("/imports", { key: "k2" });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Send the transaction CSV to import.",
    });
  });

  test("the summary read re-derives for a known key and 404s an unknown one", async () => {
    const app = as();
    await app.request("http://orbo.local/api/finance/imports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ csv: EXAMPLE_CSV, key: "known" }),
    });
    const known = await app.request(
      `http://orbo.local/api/finance/imports/known?csv=${encodeURIComponent(EXAMPLE_CSV)}`,
    );
    expect(known.status).toBe(200);
    await expect(known.json()).resolves.toMatchObject({
      key: "known",
      report: { spending: 98.89 },
    });
    const unknown = await app.request(
      `http://orbo.local/api/finance/imports/missing?csv=${encodeURIComponent(EXAMPLE_CSV)}`,
    );
    expect(unknown.status).toBe(404);
  });
});

describe("savings-goal action", () => {
  test("the goal wording carries the Finances category and the two fixed milestones", () => {
    expect(SAVINGS_GOAL_CATEGORY).toBe("Finances");
    expect(savingsGoalMilestones()).toEqual([
      {
        id: "choose-savings-target",
        title: "Choose a savings target",
        done: false,
      },
      {
        id: "review-spending-weekly",
        title: "Review spending each week",
        done: false,
      },
    ]);
    const input = savingsGoalInput({
      agentId: "diya",
      channelId: "c1",
      source: "4 transactions · 98.89 spent",
    });
    expect(input.title).toBe("Finances: Savings goal");
    expect(input.instruction).toContain(
      "Inspired by 4 transactions · 98.89 spent",
    );
    expect(input.instruction).toContain("Finances");
    expect(input.milestones.map((milestone) => milestone.id)).toEqual(
      SAVINGS_GOAL_MILESTONES.map((milestone) => milestone.id),
    );
    expect(input.subscriptions).toEqual([]);
  });

  test("only a goal carrying the two fixed milestones reads back as a savings goal", () => {
    expect(isSavingsGoal({ milestones: savingsGoalMilestones() })).toBe(true);
    expect(isSavingsGoal({ milestones: [] })).toBe(false);
    expect(
      isSavingsGoal({
        milestones: [{ id: "choose-savings-target", title: "x", done: true }],
      }),
    ).toBe(false);
  });

  test("creating through the store keeps ownership and target validation in the store", async () => {
    created.length = 0;
    const goal = await createSavingsGoal({
      store: goalsStore,
      ownerUserId: "u1",
      agentId: "diya",
      channelId: "c1",
      source: "4 transactions · 98.89 spent",
    });
    expect((goal as { id: string }).id).toBe("goal-1");
    expect(created[0]).toMatchObject({
      agentId: "diya",
      channelId: "c1",
      title: "Finances: Savings goal",
      milestones: savingsGoalMilestones(),
    });
  });

  test("the route creates the goal and lists only savings goals", async () => {
    goalRows.length = 0;
    goalRows.push(
      {
        id: "goal-1",
        title: "Finances: Savings goal",
        milestones: savingsGoalMilestones(),
      },
      { id: "goal-2", title: "Other goal", milestones: [] },
    );
    const response = await post("/savings-goals", {
      agentId: "diya",
      channelId: "c1",
      source: "4 transactions · 98.89 spent",
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      goal: { title: string; milestones: { id: string; done: boolean }[] };
    };
    expect(body.goal.title).toBe("Finances: Savings goal");
    expect(body.goal.milestones.map((milestone) => milestone.id)).toEqual([
      "choose-savings-target",
      "review-spending-weekly",
    ]);
    const list = await as().request(
      "http://orbo.local/api/finance/savings-goals",
    );
    expect(list.status).toBe(200);
    const listed = (await list.json()) as { goals: { id: string }[] };
    expect(listed.goals.map((goal) => goal.id)).toEqual(["goal-1"]);
  });

  test("a goal request missing its Bot, conversation or summary is refused 400", async () => {
    const response = await post("/savings-goals", { agentId: "diya" });
    expect(response.status).toBe(400);
  });
});
