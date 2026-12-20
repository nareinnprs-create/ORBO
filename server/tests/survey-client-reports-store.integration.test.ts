import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { users } from "../src/db/schema";
import { createSurveyStore } from "../src/feedback/survey-routes";
import { createClientReportStore } from "../src/telemetry/client-reports";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * G42/G46 - the Drizzle-backed survey and client-report stores against a real Postgres.
 *
 * These are the two stores whose behaviour the in-memory route tests cannot prove: the upsert
 * idempotency on a replayed report id, the owner scoping of the ack replay, and the cooldown read
 * from the last response's `created_at`.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const SUITE = "survey-client-reports-test";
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

describe("survey store", () => {
  test("records, lists and reports the last answer per category", async () => {
    const store = createSurveyStore(database);
    const first = await store.record({
      ownerUserId: ALICE,
      category: "pulse",
      subjectId: null,
      score: 4,
      vote: null,
      text: "good",
    });
    expect(first.category).toBe("pulse");
    expect(first.score).toBe(4);

    const list = await store.list(ALICE, "pulse");
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(first.id);

    const last = await store.lastAnsweredAt(ALICE, "pulse");
    expect(last?.getTime()).toBe(first.createdAt.getTime());

    // Bob sees none of Alice's answers.
    expect(await store.list(BOB)).toEqual([]);
    expect(await store.lastAnsweredAt(BOB, "pulse")).toBeNull();
  });
});

describe("client report store", () => {
  test("a replayed report id is stored once and the ack replay names it", async () => {
    const store = createClientReportStore(database);
    const input = {
      id: `report-${SUITE}-1`,
      kind: "crash" as const,
      message: "boom",
      stack: "at x (app.js:1:1)",
      client: "web test",
      platform: "win32",
      breadcrumbs: [{ at: 1, level: "info", message: "opened /" }],
      occurredAt: 1_700_000_000_000,
    };
    const first = await store.record(ALICE, input);
    const replay = await store.record(ALICE, input);
    expect(replay.id).toBe(first.id);
    expect(replay.acceptedAt.getTime()).toBe(first.acceptedAt.getTime());

    const list = await store.list(ALICE);
    expect(list.filter((r) => r.id === input.id)).toHaveLength(1);
    expect(list[0]?.breadcrumbs).toEqual(input.breadcrumbs);

    const since = first.acceptedAt.getTime() - 1;
    const acked = await store.acked(ALICE, since);
    expect(acked).toContain(input.id);
    // Bob's ack replay never names Alice's report.
    expect(await store.acked(BOB, 0)).toEqual([]);
  });
});
