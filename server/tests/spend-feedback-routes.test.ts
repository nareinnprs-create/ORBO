import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { createSpendRoutes } from "../src/admin/spend-routes";
import type { AppVariables } from "../src/auth/guards";
import { createDatabase } from "../src/db/client";
import { users } from "../src/db/schema";
import {
  createTurnFeedbackRoutes,
  createTurnFeedbackStore,
} from "../src/turns/feedback-routes";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const SUITE = "spend-feedback-test";
const ALICE = `user_${SUITE}_alice`;
const BOB = `user_${SUITE}_bob`;

beforeAll(async () => {
  await database.delete(users).where(inArray(users.id, [ALICE, BOB]));
  await database.insert(users).values([
    { id: ALICE, email: `${ALICE}@example.test`, name: "Alice" },
    { id: BOB, email: `${BOB}@example.test`, name: "Bob" },
  ]);
});

afterAll(async () => {
  await database.delete(users).where(inArray(users.id, [ALICE, BOB]));
  await database.$client.close();
});

function appFor(actorId: string) {
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: actorId,
      email: `${actorId}@example.test`,
      role: "user",
    });
    await next();
  };
  const app = new Hono<{ Variables: AppVariables }>();
  app.route(
    "/api/turn-feedback",
    createTurnFeedbackRoutes(createTurnFeedbackStore(database), requireUser),
  );
  app.route(
    "/api/me/spend",
    createSpendRoutes(
      async ({ days, userId }) => ({
        days,
        totals: { calls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 },
        byBot: [],
        byModel: [],
        seenUserId: userId,
      }),
      requireUser,
    ),
  );
  return app;
}

describe("turn feedback routes", () => {
  test("records a vote, replaces it on a second press, and lists only the caller's", async () => {
    const alice = appFor(ALICE);
    const first = await alice.request("/api/turn-feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messageId: "msg-1",
        vote: "up",
        agentId: "bot-1",
        threadId: "thread-1",
      }),
    });
    expect(first.status).toBe(201);
    const created = (await first.json()) as {
      feedback: { vote: string; messageId: string };
    };
    expect(created.feedback).toMatchObject({ vote: "up", messageId: "msg-1" });

    const second = await alice.request("/api/turn-feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: "msg-1", vote: "down" }),
    });
    expect(second.status).toBe(201);

    const list = await alice.request("/api/turn-feedback");
    const body = (await list.json()) as {
      feedback: { messageId: string; vote: string }[];
    };
    expect(body.feedback).toHaveLength(1);
    expect(body.feedback[0]).toMatchObject({
      messageId: "msg-1",
      vote: "down",
    });

    // Somebody else sees none of it.
    const bob = await appFor(BOB).request("/api/turn-feedback");
    expect(((await bob.json()) as { feedback: unknown[] }).feedback).toEqual(
      [],
    );
  });

  test("refuses an invalid vote", async () => {
    const alice = appFor(ALICE);
    const response = await alice.request("/api/turn-feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: "msg-2", vote: "meh" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("own spend route", () => {
  test("is scoped to the caller and clamps days", async () => {
    const alice = appFor(ALICE);
    const response = await alice.request("/api/me/spend?days=7");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      days: number;
      seenUserId: string;
      totals: { costMicros: number };
    };
    expect(body.days).toBe(7);
    expect(body.seenUserId).toBe(ALICE);
    expect(body.totals.costMicros).toBe(0);

    const clamped = await alice.request("/api/me/spend?days=9999");
    expect(((await clamped.json()) as { days: number }).days).toBe(365);
  });
});
