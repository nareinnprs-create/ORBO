import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { createProactiveEngine } from "../src/proactive/engine";
import { createProactiveRoutes } from "../src/proactive/routes";
import { ProactiveRefusedError } from "../src/proactive/types";

const OWNER = "user-1";
const SETTING = {
  id: "setting-1",
  ownerUserId: OWNER,
  agentId: "bot-1",
  channelId: "channel-1",
  threadId: "thread-1",
  focus: "",
  enabled: true,
  intervalMinutes: 60,
  nextRunAt: new Date(),
  lastRunAt: null,
  lastStatus: "idle" as const,
  lastError: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function memoryStore() {
  return {
    async get(owner: string, id: string) {
      if (owner !== OWNER || id !== SETTING.id)
        throw new ProactiveRefusedError("not found");
      return SETTING;
    },
    async byId(id: string) {
      return id === SETTING.id ? SETTING : null;
    },
    async recordRun() {},
    async claimDue() {
      return [];
    },
    async undelivered() {
      return [];
    },
    async markDelivered() {},
  };
}

type Queued = { kind: string; key: string; payload: Record<string, unknown> };

function memoryQueue() {
  const items: Queued[] = [];
  const finished: string[] = [];
  const queue = {
    items,
    finished,
    async offer(item: Queued) {
      if (items.some((q) => q.kind === item.kind && q.key === item.key))
        return "already";
      items.push(item);
      return "queued";
    },
    async claim({ kind }: { kind: string }) {
      const index = items.findIndex((q) => q.kind === kind);
      if (index < 0) return [];
      const [item] = items.splice(index, 1);
      return [{ ...item, attempts: 1 }];
    },
    async renew() {
      return true;
    },
    async finish({ key }: { key: string }) {
      finished.push(key);
      return true;
    },
    async release() {
      return true;
    },
  };
  return queue;
}

function engineWith(
  queue: ReturnType<typeof memoryQueue>,
  signals: AbortSignal[],
) {
  return createProactiveEngine({
    store: memoryStore() as never,
    memory: { formMemory: async () => ({ id: "m" }) },
    queue: queue as never,
    owner: "worker",
    now: () => new Date("2026-11-14T12:00:00.000Z"),
    runTurn: async ({ signal }) => {
      signals.push(signal);
      // Hold the turn open until the stop aborts it.
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
      return { replyText: "" };
    },
    resolveScope: async (ownerUserId, channelId, agentId) => ({
      ownerUserId,
      channelId,
      agentId,
      threadId: "channel-thread",
    }),
    notify: async () => {},
    startTask: async () => {},
    catalogue: { listServers: async () => [] },
    mintThreadId: () => "thread",
  });
}

describe("stopping proactive background research", () => {
  test("stop aborts the run draining now and records a stop marker", async () => {
    const queue = memoryQueue();
    const signals: AbortSignal[] = [];
    const engine = engineWith(queue, signals);

    await queue.offer({
      kind: "proactive.run",
      key: `${SETTING.id}:run-1`,
      payload: { settingId: SETTING.id, runId: "run-1" },
    });
    const sweeping = engine.sweep();
    // Let the sweep claim the run and enter the turn before stopping.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    const stopped = await engine.stop(OWNER, SETTING.id);
    expect(stopped).toEqual({ stopped: true, settingId: SETTING.id });
    expect(signals[0]!.aborted).toBe(true);
    // The marker was offered under its own key, so a queued run can see the stop.
    expect(
      queue.items.some((q) => q.key === `proactive-stop:${SETTING.id}`),
    ).toBe(true);
    await sweeping.catch(() => undefined);
  });

  test("stop refuses when nothing is in flight for the setting", async () => {
    const engine = engineWith(memoryQueue(), []);
    await expect(engine.stop(OWNER, SETTING.id)).rejects.toBeInstanceOf(
      ProactiveRefusedError,
    );
  });

  test("POST /settings/:id/stop is mounted and answers the engine's verdict", async () => {
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      context,
      next,
    ) => {
      context.set("actor", {
        id: OWNER,
        email: "user@example.test",
        role: "user",
      });
      await next();
    };
    const engine = {
      stop: async (_owner: string, id: string) => ({
        stopped: true,
        settingId: id,
      }),
    };
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/proactive",
      createProactiveRoutes({} as never, engine as never, requireUser),
    );
    const response = await app.request(
      "/api/proactive/settings/setting-1/stop",
      {
        method: "POST",
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      stopped: true,
      settingId: "setting-1",
    });
  });
});
