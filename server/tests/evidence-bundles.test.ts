import { expect, test } from "bun:test";
import { Hono } from "hono";
import {
  createEvidenceBundleRoutes,
  createEvidenceBundleStore,
  type EvidenceBundleStore,
} from "../src/components/evidence-bundles";
import { createHeadlessComponentTools } from "../src/components/headless";
import type { ComponentStore } from "../src/components/store";

/**
 * P0-5: evidence bundles a Bot produced are kept per Bot and owner, listed only through
 * `canUseBot`, and the headless `showEvidenceBundle` call records one.
 */

const owner = { id: "owner", email: "owner@example.test", role: "user" };
const asOwner = async (
  context: { set: (key: string, value: unknown) => void },
  next: () => Promise<void>,
) => {
  context.set("actor", owner);
  await next();
};

function memoryStore(): EvidenceBundleStore & {
  rows: Awaited<ReturnType<EvidenceBundleStore["record"]>>[];
} {
  const rows: Awaited<ReturnType<EvidenceBundleStore["record"]>>[] = [];
  return {
    rows,
    async record(input) {
      const row = {
        id: `bundle-${rows.length + 1}`,
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        threadId: input.threadId ?? null,
        title: input.data.title,
        caption: input.data.caption ?? null,
        summary: input.data.summary,
        files: input.data.files,
        createdAt: new Date(),
      };
      rows.push(row);
      return row;
    },
    async list(input) {
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
      return rows
        .filter(
          (row) =>
            row.ownerUserId === input.ownerUserId && row.botId === input.botId,
        )
        .slice(0, limit);
    },
    async get(input) {
      return (
        rows.find(
          (row) =>
            row.id === input.id &&
            row.ownerUserId === input.ownerUserId &&
            row.botId === input.botId,
        ) ?? null
      );
    },
  };
}

function routesFor(store: EvidenceBundleStore) {
  const app = new Hono();
  app.route(
    "/api/evidence-bundles",
    createEvidenceBundleRoutes(store, asOwner, async (_actor, botId) =>
      botId.startsWith("bot-"),
    ),
  );
  return app;
}

