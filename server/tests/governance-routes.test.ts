import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createGovernanceStore } from "../src/admin/governance-store";
import { createEnterpriseAdminRoutes } from "../src/admin/routes";
import { createApp } from "../src/app";
import type { AppVariables } from "../src/auth/guards";
import { loadConfig } from "../src/config";
import type { Database } from "../src/db/client";
import { testEnvironment } from "./support/environment";

/**
 * Wave 4 governance routes against an in-memory database double: the shapes and guards, without
 * PostgreSQL. The real queries (roster upsert, DSR export/erasure, usage sums) are covered by the
 * integration suite; what matters here is that a plain user is refused, validation answers 400,
 * and a missing store answers 503 instead of an empty success.
 */
const ADMIN = {
  id: "admin-1",
  email: "admin@orbo.test",
  name: "Admin",
  image: null,
};
const MEMBER = {
  id: "member-1",
  email: "member@orbo.test",
  name: "Member",
  image: null,
};

type Row = Record<string, unknown>;

/** A Database-shaped double whose reads resolve to `rows` and whose writes return them. */
function fakeDatabase(rows: Row[] = []) {
  const chain = () => {
    const proxy: unknown = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "then") {
            return (resolve: (value: unknown) => void) => resolve(rows);
          }
          if (prop === "returning") {
            return async () => rows;
          }
          return () => proxy;
        },
      },
    );
    return proxy;
  };
  return {
    select: () => chain(),
    insert: () => chain(),
    update: () => chain(),
    delete: () => chain(),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        select: () => chain(),
        insert: () => chain(),
        delete: () => chain(),
      }),
    execute: async () => [],
    $client: { end: async () => undefined },
  } as unknown as Database;
}

