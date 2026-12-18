import { afterEach, describe, expect, test } from "bun:test";
import {
  LearnedSkillsError,
  OrboIntelligence,
  ThreadStoreRequestError,
} from "../src/copilot-layer/thread-store";

/**
 * Wave 3 module 3 — thread-store.
 *
 * The self-owned platform client is exercised against a local HTTP server speaking the
 * platform's wire contract (same paths, methods, bodies and headers the retired client used), so
 * the request shapes are pinned without the third-party package.
 */

type Seen = {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
};

function startPlatform(
  handler: (seen: Seen, url: URL) => Response | Promise<Response>,
) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const entry: Seen = {
        method: request.method,
        path: url.pathname + url.search,
        body: request.headers.get("content-type")?.includes("json")
          ? await request.json().catch(() => undefined)
          : undefined,
        headers: Object.fromEntries(request.headers.entries()),
      };
      seen.push(entry);
      return handler(entry, url);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    seen,
    stop: () => server.stop(true),
  };
}

const json = (
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const servers: Array<{ stop: () => void }> = [];
afterEach(() => {
  while (servers.length) servers.pop()?.stop();
});

describe("OrboIntelligence (thread-store)", () => {
  test("derives the realtime URLs and exposes the project key only through the internal getters", () => {
    const client = new OrboIntelligence({
      apiUrl: "https://api.example/",
      wsUrl: "wss://rt.example/",
      apiKey: "key",
    });
    expect(client.ɵgetApiUrl()).toBe("https://api.example");
    expect(client.ɵgetRunnerWsUrl()).toBe("wss://rt.example/runner");
    expect(client.ɵgetClientWsUrl()).toBe("wss://rt.example/client");
    expect(client.ɵgetChannelsWsUrl()).toBe("wss://rt.example/channels");
    expect(client.ɵgetRunnerAuthToken()).toBe("key");
    expect(client.ɵisEnterpriseLearningEnabled()).toBe(false);
    expect(() => new OrboIntelligence({ apiKey: "   " })).toThrow(/apiKey/);
  });

  test("getOrCreateThread returns the existing thread, creates on 404, and retries on a 409 race", async () => {
    let mode: "exists" | "missing" | "race" = "exists";
    const platform = startPlatform((seen) => {
      if (seen.method === "GET" && mode === "exists")
        return json({ thread: { id: "t1", name: "kept" } });
      if (seen.method === "GET" && mode === "race")
        return json({ thread: { id: "t1", name: "raced" } });
      if (seen.method === "GET") return json({ error: "not found" }, 404);
      if (mode === "race") return json({ error: "conflict" }, 409);
      return json({ thread: { id: "t1", name: null } }, 201);
    });
    servers.push(platform);
    const client = new OrboIntelligence({
      apiUrl: platform.url,
      apiKey: "key",
    });
    const created: string[] = [];
    client.onThreadCreated((thread) => created.push(thread.id));

    expect(
      await client.getOrCreateThread({
        threadId: "t1",
        userId: "u",
        agentId: "a",
      }),
    ).toEqual({
      thread: { id: "t1", name: "kept" },
      created: false,
    });
    mode = "missing";
    expect(
      await client.getOrCreateThread({
        threadId: "t1",
        userId: "u",
        agentId: "a",
      }),
    ).toEqual({
      thread: { id: "t1", name: null },
      created: true,
    });
    mode = "race";
    expect(
      await client.getOrCreateThread({
        threadId: "t1",
        userId: "u",
        agentId: "a",
      }),
    ).toEqual({
      thread: { id: "t1", name: "raced" },
      created: false,
    });
    expect(created).toEqual(["t1"]);

    const post = platform.seen.find(
      (entry) => entry.method === "POST" && entry.path === "/api/threads",
    );
    expect(post?.body).toMatchObject({
      threadId: "t1",
      userId: "u",
      agentId: "a",
    });
    expect(post?.headers.authorization).toBe("Bearer key");
  });

  test("lock acquire/renew/cleanup hit the platform lock routes with the exact payloads", async () => {
    const platform = startPlatform((seen) => {
      if (seen.method === "POST")
        return json({ threadId: "t1", runId: "r1", joinToken: "j" });
      if (seen.method === "PATCH")
        return json({ ttlSeconds: 120, status: "renewed" });
      return new Response(null, { status: 204 });
    });
    servers.push(platform);
    const client = new OrboIntelligence({
      apiUrl: platform.url,
      apiKey: "key",
    });

    const held = await client.ɵacquireThreadLock({
      threadId: "t1",
      runId: "r1",
      userId: "u",
      agentId: "a",
      learningContainerId: "c",
    });
    expect(held).toEqual({ threadId: "t1", runId: "r1", joinToken: "j" });
    await client.ɵrenewThreadLock({
      threadId: "t1",
      runId: "r1",
      ttlSeconds: 120,
    });
    await client.ɵcleanupThreadLock({ threadId: "t1", runId: "r1" });

    expect(
      platform.seen.map((entry) => `${entry.method} ${entry.path}`),
    ).toEqual([
      "POST /api/threads/t1/lock",
      "PATCH /api/threads/t1/lock",
      "DELETE /api/threads/t1/lock",
    ]);
    expect(platform.seen[0]?.body).toEqual({
      runId: "r1",
      userId: "u",
      agentId: "a",
      learningContainerId: "c",
    });
    expect(platform.seen[1]?.body).toEqual({ runId: "r1", ttlSeconds: 120 });
    expect(platform.seen[2]?.body).toEqual({ runId: "r1" });
  });

  test("a 404 surfaces as a PlatformRequestError-shaped typed error for isMissingThread", async () => {
    const platform = startPlatform(() => json({ error: "nope" }, 404));
    servers.push(platform);
    const client = new OrboIntelligence({
      apiUrl: platform.url,
      apiKey: "key",
    });
    const error = await client
      .getThreadMessages({ threadId: "t", userId: "u" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ThreadStoreRequestError);
    expect((error as ThreadStoreRequestError).name).toBe(
      "PlatformRequestError",
    );
    expect((error as ThreadStoreRequestError).status).toBe(404);
  });

  test("thread messages send the user scope and the channel delivery header", async () => {
    const platform = startPlatform(() =>
      json({ messages: [{ id: "m1", role: "user" }] }),
    );
    servers.push(platform);
    const client = new OrboIntelligence({
      apiUrl: platform.url,
      apiKey: "key",
    });
    await client.getThreadMessages({
      threadId: "t 1",
      userId: "u",
      channelDeliveryId: "d",
    });
    expect(platform.seen[0]?.path).toBe("/api/threads/t%201/messages?userId=u");
    expect(platform.seen[0]?.headers["x-cpki-channel-delivery-id"]).toBe("d");
    await client.ɵgetThreadMessageIds({ threadId: "t1", userId: "u" });
    expect(platform.seen[1]?.path).toBe(
      "/api/threads/t1/messages?userId=u&fields=id",
    );
  });

  test("memories carry the user id header and annotate rejects an empty body", async () => {
    const platform = startPlatform((seen) => {
      if (seen.path.startsWith("/connector/annotate/"))
        return new Response(null, { status: 200 });
      if (seen.path === "/api/memories" && seen.method === "GET")
        return json({ memories: [{ id: "m" }] });
      if (seen.path === "/api/memories/recall") return json({ memories: [] });
      if (seen.path === "/api/memories" && seen.method === "POST")
        return json({ id: "m2" });
      return new Response(null, { status: 204 });
    });
    servers.push(platform);
    const client = new OrboIntelligence({
      apiUrl: platform.url,
      apiKey: "key",
    });
    await client.listMemories({ userId: "u1" });
    await client.recallMemories({ userId: "u1", query: "q", limit: 2 });
    await client.createMemory({ userId: "u1", content: "c", kind: "fact" });
    expect(
      platform.seen.every((entry) => entry.headers["x-cpki-user-id"] === "u1"),
    ).toBe(true);
    await expect(
      client.annotate({ userId: "u1", threadId: "t1", type: "user_action" }),
    ).rejects.toMatchObject({ status: 502 });
  });

  test("lifecycle listeners fire for update and delete, and a throwing listener cannot fail the call", async () => {
    const platform = startPlatform((seen) => {
      if (seen.method === "DELETE") return new Response(null, { status: 204 });
      return json({ thread: { id: "t1", archived: true } });
    });
    servers.push(platform);
    const client = new OrboIntelligence({
      apiUrl: platform.url,
      apiKey: "key",
    });
    const updated: string[] = [];
    const deleted: string[] = [];
    client.onThreadUpdated(() => {
      throw new Error("observer bug");
    });
    client.onThreadUpdated((thread) => updated.push(thread.id));
    client.onThreadDeleted((payload) => deleted.push(payload.threadId));

    await client.archiveThread({ threadId: "t1", userId: "u", agentId: "a" });
    await client.deleteThread({ threadId: "t1", userId: "u", agentId: "a" });
    expect(updated).toEqual(["t1"]);
    expect(deleted).toEqual(["t1"]);
  });

  test("learned-skills snapshot validates metadata and surfaces the typed error codes", async () => {
    const etag = `"${"a".repeat(64)}"`;
    const platform = startPlatform((seen) => {
      if (seen.path.startsWith("/api/v1/learning/containers/bad/"))
        return json({}, 500);
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "X-CopilotKit-Skills-Revision": "rev-1",
          ETag: etag,
        },
      });
    });
    servers.push(platform);
    const client = new OrboIntelligence({
      apiUrl: platform.url,
      apiKey: "key",
    });
    const snapshot = await client.getLearnedSkillsSnapshot({
      containerId: "orbo",
    });
    expect(snapshot.status).toBe("snapshot");
    if (snapshot.status === "snapshot") {
      expect(snapshot.revision).toBe("rev-1");
      expect([...snapshot.bytes]).toEqual([1, 2, 3]);
    }
    await expect(
      client.getLearnedSkillsSnapshot({ containerId: "bad" }),
    ).rejects.toMatchObject({
      name: "LearnedSkillsError",
      code: "UNSUPPORTED_SERVER",
      retryable: false,
    });
    await expect(
      client.getLearnedSkillsSnapshot({ containerId: " " }),
    ).rejects.toBeInstanceOf(LearnedSkillsError);
  });

  test("learned-skills batch parses snapshots and per-container errors", async () => {
    const etag = `"${"b".repeat(64)}"`;
    const platform = startPlatform(() =>
      json({
        containers: [
          {
            containerId: "orbo",
            status: "snapshot",
            revision: "rev",
            etag,
            contentType: "application/zip",
            bytesBase64: Buffer.from([9, 8]).toString("base64"),
          },
          {
            containerId: "other",
            status: "error",
            error: { code: "CONTAINER_NOT_FOUND", retryable: false },
          },
        ],
      }),
    );
    servers.push(platform);
    const client = new OrboIntelligence({
      apiUrl: platform.url,
      apiKey: "key",
    });
    const results = await client.getLearnedSkillsSnapshots({
      containers: [{ containerId: "orbo" }, { containerId: "other" }],
    });
    expect(results[0]).toMatchObject({
      containerId: "orbo",
      status: "snapshot",
      revision: "rev",
    });
    expect(results[1]).toMatchObject({
      containerId: "other",
      status: "error",
      error: { code: "CONTAINER_NOT_FOUND" },
    });
  });
});