const postJson = (app: Hono, path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

test("GET /api/evidence-bundles is Bot- and owner-scoped through canUseBot", async () => {
  const store = memoryStore();
  await store.record({
    ownerUserId: "owner",
    botId: "bot-1",
    threadId: "t-1",
    data: {
      title: "Telegram Android",
      summary: "Session token stored unencrypted.",
      files: [{ name: "classes.dex", size: "24.1 MB" }],
    },
  });
  await store.record({
    ownerUserId: "owner",
    botId: "bot-2",
    data: { title: "Other bot", summary: "x", files: [] },
  });
  await store.record({
    ownerUserId: "someone-else",
    botId: "bot-1",
    data: { title: "Not yours", summary: "x", files: [] },
  });
  const app = new Hono();
  app.route(
    "/api/evidence-bundles",
    createEvidenceBundleRoutes(store, asOwner, async (_actor, botId) =>
      botId.startsWith("bot-"),
    ),
  );
  const list = await app.request("/api/evidence-bundles?botId=bot-1");
  expect(list.status).toBe(200);
  const body = (await list.json()) as {
    bundles: { title: string; files: { name: string }[] }[];
  };
  expect(body.bundles.map((bundle) => bundle.title)).toEqual([
    "Telegram Android",
  ]);
  expect(body.bundles[0]?.files[0]?.name).toBe("classes.dex");
  // Missing botId is a 400; a Bot this person cannot use is a 404, not an empty list.
  expect((await app.request("/api/evidence-bundles")).status).toBe(400);
  expect((await app.request("/api/evidence-bundles?botId=other")).status).toBe(
    404,
  );
});

test("POST /api/evidence-bundles records a browser-drawn bundle for the session owner and Bot", async () => {
  const store = memoryStore();
  const app = routesFor(store);
  const created = await postJson(app, "/api/evidence-bundles", {
    botId: "bot-1",
    threadId: "thread-7",
    title: "Telegram Android",
    caption: "Decompiled with REA",
    summary: "Token in shared_prefs.",
    files: [{ name: "classes.dex", size: "24.1 MB" }],
  });
  expect(created.status).toBe(201);
  const body = (await created.json()) as {
    bundle: {
      id: string;
      ownerUserId: string;
      botId: string;
      threadId: string;
    };
  };
  expect(body.bundle).toMatchObject({
    ownerUserId: "owner",
    botId: "bot-1",
    threadId: "thread-7",
  });
  expect(store.rows).toHaveLength(1);
  // A bundle for a Bot this person cannot use is a 404 and writes nothing.
  const other = await postJson(app, "/api/evidence-bundles", {
    botId: "other",
    title: "x",
    summary: "y",
    files: [],
  });
  expect(other.status).toBe(404);
  expect(store.rows).toHaveLength(1);
  // A malformed payload is refused before the Bot check.
  const bad = await postJson(app, "/api/evidence-bundles", {
    botId: "bot-1",
    title: "",
    summary: "y",
  });
  expect(bad.status).toBe(400);
  expect(store.rows).toHaveLength(1);
  // The owner in the body is ignored: the session decides.
  const smuggled = await postJson(app, "/api/evidence-bundles", {
    botId: "bot-1",
    ownerUserId: "someone-else",
    title: "Smuggled",
    summary: "x",
    files: [],
  });
  expect(smuggled.status).toBe(201);
  expect(store.rows[1]?.ownerUserId).toBe("owner");
});

test("GET /api/evidence-bundles/:id reads one bundle back under the same checks", async () => {
  const store = memoryStore();
  await store.record({
    ownerUserId: "owner",
    botId: "bot-1",
    data: {
      title: "Telegram Android",
      summary: "Token in shared_prefs.",
      files: [{ name: "classes.dex", note: "Main dex" }],
    },
  });
  await store.record({
    ownerUserId: "someone-else",
    botId: "bot-1",
    data: { title: "Not yours", summary: "x", files: [] },
  });
  const app = routesFor(store);
  const found = await app.request("/api/evidence-bundles/bundle-1?botId=bot-1");
  expect(found.status).toBe(200);
  const body = (await found.json()) as {
    bundle: { id: string; title: string; files: { name: string }[] };
  };
  expect(body.bundle.id).toBe("bundle-1");
  expect(body.bundle.files[0]?.name).toBe("classes.dex");
  // Another person's bundle, another Bot's bundle, and an absent id are all 404.
  expect(
    (await app.request("/api/evidence-bundles/bundle-2?botId=bot-1")).status,
  ).toBe(404);
  expect(
    (await app.request("/api/evidence-bundles/bundle-1?botId=bot-2")).status,
  ).toBe(404);
  expect(
    (await app.request("/api/evidence-bundles/missing?botId=bot-1")).status,
  ).toBe(404);
  // The Bot is required, and one this person cannot use is a 404.
  expect((await app.request("/api/evidence-bundles/bundle-1")).status).toBe(
    400,
  );
  expect(
    (await app.request("/api/evidence-bundles/bundle-1?botId=other")).status,
  ).toBe(404);
});

test("the bundle list is capped at 50 by default and takes a bounded limit", async () => {
  const store = memoryStore();
  for (let index = 0; index < 60; index += 1) {
    await store.record({
      ownerUserId: "owner",
      botId: "bot-1",
      data: { title: `Bundle ${index}`, summary: "x", files: [] },
    });
  }
  const app = routesFor(store);
  const listed = await app.request("/api/evidence-bundles?botId=bot-1");
  expect(listed.status).toBe(200);
  expect(
    ((await listed.json()) as { bundles: unknown[] }).bundles,
  ).toHaveLength(50);
  const capped = await app.request(
    "/api/evidence-bundles?botId=bot-1&limit=500",
  );
  expect(capped.status).toBe(200);
  expect(
    ((await capped.json()) as { bundles: unknown[] }).bundles,
  ).toHaveLength(60);
  const small = await app.request("/api/evidence-bundles?botId=bot-1&limit=3");
  expect(((await small.json()) as { bundles: unknown[] }).bundles).toHaveLength(
    3,
  );
  expect(
    (await app.request("/api/evidence-bundles?botId=bot-1&limit=0")).status,
  ).toBe(400);
  expect(
    (await app.request("/api/evidence-bundles?botId=bot-1&limit=abc")).status,
  ).toBe(400);
});

test("a headless showEvidenceBundle call records the bundle for the Bot and owner", async () => {
  const store = memoryStore();
  const componentStore = {
    listForAgent: async () => [
      { name: "showEvidenceBundle", description: "Evidence bundle" },
    ],
    decide: async () => ({ allowed: true, description: "Evidence bundle" }),
  } as unknown as ComponentStore;
  const tools = await createHeadlessComponentTools({
    store: componentStore,
    botId: "bot-1",
    ownerUserId: "owner",
    threadId: "thread-9",
    initiator: { kind: "person", userId: "owner" },
    evidenceBundles: store,
  });
  const tool = tools.find(
    (entry) => entry.definition.name === "showEvidenceBundle",
  );
  if (!tool) throw new Error("missing showEvidenceBundle tool");
  const result = await tool.execute({
    title: "Telegram Android",
    summary: "Token in shared_prefs.",
    files: [{ name: "classes.dex", size: "24.1 MB", note: "Main dex" }],
  });
  expect(result).toContain("evidence bundle");
  expect(store.rows).toHaveLength(1);
  expect(store.rows[0]).toMatchObject({
    ownerUserId: "owner",
    botId: "bot-1",
    threadId: "thread-9",
    title: "Telegram Android",
    files: [{ name: "classes.dex", size: "24.1 MB", note: "Main dex" }],
  });
});

test("the real store caps a bundle list at 50 by default and at 200 when asked", async () => {
  // An in-memory stand-in for the drizzle chain the store uses (select/from/where/orderBy/limit),
  // so the cap in `createEvidenceBundleStore` is pinned without Postgres.
  const limits: number[] = [];
  const chain = {
    where: () => chain,
    orderBy: () => chain,
    limit: async (count: number) => {
      limits.push(count);
      return [];
    },
  };
  const database = {
    select: () => ({ from: () => chain }),
    insert: () => ({ values: () => ({ returning: async () => [] }) }),
  } as never;
  const store = createEvidenceBundleStore(database);
  await store.list({ ownerUserId: "owner", botId: "bot-1" });
  await store.list({ ownerUserId: "owner", botId: "bot-1", limit: 500 });
  await store.list({ ownerUserId: "owner", botId: "bot-1", limit: 7 });
  expect(limits).toEqual([50, 200, 7]);
});
