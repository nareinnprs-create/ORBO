import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  createSurveyRoutes,
  SURVEY_CATALOGUE,
  SURVEY_CATEGORIES,
  type SurveyCategory,
  type SurveyResponseRecord,
  type SurveyStore,
  surveyAvailable,
} from "../src/feedback/survey-routes";

/**
 * G42 - feedback/survey categories with cooldowns.
 *
 * The route contract is pinned against an in-memory store with the same semantics as the Drizzle
 * store: owner-scoped, newest-first, and a cooldown read from the last response per category.
 */

const actor = {
  id: "user-1",
  email: "member@orbo.test",
  role: "user",
} as const;

function fakeStore(): SurveyStore & { rows: SurveyResponseRecord[] } {
  const rows: SurveyResponseRecord[] = [];
  return {
    rows,
    async record(input) {
      const row: SurveyResponseRecord = {
        id: `survey-${rows.length + 1}`,
        ownerUserId: input.ownerUserId,
        category: input.category,
        subjectId: input.subjectId,
        score: input.score,
        vote: input.vote,
        text: input.text,
        createdAt: new Date(),
      };
      rows.push(row);
      return row;
    },
    async list(ownerUserId, category) {
      return rows
        .filter(
          (row) =>
            row.ownerUserId === ownerUserId &&
            (category === undefined || row.category === category),
        )
        .slice()
        .reverse();
    },
    async lastAnsweredAt(ownerUserId, category) {
      const owned = rows.filter(
        (row) => row.ownerUserId === ownerUserId && row.category === category,
      );
      return owned.at(-1)?.createdAt ?? null;
    },
  };
}

function appFor(store: SurveyStore, userId: string = actor.id) {
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", { ...actor, id: userId });
    await next();
  };
  const app = new Hono<{ Variables: AppVariables }>();
  app.route("/api/surveys", createSurveyRoutes(store, requireUser));
  return app;
}

describe("survey routes", () => {
  test("the availability endpoint lists every category with its cooldown", async () => {
    const app = appFor(fakeStore());
    const response = await app.request("/api/surveys/availability");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      categories: {
        category: SurveyCategory;
        cooldownMs: number;
        available: boolean;
        lastAnsweredAt: string | null;
      }[];
    };
    expect(body.categories.map((c) => c.category)).toEqual([
      ...SURVEY_CATEGORIES,
    ]);
    for (const entry of body.categories) {
      expect(entry.cooldownMs).toBe(
        SURVEY_CATALOGUE[entry.category].cooldownMs,
      );
      expect(entry.available).toBe(true);
      expect(entry.lastAnsweredAt).toBeNull();
    }
  });

  test("recording a response and listing it back is owner-scoped", async () => {
    const store = fakeStore();
    const alice = appFor(store, "alice");
    const bob = appFor(store, "bob");
    const posted = await alice.request("/api/surveys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        category: "pulse",
        score: 4,
        text: "Working well.",
      }),
    });
    expect(posted.status).toBe(201);
    const created = (await posted.json()) as {
      response: { category: string; score: number };
    };
    expect(created.response).toMatchObject({ category: "pulse", score: 4 });

    const aliceList = (await (await alice.request("/api/surveys")).json()) as {
      responses: { category: string }[];
    };
    expect(aliceList.responses).toHaveLength(1);
    const bobList = (await (await bob.request("/api/surveys")).json()) as {
      responses: unknown[];
    };
    expect(bobList.responses).toEqual([]);
  });

  test("a cooldown category is unavailable after an answer and available again after the window", async () => {
    const store = fakeStore();
    const app = appFor(store, "alice");
    await app.request("/api/surveys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category: "pulse", score: 5 }),
    });
    const after = (await (
      await app.request("/api/surveys/availability")
    ).json()) as {
      categories: { category: string; available: boolean }[];
    };
    const pulse = after.categories.find((c) => c.category === "pulse");
    expect(pulse?.available).toBe(false);
    // post_turn has no cooldown, so it stays available.
    const postTurn = after.categories.find((c) => c.category === "post_turn");
    expect(postTurn?.available).toBe(true);
  });

  test("surveyAvailable honours the cooldown window", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const day = 24 * 60 * 60 * 1000;
    const category: SurveyCategory = "pulse";
    const cooldown = SURVEY_CATALOGUE[category].cooldownMs;
    expect(surveyAvailable(category, null, now)).toBe(true);
    expect(surveyAvailable(category, new Date(now.getTime() - 1000), now)).toBe(
      false,
    );
    expect(
      surveyAvailable(category, new Date(now.getTime() - cooldown - day), now),
    ).toBe(true);
  });

  test("refuses an unknown category and an empty response", async () => {
    const app = appFor(fakeStore());
    const unknown = await app.request("/api/surveys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category: "nope", score: 3 }),
    });
    expect(unknown.status).toBe(400);
    const empty = await app.request("/api/surveys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category: "pulse" }),
    });
    expect(empty.status).toBe(400);
    const badScore = await app.request("/api/surveys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category: "pulse", score: 9 }),
    });
    expect(badScore.status).toBe(400);
  });

  test("a category filter on the list is honoured and a bad one refused", async () => {
    const store = fakeStore();
    const app = appFor(store, "alice");
    for (const category of ["pulse", "feature"]) {
      await app.request("/api/surveys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ category, score: 3 }),
      });
    }
    const filtered = (await (
      await app.request("/api/surveys?category=feature")
    ).json()) as { responses: { category: string }[] };
    expect(filtered.responses.map((r) => r.category)).toEqual(["feature"]);
    expect((await app.request("/api/surveys?category=bogus")).status).toBe(400);
  });
});
