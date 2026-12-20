import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type {
  EnterpriseSettingsStore,
  ServiceAccount,
} from "../src/admin/enterprise-store";
import type { AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import {
  serviceAccountRefusal,
  serviceAccountTokenFrom,
} from "../src/auth/service-account";
import type { WorkItem, WorkQueue } from "../src/work/queue";
import type { ResearchTransport } from "../src/work/research";
import {
  createResearchRoutes,
  type ResearchTaskSource,
} from "../src/work/research-routes";
import type { Task, TaskLedger, TaskReceipt, TaskRun } from "../src/work/tasks";

/**
 * G38: service accounts are not limited to SCM read scope. A `research`-scoped token may call the
 * research API and a `tools`-scoped token may call the agent tool-callback route; the acting
 * identity is the service account (never a person's role), and each call leaves an audit row.
 */
const ACCOUNT: ServiceAccount = {
  id: "sa-1",
  name: "CI bot",
  description: null,
  ownerUserId: null,
  tokenPrefix: "obot_agt_abc",
  scopes: ["read", "research", "tools"],
  enabled: true,
  createdBy: "admin@orbo.test",
  lastUsedAt: null,
  createdAt: new Date().toISOString(),
};

function settingsWith(account: ServiceAccount | null): EnterpriseSettingsStore {
  return {
    async serviceAccountForToken(token: string) {
      return account && token === "obot_agt_good" ? account : null;
    },
  } as unknown as EnterpriseSettingsStore;
}

function auditFake(): AuditStore & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    async insert(event: { eventType: string }) {
      events.push(event.eventType);
    },
  } as unknown as AuditStore & { events: string[] };
}

const json = (
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): RequestInit => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

/* ------------------------------ minimal research doubles ------------------------------ */

function memoryLedger(): TaskLedger {
  const tasks = new Map<string, Task>();
  const runs = new Map<string, TaskRun>();
  const receipts = new Map<string, TaskReceipt>();
  let n = 0;
  const now = () => new Date();
  return {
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
}

function memoryQueue(): WorkQueue {
  const items = new Map<
    string,
    { kind: string; key: string; payload: Record<string, unknown> }
  >();
  return {
    async offer(item) {
      const key = `${item.kind}:${item.key}`;
      if (items.has(key)) return "already";
      items.set(key, {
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
        if (item.kind === input.kind) claimed.push({ ...item, attempts: 1 });
      }
      return claimed;
    },
    async renew() {
      return true;
    },
    async finish() {
      return true;
    },
    async release() {
      return true;
    },
    async purge() {
      return 0;
    },
  };
}

function stubTransport(): ResearchTransport {
  return {
    async callTool(input) {
      if (input.ref.endsWith("web_search")) {
        return {
          text: JSON.stringify({
            results: [
              {
                url: "https://a.example/1",
                title: "A",
                excerpts: ["alpha evidence"],
              },
            ],
          }),
          isError: false,
        };
      }
      return {
        text: JSON.stringify({ url: "https://a.example/1", text: "page body" }),
        isError: false,
      };
    },
    async listForAgent() {
      return {
        tools: [
          {
            toolName: "mcp__parallel__web_search",
            ref: "parallel/web_search",
            description: "Search",
            inputSchema: { type: "object" },
          },
        ],
      };
    },
    async listServers() {
      return [];
    },
  };
}

function researchApp(settings: EnterpriseSettingsStore, audit: AuditStore) {
  const app = new Hono<{ Variables: AppVariables }>();
  const requireUser = async () =>
    new Response(JSON.stringify({ error: "person only" }), { status: 401 });
  app.route(
    "/api/research",
    createResearchRoutes(
      {
        ledger: memoryLedger(),
        queue: memoryQueue(),
        canUseBot: async () => true,
        transport: stubTransport(),
        taskSource: {
          listResearchTasks: async () => [],
        } satisfies ResearchTaskSource,
      },
      requireUser as never,
      { settings, auditStore: audit },
    ),
  );
  return app;
}

describe("G38 service-account scopes beyond SCM", () => {
  test("a research-scoped token may call the research API and leaves an audit row", async () => {
    const audit = auditFake();
    const app = researchApp(settingsWith(ACCOUNT), audit);
    const response = await app.request(
      "/api/research",
      json(
        "POST",
        { objective: "Find pricing", botId: "bot-1", mode: "sample" },
        { authorization: "Bearer obot_agt_good" },
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result?: { text?: string } };
    expect(body.result?.text).toBeTruthy();
    expect(audit.events).toContain("service_account.authenticated");
  });

  test("a token without the research scope is refused", async () => {
    const audit = auditFake();
    const app = researchApp(
      settingsWith({ ...ACCOUNT, scopes: ["read"] }),
      audit,
    );
    const response = await app.request(
      "/api/research",
      json(
        "POST",
        { objective: "Find pricing", botId: "bot-1", mode: "sample" },
        { authorization: "Bearer obot_agt_good" },
      ),
    );
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: string }).error).toContain(
      '"research"',
    );
  });

  test("a wrong token and a person with no session are refused on the research API", async () => {
    const audit = auditFake();
    const app = researchApp(settingsWith(ACCOUNT), audit);
    const wrong = await app.request(
      "/api/research",
      json(
        "POST",
        { objective: "x", botId: "bot-1" },
        { authorization: "Bearer obot_agt_bad" },
      ),
    );
    expect(wrong.status).toBe(401);
    const person = await app.request("/api/research");
    expect(person.status).toBe(401);
  });

  test("allowServiceAccount checks the research scope the same way it checks read", async () => {
    expect(serviceAccountRefusal(ACCOUNT, "research")).toBeNull();
    expect(serviceAccountRefusal(ACCOUNT, "tools")).toBeNull();
    expect(
      serviceAccountRefusal({ ...ACCOUNT, scopes: ["read"] }, "research"),
    ).toContain('"research"');
    expect(
      serviceAccountTokenFrom(new Headers({ authorization: "Bearer x" })),
    ).toBe("x");
  });
});
