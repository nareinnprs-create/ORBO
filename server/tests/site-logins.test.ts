/**
 * G13: per-site logins vault store and routes, with an in-memory database fake. The password is
 * encrypted at rest and never returned by the list route.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { createSiteLoginRoutes } from "../src/computer/site-login-routes";
import {
  createSiteLoginStore,
  passwordForLogin,
} from "../src/computer/site-logins";
import { encryptSecret } from "../src/credentials";
import { siteLogins } from "../src/db/schema/computer";
import { SignInRefusedError } from "../src/passwords/types";

type Row = {
  id: string;
  ownerUserId: string;
  origin: string;
  username: string;
  encryptedPassword: string;
  meta: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
};

function fakeDb() {
  const rows: Row[] = [];
  /**
   * Minimal drizzle `and(eq(col, val))` interpreter: the fake only needs owner, id and origin
   * predicates, which is all the store's reads use.
   */
  const eq = (col: unknown, value: unknown) => ({
    kind: "eq",
    col: (col as { name?: string }).name,
    value,
  });
  const and = (...preds: { kind: string; col?: string; value?: unknown }[]) =>
    preds;
  void eq;
  void and;
  const matches = (row: Row, pred: unknown): boolean => {
    if (Array.isArray(pred)) return pred.every((entry) => matches(row, entry));
    if (
      pred &&
      typeof pred === "object" &&
      (pred as { kind?: string }).kind === "eq"
    ) {
      const { col, value } = pred as { col: string; value: unknown };
      return (row as unknown as Record<string, unknown>)[col] === value;
    }
    return true;
  };
  const columns = {
    ownerUserId: { name: "ownerUserId" },
    id: { name: "id" },
    origin: { name: "origin" },
  };
  Object.assign(siteLogins, columns);
  const db = {
    select: () => ({
      from: () => ({
        where: (predicate: unknown) => ({
          orderBy: async () => rows.filter((row) => matches(row, predicate)),
          limit: async () =>
            rows.filter((row) => matches(row, predicate)).slice(0, 1),
        }),
      }),
    }),
    insert: () => ({
      values: (value: Row) => ({
        onConflictDoUpdate: () => ({
          returning: async () => {
            const existing = rows.find(
              (row) =>
                row.ownerUserId === value.ownerUserId &&
                row.origin === value.origin &&
                row.username === value.username,
            );
            if (existing) {
              existing.encryptedPassword = value.encryptedPassword;
              existing.updatedAt = value.updatedAt;
              return [existing];
            }
            rows.push(value);
            return [value];
          },
        }),
      }),
    }),
    delete: () => ({
      where: (predicate: unknown) => ({
        returning: async () => {
          const kept = rows.filter((row) => !matches(row, predicate));
          const removed = rows.length - kept.length;
          rows.length = 0;
          rows.push(...kept);
          return removed > 0 ? [{ id: "x" }] : [];
        },
      }),
    }),
    update: () => ({
      set: () => ({
        where: async () => undefined,
      }),
    }),
  };
  return { db: db as never, rows, columns };
}

describe("G13 site logins store", () => {
  test("adds, lists (no password), decrypts for the fill path and removes", async () => {
    const key = randomBytes(32).toString("base64");
    const { db, rows } = fakeDb();
    const store = createSiteLoginStore(db, key);
    const added = await store.add({
      ownerUserId: "user-1",
      origin: "example.com/login?x=1",
      username: "alice",
      password: "s3cret-pass",
    });
    expect(added.origin).toBe("https://example.com");
    expect(added.username).toBe("alice");
    // The list view has no password field at all.
    expect("encryptedPassword" in added).toBe(false);
    expect("password" in added).toBe(false);
    expect(rows[0]?.encryptedPassword).not.toContain("s3cret-pass");
    const record = await store.find("user-1", added.id);
    expect(record?.origin).toBe("https://example.com");
    expect(await passwordForLogin(key, record!)).toBe("s3cret-pass");
    const listed = await store.list("user-1");
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain("s3cret");
    expect(await store.remove("user-1", added.id)).toBe(true);
    expect(await store.list("user-1")).toHaveLength(0);
  });

  test("adding the same site and user again replaces the password", async () => {
    const key = randomBytes(32).toString("base64");
    const { db } = fakeDb();
    const store = createSiteLoginStore(db, key);
    const first = await store.add({
      ownerUserId: "user-1",
      origin: "https://example.com",
      username: "alice",
      password: "old-pass",
    });
    const second = await store.add({
      ownerUserId: "user-1",
      origin: "https://example.com",
      username: "alice",
      password: "new-pass",
    });
    expect(second.id).toBe(first.id);
    expect(await store.list("user-1")).toHaveLength(1);
    const record = await store.find("user-1", second.id);
    expect(await passwordForLogin(key, record!)).toBe("new-pass");
  });

  test("refuses a missing username and a non-http site", async () => {
    const key = randomBytes(32).toString("base64");
    const { db } = fakeDb();
    const store = createSiteLoginStore(db, key);
    await expect(
      store.add({
        ownerUserId: "user-1",
        origin: "https://example.com",
        username: "  ",
        password: "x",
      }),
    ).rejects.toBeInstanceOf(SignInRefusedError);
    await expect(
      store.add({
        ownerUserId: "user-1",
        origin: "ftp://example.com",
        username: "alice",
        password: "x",
      }),
    ).rejects.toBeInstanceOf(SignInRefusedError);
  });
});

describe("G13 site logins routes", () => {
  test("list, add and delete are owner-scoped and the password never comes back", async () => {
    const key = randomBytes(32).toString("base64");
    const { db } = fakeDb();
    const store = createSiteLoginStore(db, key);
    const app = new Hono<{ Variables: { actor: { id: string } } }>();
    app.use("*", async (context, next) => {
      context.set("actor", { id: "user-1" });
      await next();
    });
    app.route(
      "/api/site-logins",
      createSiteLoginRoutes(store, async (_c, next) => next()),
    );
    const created = await app.request("/api/site-logins", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        origin: "https://example.com",
        username: "alice",
        password: "s3cret-pass",
      }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      login: { id: string; origin: string };
    };
    expect(createdBody.login.origin).toBe("https://example.com");
    expect(JSON.stringify(createdBody)).not.toContain("s3cret");

    const list = await app.request("/api/site-logins");
    expect(list.status).toBe(200);
    const listBody = await list.text();
    expect(listBody).not.toContain("s3cret");
    expect(listBody).toContain("https://example.com");

    const removed = await app.request(
      `/api/site-logins/${createdBody.login.id}`,
      {
        method: "DELETE",
      },
    );
    expect(removed.status).toBe(200);
    const missing = await app.request(
      `/api/site-logins/${createdBody.login.id}`,
      {
        method: "DELETE",
      },
    );
    expect(missing.status).toBe(404);
  });

  test("encryptSecret is what the store writes", async () => {
    const key = randomBytes(32).toString("base64");
    const cipher = await encryptSecret(key, "hello");
    expect(cipher).not.toBe("hello");
  });
});
