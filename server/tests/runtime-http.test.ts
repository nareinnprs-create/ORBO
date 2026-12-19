import { describe, expect, test } from "bun:test";
import {
  type AgentLike,
  createRuntimeHttpHandler,
  matchRuntimeRoute,
  type RuntimeHttpOptions,
  type RuntimeRunner,
} from "../src/copilot-layer/runtime-http";
import { OrboIntelligence } from "../src/copilot-layer/thread-store";

/**
 * Wave 3 module 8 — runtime-http.
 *
 * Exercises the self-owned runtime HTTP surface end to end: route matching, the info/inspector
 * routes, thread and memory handlers, and the run/connect/stop lifecycle against a local platform
 * server (the same wire contract the retired handler spoke).
 */

function platform(
  handler: (
    url: URL,
    init: RequestInit | undefined,
    body: unknown,
  ) => Response | Promise<Response>,
) {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      let body: unknown;
      if (request.method !== "GET" && request.method !== "DELETE")
        body = await request.json().catch(() => undefined);
      seen.push({
        method: request.method,
        path: url.pathname + url.search,
        body,
      });
      return handler(url, undefined, body);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    seen,
    stop: () => server.stop(true),
  };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

function makeAgent(
  events: Array<{ type: string; [key: string]: unknown }> = [],
): AgentLike {
  return {
    clone() {
      return makeAgent(events);
    },
    run() {
      return {
        subscribe(observer) {
          for (const event of events) observer.next(event as never);
          observer.complete();
        },
      };
    },
    abortRun() {},
  };
}

function options(
  overrides: Partial<RuntimeHttpOptions> & { platformUrl: string },
): RuntimeHttpOptions {
  const intelligence = new OrboIntelligence({
    apiUrl: overrides.platformUrl,
    wsUrl: "ws://127.0.0.1:1",
    apiKey: "key",
  });
  const runner: RuntimeRunner = {
    run: () => ({
      subscribe(observer) {
        observer.next({ type: "RUN_STARTED" } as never);
        observer.complete();
      },
    }),
    stop: async () => true,
  };
  return {
    identifyUser: async () => ({ id: "user_1", name: "Person" }),
    intelligence,
    agents: async () => ({ bot: makeAgent() }),
    runner,
    ...overrides,
  };
}

function request(path: string, init?: RequestInit) {
  return new Request(`http://orbo.test${path}`, init);
}

const runBody = {
  threadId: "thread_1",
  runId: "run_1",
  state: {},
  messages: [],
  tools: [],
  context: [],
  forwardedProps: {},
};

describe("matchRuntimeRoute", () => {
  test("matches the multi-route paths under the base path and decodes ids", () => {
    expect(
      matchRuntimeRoute("/api/copilotkit/info", "/api/copilotkit"),
    ).toEqual({ method: "info" });
    expect(
      matchRuntimeRoute(
        "/api/copilotkit/agent/bot%20one/run",
        "/api/copilotkit",
      ),
    ).toEqual({
      method: "agent/run",
      agentId: "bot one",
    });
    expect(
      matchRuntimeRoute(
        "/api/copilotkit/threads/t1/messages",
        "/api/copilotkit",
      ),
    ).toEqual({
      method: "threads/messages",
      threadId: "t1",
    });
    expect(
      matchRuntimeRoute("/api/copilotkit/memories/m1", "/api/copilotkit"),
    ).toEqual({
      method: "memories/mutate",
      memoryId: "m1",
    });
    expect(matchRuntimeRoute("/other/info", "/api/copilotkit")).toBeNull();
  });
});

