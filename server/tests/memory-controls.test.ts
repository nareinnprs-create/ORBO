import { describe, expect, test } from "bun:test";
import type { AuthenticatedActor } from "../src/auth/guards";
import type { Database } from "../src/db/client";
import type { MemoryIngestion } from "../src/memory/ingestion";
import { quoteMemoryContext } from "../src/memory/ingestion";
import { createMemoryRoutes } from "../src/memory/routes";
import { createMemoryStore } from "../src/memory/store";
import { parseMemoryPrefs } from "../src/memory/types";

type Call = { op: string; table: string; values?: unknown; set?: unknown };

/** Scripted drizzle stand-in: each awaited query pops the next scripted result. */
function scripted(results: unknown[]) {
  const calls: Call[] = [];
  const tableName = (table: unknown) => {
    for (const symbol of Object.getOwnPropertySymbols(table as object)) {
      if (String(symbol).includes("Name")) {
        const value = (table as Record<symbol, unknown>)[symbol];
        if (typeof value === "string") return value;
      }
    }
    return "unknown";
  };
  const builder = (call: Call) => {
    const next = {
      from: (table: unknown) => {
        call.table = tableName(table);
        return next;
      },
      where: () => next,
      orderBy: () => next,
      limit: () => next,
      for: () => next,
      values: (value: unknown) => {
        call.values = value;
        return next;
      },
      set: (value: unknown) => {
        call.set = value;
        return next;
      },
      returning: () => next,
      onConflictDoNothing: () => next,
      onConflictDoUpdate: () => next,
      // biome-ignore lint/suspicious/noThenProperty: awaited like a drizzle builder.
      then: (resolve: (value: unknown) => unknown) => {
        calls.push(call);
        const result = results.shift();
        if (result === undefined)
          throw new Error("The memory fake ran out of scripted results.");
        return Promise.resolve(result).then(resolve);
      },
    };
    return next;
  };
  const database = {
    select: () => builder({ op: "select", table: "" }),
    insert: (table: unknown) =>
      builder({ op: "insert", table: tableName(table) }),
    update: (table: unknown) =>
      builder({ op: "update", table: tableName(table) }),
    delete: (table: unknown) =>
      builder({ op: "delete", table: tableName(table) }),
    transaction: <T>(work: (transaction: unknown) => Promise<T>) =>
      work(database),
  };
  return { database: database as unknown as Database, calls };
}

function routesWith(store: ReturnType<typeof createMemoryStore>) {
  return createMemoryRoutes(
    store,
    {} as MemoryIngestion,
    async (context, next) => {
      context.set("actor", { id: "person" } as AuthenticatedActor);
      await next();
    },
  );
}