function appWith(
  store: ReturnType<typeof createGovernanceStore> | undefined,
  role: "admin" | "user" = "admin",
) {
  const app = new Hono<{ Variables: AppVariables }>();
  const actor = role === "admin" ? ADMIN : MEMBER;
  const requireUser = async (
    context: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    context.set("actor", { ...actor, role });
    await next();
  };
  app.route(
    "/api/admin/enterprise",
    createEnterpriseAdminRoutes(requireUser, store),
  );
  return {
    request: (path: string, init?: RequestInit) =>
      app.request(`http://orbo.test${path}`, init),
  };
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("wave 4 governance routes", () => {
  test("refuse a plain member on every admin route", async () => {
    const store = createGovernanceStore(fakeDatabase());
    const { request } = appWith(store, "user");
    for (const [method, path] of [
      ["GET", "/api/admin/enterprise/roster"],
      ["GET", "/api/admin/enterprise/policy/acceptances"],
      ["GET", "/api/admin/enterprise/usage"],
      ["GET", "/api/admin/enterprise/usage/prices"],
    ] as const) {
      expect((await request(path, { method })).status).toBe(403);
    }
    expect(
      (
        await request(
          "/api/admin/enterprise/roster",
          json("POST", { entries: [] }),
        )
      ).status,
    ).toBe(403);
  });

  test("answer 503 rather than an empty list when the governance store is absent", async () => {
    const { request } = appWith(undefined);
    expect((await request("/api/admin/enterprise/roster")).status).toBe(503);
    expect((await request("/api/admin/enterprise/usage")).status).toBe(503);
    expect(
      (await request("/api/admin/enterprise/policy/acceptances")).status,
    ).toBe(503);
  });

  test("validate the roster body before touching the database", async () => {
    const store = createGovernanceStore(fakeDatabase());
    const { request } = appWith(store);
    expect(
      (await request("/api/admin/enterprise/roster", json("POST", {}))).status,
    ).toBe(400);
    expect(
      (
        await request(
          "/api/admin/enterprise/roster",
          json("POST", { entries: [{ email: "not-an-email" }] }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          "/api/admin/enterprise/roster",
          json("POST", { entries: [{ email: "alice@acme.test" }] }),
        )
      ).status,
    ).toBe(200);
  });

  test("validate policy, price and usage bodies", async () => {
    const store = createGovernanceStore(fakeDatabase());
    const { request } = appWith(store);
    expect(
      (
        await request(
          "/api/admin/enterprise/policy",
          json("PUT", { version: "", body: "" }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          "/api/admin/enterprise/usage/prices",
          json("PUT", {
            model: "gpt-test",
            inputMicrosPerMillion: -1,
            outputMicrosPerMillion: 0,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          "/api/admin/enterprise/usage",
          json("POST", {
            model: "gpt-test",
            inputTokens: -5,
            outputTokens: 1,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          "/api/admin/enterprise/usage/prices",
          json("PUT", {
            model: "gpt-test",
            inputMicrosPerMillion: 150,
            outputMicrosPerMillion: 600,
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await request(
          "/api/admin/enterprise/usage",
          json("POST", {
            model: "gpt-test",
            inputTokens: 10,
            outputTokens: 2,
          }),
        )
      ).status,
    ).toBe(200);
  });

  test("DSR routes need enterprise controls' database: 503 without them", async () => {
    const store = createGovernanceStore(fakeDatabase());
    const { request } = appWith(store);
    expect((await request("/api/admin/enterprise/people/u1/dsr")).status).toBe(
      503,
    );
    const erase = await request(
      "/api/admin/enterprise/people/u1/dsr/erase",
      json("POST", {}),
    );
    expect(erase.status).toBe(503);
    const payload = (await erase.json()) as { error?: string; hint?: string };
    expect(payload.error).toContain("erasure");
    expect(payload.hint).toContain("includeAccount: true");
    expect(payload.hint).toContain("delete everything");
  });
});

describe("policy acceptance routes", () => {
  /** The app with a governance store whose policy is published and no person accepted yet. */
  function memberApp(options: {
    policy?: { version: string; body: string; updatedAt: string | null };
    accepted?: { policyVersion: string; acceptedAt: string } | null;
    store?: boolean;
  }) {
    const store =
      options.store === false
        ? undefined
        : ({
            currentPolicy: async () =>
              options.policy ?? {
                version: "2026-01",
                body: "Policy text",
                updatedAt: null,
              },
            acceptanceFor: async () => options.accepted ?? null,
            acceptPolicy: async (_userId: string, version: string) => ({
              policyVersion: version,
              acceptedAt: "2026-12-19T00:00:00.000Z",
            }),
          } as never);
    const args: unknown[] = Array.from({ length: 37 });
    args[0] = loadConfig(testEnvironment());
    args[1] = {
      handler: () => new Response(null, { status: 204 }),
      api: { getSession: async () => ({ user: MEMBER }) },
    };
    args[2] = { rolesForUser: async () => ["user"] };
    args[36] = store;
    const app = createApp(...(args as never[]));
    return {
      request: (path: string, init?: RequestInit) =>
        app.request(`http://orbo.test${path}`, init),
    };
  }

  test("/api/me carries the published policy and the person's acceptance", async () => {
    const { request } = memberApp({});
    const response = await request("/api/me");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      user: { policy: { version: string; acceptedAt: string | null } };
    };
    expect(body.user.policy).toEqual({
      version: "2026-01",
      body: "Policy text",
      acceptedAt: null,
    });
  });

  test("an older acceptance of a previous version reads as not accepted", async () => {
    const { request } = memberApp({
      accepted: {
        policyVersion: "2025-12",
        acceptedAt: "2025-12-01T00:00:00.000Z",
      },
    });
    const body = (await (await request("/api/me")).json()) as {
      user: { policy: { acceptedAt: string | null } };
    };
    expect(body.user.policy.acceptedAt).toBeNull();
  });

  test("accepting the current version stamps the acceptance", async () => {
    const { request } = memberApp({});
    const response = await request(
      "/api/me/policy-acceptance",
      json("POST", { version: "2026-01" }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      accepted: {
        policyVersion: "2026-01",
        acceptedAt: "2026-12-19T00:00:00.000Z",
      },
    });
  });

  test("accepting a stale or missing version is refused with 409", async () => {
    const { request } = memberApp({});
    expect(
      (
        await request(
          "/api/me/policy-acceptance",
          json("POST", { version: "2025-12" }),
        )
      ).status,
    ).toBe(409);
    expect(
      (await request("/api/me/policy-acceptance", json("POST", {}))).status,
    ).toBe(409);
  });

  test("no published policy means nothing to accept: 409 on POST, null on /api/me", async () => {
    const { request } = memberApp({
      policy: { version: "", body: "", updatedAt: null },
    });
    const body = (await (await request("/api/me")).json()) as {
      user: { policy: unknown };
    };
    expect(body.user.policy).toBeNull();
    expect(
      (
        await request(
          "/api/me/policy-acceptance",
          json("POST", { version: "" }),
        )
      ).status,
    ).toBe(409);
  });

  test("without a governance store, accepting answers 503", async () => {
    const { request } = memberApp({ store: false });
    expect(
      (
        await request(
          "/api/me/policy-acceptance",
          json("POST", { version: "2026-01" }),
        )
      ).status,
    ).toBe(503);
  });
});