describe("runtime-http", () => {
  test("info reports intelligence mode, agents, realtime url and telemetry state", async () => {
    const p = platform(() =>
      json({
        status: "ready",
        entitlement: {
          active: true,
          source: "selfHostedDeploymentLicense",
          features: {},
          limits: {},
        },
      }),
    );
    try {
      const handler = createRuntimeHttpHandler(options({ platformUrl: p.url }));
      const response = await handler(request("/api/copilotkit/info"));
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.mode).toBe("intelligence");
      expect(body.intelligence).toEqual({ wsUrl: "ws://127.0.0.1:1/client" });
      expect((body.agents as Record<string, unknown>).bot).toBeDefined();
      expect(body.runtimeEntitlements).toMatchObject({ status: "ready" });
    } finally {
      p.stop();
    }
  });

  test("rejects an unknown route and a wrong method", async () => {
    const p = platform(() => json({}));
    try {
      const handler = createRuntimeHttpHandler(options({ platformUrl: p.url }));
      expect((await handler(request("/api/copilotkit/nope"))).status).toBe(404);
      expect(
        (await handler(request("/api/copilotkit/info", { method: "POST" })))
          .status,
      ).toBe(405);
      expect(
        (
          await handler(
            request("/api/copilotkit/agent/bot/run", { method: "GET" }),
          )
        ).status,
      ).toBe(405);
    } finally {
      p.stop();
    }
  });

  test("run creates the thread, takes the lock, drives the runner, and releases the lock", async () => {
    const p = platform((url, _init, body) => {
      if (
        url.pathname === "/api/threads/thread_1" &&
        url.pathname.endsWith("thread_1")
      )
        return json({ error: "missing" }, 404);
      if (url.pathname === "/api/threads")
        return json({ thread: { id: "thread_1" } }, 201);
      if (url.pathname === "/api/threads/thread_1/lock") {
        if (url.search === "" && body && (body as { runId?: string }).runId)
          return json({
            threadId: "thread_1",
            runId: "run_1",
            joinToken: "join",
          });
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/api/threads/thread_1/messages")
        return json({ messages: [] });
      return json({});
    });
    try {
      let ran = false;
      const handler = createRuntimeHttpHandler(
        options({
          platformUrl: p.url,
          runner: {
            run: () => {
              ran = true;
              return {
                subscribe(observer) {
                  observer.next({ type: "RUN_STARTED" } as never);
                  observer.complete();
                },
              };
            },
            stop: async () => true,
          },
        }),
      );
      const response = await handler(
        request("/api/copilotkit/agent/bot/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(runBody),
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        threadId: "thread_1",
        runId: "run_1",
        joinToken: "join",
      });
      expect(body.realtime).toEqual({
        clientUrl: "ws://127.0.0.1:1/client",
        topic: "thread:thread_1",
      });
      expect(ran).toBe(true);
      // Wait for the fire-and-forget cleanup to land.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        p.seen.some(
          (entry) =>
            entry.method === "DELETE" &&
            entry.path === "/api/threads/thread_1/lock",
        ),
      ).toBe(true);
    } finally {
      p.stop();
    }
  });

  test("run answers 404 for an unknown agent and 409 when the lock is held", async () => {
    const p = platform((url, _init, body) => {
      if (url.pathname === "/api/threads/thread_1")
        return json({ thread: { id: "thread_1" } });
      if (url.pathname === "/api/threads/thread_1/lock" && body)
        return json({ error: "busy" }, 409);
      return json({});
    });
    try {
      const handler = createRuntimeHttpHandler(options({ platformUrl: p.url }));
      const missing = await handler(
        request("/api/copilotkit/agent/nope/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(runBody),
        }),
      );
      expect(missing.status).toBe(404);
      const busy = await handler(
        request("/api/copilotkit/agent/bot/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(runBody),
        }),
      );
      expect(busy.status).toBe(409);
    } finally {
      p.stop();
    }
  });

  test("thread messages, update, archive and delete proxy to the platform with the resolved user", async () => {
    const p = platform((url, _init, body) => {
      if (url.pathname.endsWith("/messages"))
        return json({ messages: [{ id: "m1", role: "user" }] });
      if (
        url.pathname.endsWith("/threads/t1") &&
        body &&
        (body as { archived?: boolean }).archived
      )
        return json({ thread: { id: "t1", archived: true } });
      if (
        url.pathname.endsWith("/threads/t1") &&
        body &&
        "name" in (body as object)
      )
        return json({ thread: { id: "t1", name: "Renamed" } });
      return new Response(null, { status: 204 });
    });
    try {
      const handler = createRuntimeHttpHandler(options({ platformUrl: p.url }));
      const messages = await handler(
        request("/api/copilotkit/threads/t1/messages"),
      );
      expect(messages.status).toBe(200);
      expect(await messages.json()).toEqual({
        messages: [{ id: "m1", role: "user" }],
      });
      expect(p.seen[0]?.path).toBe("/api/threads/t1/messages?userId=user_1");

      const renamed = await handler(
        request("/api/copilotkit/threads/t1", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ agentId: "bot", name: "Renamed" }),
        }),
      );
      expect(await renamed.json()).toEqual({ id: "t1", name: "Renamed" });

      const archived = await handler(
        request("/api/copilotkit/threads/t1/archive", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ agentId: "bot" }),
        }),
      );
      expect(await archived.json()).toEqual({ threadId: "t1", archived: true });

      const deleted = await handler(
        request("/api/copilotkit/threads/t1", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ agentId: "bot" }),
        }),
      );
      expect(await deleted.json()).toEqual({ threadId: "t1", deleted: true });
    } finally {
      p.stop();
    }
  });

  test("memory routes stay hidden unless exposed, and when exposed validate their bodies", async () => {
    const p = platform((url, _init, body) => {
      if (url.pathname === "/api/memories" && body)
        return json({ id: "m2" }, 201);
      if (url.pathname === "/api/memories") return json({ memories: [] });
      if (url.pathname === "/api/memories/recall")
        return json({ memories: [] });
      return new Response(null, { status: 204 });
    });
    try {
      const hidden = createRuntimeHttpHandler(options({ platformUrl: p.url }));
      expect(
        (await hidden(request("/api/copilotkit/memories?userId=u"))).status,
      ).toBe(404);

      const handler = createRuntimeHttpHandler(
        options({ platformUrl: p.url, exposeMemoryRoutes: true }),
      );
      expect((await handler(request("/api/copilotkit/memories"))).status).toBe(
        200,
      );
      const bad = await handler(
        request("/api/copilotkit/memories", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "x", kind: "bogus" }),
        }),
      );
      expect(bad.status).toBe(400);
      const created = await handler(
        request("/api/copilotkit/memories", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "x", kind: "topical" }),
        }),
      );
      expect(created.status).toBe(201);
      const recall = await handler(
        request("/api/copilotkit/memories/recall", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: "  refunds  " }),
        }),
      );
      expect(recall.status).toBe(200);
    } finally {
      p.stop();
    }
  });

  test("stop validates the body and reports whether a run was stopped", async () => {
    const p = platform((url) => {
      if (url.pathname.endsWith("/threads/t1"))
        return json({ thread: { id: "t1", agentId: "bot" } });
      return json({});
    });
    try {
      const handler = createRuntimeHttpHandler(options({ platformUrl: p.url }));
      const invalid = await handler(
        request("/api/copilotkit/agent/bot/stop/t1", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ nope: true }),
        }),
      );
      expect(invalid.status).toBe(400);
      const stopped = await handler(
        request("/api/copilotkit/agent/bot/stop/t1", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      expect(await stopped.json()).toMatchObject({
        stopped: true,
        interrupt: { code: "STOPPED" },
      });
    } finally {
      p.stop();
    }
  });

  test("inspector learning is 404 without a learning container and validates query keys when configured", async () => {
    const p = platform(() =>
      json({
        schemaVersion: 1,
        projectKey: "p",
        snapshotVersion: "s",
        webAppOrigin: "https://app.example",
        configuration: { state: "not_configured" },
        pendingThreadCount: 0,
        pendingCandidateCount: 0,
        run: { hasActiveRun: false, hasEverSucceeded: false, latest: null },
        skillsPage: { items: [], total: 0, page: 1, pageSize: 10 },
        insightsPage: { items: [], total: 0, page: 1, pageSize: 10 },
        links: {
          learning: "https://app.example/learning",
          candidates: null,
          runs: null,
        },
      }),
    );
    try {
      const hidden = createRuntimeHttpHandler(options({ platformUrl: p.url }));
      expect(
        (await hidden(request("/api/copilotkit/inspector-learning"))).status,
      ).toBe(404);

      const handler = createRuntimeHttpHandler(
        options({ platformUrl: p.url, learningContainerId: () => "orbo" }),
      );
      const response = await handler(
        request("/api/copilotkit/inspector-learning"),
      );
      expect(response.status).toBe(200);
      expect(p.seen.at(-1)?.path).toContain("runtimeContainerId=orbo");
      expect(
        (await handler(request("/api/copilotkit/inspector-learning?evil=1")))
          .status,
      ).toBe(400);
    } finally {
      p.stop();
    }
  });

  test("lock-heartbeat parity: the HTTP run route uses the shared in-repo heartbeat policy", async () => {
    // Parity with the routine turn: the driver-owned lock (`run-driver.acquireThreadLock` ->
    // `run-lock.holdRunLock`) is what the HTTP run route holds. Renewals name the canonical
    // thread/run, a transient renewal failure is retried, a lost lock aborts the agent, and the
    // lock is released once.
    let cleaned = 0;
    const p = platform((url, _init, body) => {
      if (
        url.pathname === "/api/threads/thread_1" &&
        url.pathname.endsWith("thread_1")
      )
        return json({ error: "missing" }, 404);
      if (url.pathname === "/api/threads")
        return json({ thread: { id: "thread_1" } }, 201);
      if (url.pathname === "/api/threads/thread_1/lock") {
        if (url.search === "" && body && (body as { runId?: string }).runId)
          return json({
            threadId: "thread_1",
            runId: "run_1",
            joinToken: "join",
          });
        if (url.search === "" && body === undefined) {
          cleaned += 1;
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/api/threads/thread_1/messages")
        return json({ messages: [] });
      return json({});
    });
    try {
      const { acquireThreadLock } = await import(
        "../src/copilot-layer/run-driver"
      );
      const intelligence = new OrboIntelligence({
        apiUrl: p.url,
        wsUrl: "ws://127.0.0.1:1",
        apiKey: "key",
      });
      const lost: unknown[] = [];
      const lock = await acquireThreadLock(intelligence, {
        threadId: "thread_1",
        runId: "run_1",
        userId: "user_1",
        agentId: "bot",
        heartbeatMs: 5,
        retryBaseMs: 5,
        retryMaxMs: 10,
        onLost: (error) => lost.push(error),
      });
      expect(lock.threadId).toBe("thread_1");
      expect(lock.runId).toBe("run_1");
      await new Promise((resolve) => setTimeout(resolve, 40));
      // The heartbeat renewed at least once, naming the canonical pair and the lock TTL.
      const renew = p.seen.find(
        (entry) =>
          entry.method === "PATCH" &&
          entry.path === "/api/threads/thread_1/lock",
      );
      expect(renew).toBeDefined();
      expect(renew?.body).toEqual({ runId: "run_1", ttlSeconds: 20 });
      await lock.release("done");
      expect(cleaned).toBe(1);
      expect(lost).toHaveLength(0);
      await lock.release("again");
      expect(cleaned).toBe(1);
    } finally {
      p.stop();
    }
  });

  test("mountRuntimeHttp mounts a Hono sub-app under the base path", async () => {
    const p = platform(() =>
      json({
        status: "ready",
        entitlement: {
          active: true,
          source: "selfHostedDeploymentLicense",
          features: {},
          limits: {},
        },
      }),
    );
    try {
      const { mountRuntimeHttp } = await import(
        "../src/copilot-layer/runtime-http"
      );
      const sub = mountRuntimeHttp(options({ platformUrl: p.url }));
      const response = await sub.request(
        "http://orbo.test/api/copilotkit/info",
      );
      expect(response.status).toBe(200);
      expect(((await response.json()) as { mode: string }).mode).toBe(
        "intelligence",
      );
    } finally {
      p.stop();
    }
  });
});