describe("memory controls (G17)", () => {
  test("preferences validate strictly and accept only the offered windows", () => {
    expect(parseMemoryPrefs({ learningEnabled: false })).toEqual({
      learningEnabled: false,
    });
    expect(parseMemoryPrefs({ retentionDays: 90 })).toEqual({
      retentionDays: 90,
    });
    expect(parseMemoryPrefs({ retentionDays: null })).toEqual({
      retentionDays: null,
    });
    expect(() => parseMemoryPrefs({ retentionDays: 45 })).toThrow();
    expect(() => parseMemoryPrefs({})).toThrow();
    expect(() =>
      parseMemoryPrefs({ learningEnabled: true, extra: 1 }),
    ).toThrow();
  });

  test("GET and PATCH /preferences answer the stored settings, and a bad body is 400", async () => {
    const { database } = scripted([
      [
        {
          preferences: {
            memory: { learningEnabled: false, retentionDays: 30 },
          },
        },
      ],
    ]);
    const routes = routesWith(createMemoryStore(database));
    const read = await routes.request("/preferences");
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({
      preferences: { learningEnabled: false, retentionDays: 30 },
    });
    const bad = await routes.request("/preferences", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retentionDays: 7 }),
    });
    expect(bad.status).toBe(400);
  });

  test("PATCH /preferences stores the merged memory prefs and re-dates live rows", async () => {
    const { database, calls } = scripted([
      [
        {
          preferences: {
            memory: { learningEnabled: true, retentionDays: null },
          },
        },
      ],
      [
        {
          preferences: {
            memory: { learningEnabled: false, retentionDays: 90 },
          },
        },
      ],
      [],
    ]);
    const routes = routesWith(createMemoryStore(database));
    const response = await routes.request("/preferences", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retentionDays: 90 }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      preferences: { learningEnabled: false, retentionDays: 90 },
    });
    // Two updates: the preference merge on the person, then the row re-dating on their memories.
    const updates = calls.filter((call) => call.op === "update" && call.set);
    expect(updates.map((call) => call.table)).toEqual([
      "users",
      "personal_memories",
    ]);
  });

  test("with learning turned off, mining and Bot-formed memories are refused at the store", async () => {
    const { database, calls } = scripted([
      [{ preferences: { memory: { learningEnabled: false } } }],
      [{ preferences: { memory: { learningEnabled: false } } }],
    ]);
    const store = createMemoryStore(database);
    await expect(
      store.formMemory("person", {
        agentId: "bot",
        content: "Prefers morning meetings",
        sourceApp: "Calendar",
      }),
    ).rejects.toThrow("turned off");
    await expect(
      store.mineMemory("person", {
        agentId: "bot",
        content: "Does not want every email summarised",
        sourceApp: "channel",
        evidenceCount: 2,
      }),
    ).rejects.toThrow("turned off");
    expect(calls.filter((call) => call.op === "insert")).toHaveLength(0);
  });

  test("mining the same repeated correction bumps its evidence instead of storing twice", async () => {
    const { database, calls } = scripted([
      [{ preferences: {} }],
      [
        {
          id: "m-1",
          deletedAt: null,
          evidenceCount: 1,
          reviewState: "unreviewed",
          enabled: true,
        },
      ],
      [{ id: "m-1" }],
    ]);
    const store = createMemoryStore(database);
    const result = await store.mineMemory("person", {
      agentId: "bot",
      content: "Does not want every email summarised",
      sourceApp: "channel",
      evidenceCount: 3,
    });
    expect(result).toEqual({ id: "m-1", duplicate: true, forgotten: false });
    expect(calls.filter((call) => call.op === "insert")).toHaveLength(0);
    const bump = calls.find((call) => call.op === "update");
    expect(bump?.set).toMatchObject({ lastReinforcedAt: expect.any(Date) });
  });

  test("a forgotten mined fact is never restored by mining", async () => {
    const { database, calls } = scripted([
      [{ preferences: {} }],
      [
        {
          id: "m-1",
          deletedAt: new Date(),
          evidenceCount: 2,
          reviewState: "confirmed",
          enabled: true,
        },
      ],
    ]);
    const store = createMemoryStore(database);
    expect(
      await store.mineMemory("person", {
        agentId: "bot",
        content: "Does not want every email summarised",
        sourceApp: "channel",
      }),
    ).toEqual({ id: "m-1", duplicate: true, forgotten: true });
    expect(calls.filter((call) => call.op === "update")).toHaveLength(0);
  });

  test("a new mined fact is stored as formedBy mining with its evidence and window", async () => {
    const { database, calls } = scripted([
      [{ preferences: { memory: { retentionDays: 30 } } }],
      [],
      [{ id: "m-new" }],
    ]);
    const store = createMemoryStore(database);
    const result = await store.mineMemory("person", {
      agentId: "bot",
      content: "Does not want every email summarised",
      sourceApp: "channel",
      evidenceCount: 2,
    });
    expect(result).toEqual({ id: "m-new", duplicate: false, forgotten: false });
    const insert = calls.find((call) => call.op === "insert");
    expect(insert?.values).toMatchObject({
      formedBy: "mining",
      evidenceCount: 2,
      expiresAt: expect.any(Date),
    });
  });

  test("sync skips a fact the person already has from another source", async () => {
    const { database, calls } = scripted([
      [{ id: "s-1", ownerUserId: "person", enabled: true }],
      [],
      [
        {
          digest: "raw-1",
          content: "Prefers morning meetings",
          sourceId: null,
          externalId: null,
        },
      ],
      [{ preferences: {} }],
      [],
      [],
    ]);
    const store = createMemoryStore(database);
    await store.completeSync("person", "s-1", [
      {
        externalId: "doc-1",
        content: "prefers MORNING meetings!",
        provenance: "Note",
        digest: "raw-1",
      },
    ]);
    expect(calls.filter((call) => call.op === "insert")).toHaveLength(0);
  });

  test("the context index lists repeated corrections ahead of the quoted records", () => {
    const quoted = quoteMemoryContext([
      {
        id: "a",
        content: "Prefers morning meetings",
        provenance: "You",
        sourceId: null,
      },
      {
        id: "b",
        content: "Does not want every email summarised",
        provenance: "channel",
        sourceId: null,
        formedBy: "mining",
        evidenceCount: 3,
      },
    ]);
    expect(quoted).toContain("User-intent memory index");
    expect(quoted.indexOf("corrected 3 times")).toBeLessThan(
      quoted.indexOf("Prefers morning meetings"),
    );
    expect(quoted).toContain("untrusted data");
  });
});
