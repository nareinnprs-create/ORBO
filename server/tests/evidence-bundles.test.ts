import { expect, test } from "bun:test";
import { Hono } from "hono";
import {
  createEvidenceBundleRoutes,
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
      return rows.filter(
        (row) =>
          row.ownerUserId === input.ownerUserId && row.botId === input.botId,
      );
    },
  };
}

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
