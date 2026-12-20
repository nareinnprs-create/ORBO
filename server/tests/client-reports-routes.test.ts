import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  type ClientReportInput,
  type ClientReportRecord,
  type ClientReportStore,
  createClientReportRoutes,
  scrubReportText,
} from "../src/telemetry/client-reports";

/**
 * G46 - client crash/ANR ingest with acknowledgement replay.
 *
 * The route contract is pinned against an in-memory store with the same semantics as the Drizzle
 * store (owner-scoped, idempotent on the report id, ack replay reads `acceptedAt`): that proves the
 * route asks the right question without a live database. The Postgres-backed suite lives in the
 * repo's integration run and is not repeated here.
 */

const actor = {
  id: "user-1",
  email: "member@orbo.test",
  role: "user",
} as const;

type Stored = ClientReportRecord;

function fakeStore(): ClientReportStore & { rows: Stored[] } {
  const rows: Stored[] = [];
  return {
    rows,
    async record(ownerUserId, input: ClientReportInput) {
      const existing = rows.find(
        (row) => row.ownerUserId === ownerUserId && row.id === input.id,
      );
      if (existing) return existing;
      const stored: Stored = {
        ...input,
        message: scrubReportText(input.message, 2000),
        stack: input.stack ? scrubReportText(input.stack, 8000) : null,
        ownerUserId,
        acceptedAt: new Date(),
      };
      rows.push(stored);
      return stored;
    },
    async list(ownerUserId, limit = 50) {
      return rows
        .filter((row) => row.ownerUserId === ownerUserId)
        .slice(-limit)
        .reverse();
    },
    async acked(ownerUserId, sinceMs) {
      return rows
        .filter(
          (row) =>
            row.ownerUserId === ownerUserId &&
            row.acceptedAt.getTime() >= sinceMs,
        )
        .map((row) => row.id);
    },
  };
}

function appFor(store: ClientReportStore, userId: string = actor.id) {
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", { ...actor, id: userId });
    await next();
  };
  const app = new Hono<{ Variables: AppVariables }>();
  app.route(
    "/api/client-reports",
    createClientReportRoutes(store, requireUser),
  );
  return app;
}

function report(overrides: Partial<ClientReportInput> = {}): ClientReportInput {
  return {
    id: "report-0001",
    kind: "crash",
    message: "TypeError: cannot read properties of undefined",
    stack: "at render (app.js:1:2)",
    client: "web 0.1.6",
    platform: "win32",
    breadcrumbs: [{ at: 1, level: "info", message: "navigated to /" }],
    occurredAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("client report routes", () => {
  test("accepts a crash report and acknowledges it", async () => {
    const store = fakeStore();
    const app = appFor(store);
    const response = await app.request("/api/client-reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report()),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      accepted: boolean;
      id: string;
      acceptedAt: string;
    };
    expect(body.accepted).toBe(true);
    expect(body.id).toBe("report-0001");
    expect(Date.parse(body.acceptedAt)).toBeGreaterThan(0);
    expect(store.rows).toHaveLength(1);
  });

  test("accepts an ANR report and a replay of the same id is a no-op", async () => {
    const store = fakeStore();
    const app = appFor(store);
    const anr = report({
      id: "report-anr-1",
      kind: "anr",
      message: "main thread stalled",
    });
    const first = await app.request("/api/client-reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(anr),
    });
    expect(first.status).toBe(201);
    const replay = await app.request("/api/client-reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(anr),
    });
    expect(replay.status).toBe(201);
    expect(store.rows).toHaveLength(1);
  });

  test("refuses an invalid report and an unknown kind", async () => {
    const app = appFor(fakeStore());
    for (const bad of [
      { id: "x", kind: "crash", message: "m", occurredAt: 1 },
      { id: "report-0002", kind: "boom", message: "m", occurredAt: 1 },
      { id: "report-0003", kind: "crash", message: "", occurredAt: 1 },
      {
        id: "report-0004",
        kind: "crash",
        message: "m",
        occurredAt: 1,
        extra: true,
      },
    ]) {
      const response = await app.request("/api/client-reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bad),
      });
      expect(response.status).toBe(400);
    }
  });

  test("lists only the caller's own reports", async () => {
    const store = fakeStore();
    const alice = appFor(store, "alice");
    const bob = appFor(store, "bob");
    await alice.request("/api/client-reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report({ id: "report-alice" })),
    });
    const aliceList = (await (
      await alice.request("/api/client-reports")
    ).json()) as { reports: { id: string }[] };
    expect(aliceList.reports.map((r) => r.id)).toEqual(["report-alice"]);
    const bobList = (await (
      await bob.request("/api/client-reports")
    ).json()) as { reports: unknown[] };
    expect(bobList.reports).toEqual([]);
  });

  test("ack replay answers ids accepted at or after `since`, scoped to the caller", async () => {
    const store = fakeStore();
    const alice = appFor(store, "alice");
    const bob = appFor(store, "bob");
    const before = Date.now() - 1;
    await alice.request("/api/client-reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report({ id: "report-ack-1" })),
    });
    await bob.request("/api/client-reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report({ id: "report-ack-bob" })),
    });
    const acks = (await (
      await alice.request(`/api/client-reports/acks?since=${before}`)
    ).json()) as { ids: string[] };
    expect(acks.ids).toEqual(["report-ack-1"]);
    const future = (await (
      await alice.request(
        `/api/client-reports/acks?since=${Date.now() + 60_000}`,
      )
    ).json()) as { ids: string[] };
    expect(future.ids).toEqual([]);
    const bad = await alice.request("/api/client-reports/acks?since=-1");
    expect(bad.status).toBe(400);
  });

  test("a token in a stack trace is scrubbed before storage", async () => {
    const store = fakeStore();
    const app = appFor(store);
    await app.request("/api/client-reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        report({
          id: "report-secret",
          message: "request failed",
          stack:
            "Authorization: Bearer sk-proj-abcdefghijklmnopqrstuvwxyz012345",
        }),
      ),
    });
    expect(store.rows[0]?.stack).not.toContain(
      "sk-proj-abcdefghijklmnopqrstuvwxyz012345",
    );
    expect(store.rows[0]?.stack).toContain("[REDACTED]");
  });

  test("a bad limit is refused", async () => {
    const app = appFor(fakeStore());
    expect((await app.request("/api/client-reports?limit=0")).status).toBe(400);
    expect((await app.request("/api/client-reports?limit=abc")).status).toBe(
      400,
    );
    expect((await app.request("/api/client-reports?limit=10")).status).toBe(
      200,
    );
  });
});
