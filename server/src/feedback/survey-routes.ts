/**
 * G42 - feedback and surveys: categories with cooldowns.
 *
 * A survey is a short prompt the app may show (the post-turn micro-survey, a periodic pulse, a
 * feature probe). Each survey has a category and a cooldown; the server answers "may this person
 * be asked this now?" from the last response they gave and the cooldown window, so the client
 * never has to keep that policy in sync with the server.
 *
 * Two tables back it: `survey_responses` (one row per answer) and nothing else - the categories
 * are a fixed catalogue in code so adding a prompt is a deploy, not a migration. The store is
 * owner-scoped on every read and write.
 *
 * Categories:
 * - `post_turn`  - the thumbs under a finished answer (also persisted by /api/turn-feedback).
 * - `pulse`      - a periodic "how is ORBO working for you?" score (1-5).
 * - `feature`    - a one-off probe attached to a feature ("did this page help?").
 * - `onboarding` - the first-run wizard's closing question.
 *
 * Cooldowns (ms) are per category and come from the catalogue; a caller may override the window
 * for a single query (`cooldownMs`), which is what the tests do.
 */
import { and, desc, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { surveyResponses } from "../db/schema/feedback";

export const SURVEY_CATEGORIES = [
  "post_turn",
  "pulse",
  "feature",
  "onboarding",
] as const;
export type SurveyCategory = (typeof SURVEY_CATEGORIES)[number];

export type SurveyCategorySpec = {
  /** How long after a response the same category stays quiet for this person. */
  cooldownMs: number;
  /** A short label for the prompt, for the client's copy. */
  label: string;
  /** What kind of answer the category takes. */
  scale: "thumbs" | "score" | "text";
};

export const SURVEY_CATALOGUE: Record<SurveyCategory, SurveyCategorySpec> = {
  post_turn: { cooldownMs: 0, label: "Answer feedback", scale: "thumbs" },
  pulse: {
    cooldownMs: 14 * 24 * 60 * 60 * 1000,
    label: "Periodic pulse",
    scale: "score",
  },
  feature: {
    cooldownMs: 7 * 24 * 60 * 60 * 1000,
    label: "Feature probe",
    scale: "text",
  },
  onboarding: { cooldownMs: 0, label: "Onboarding check-in", scale: "score" },
};

export type SurveyResponseRecord = {
  id: string;
  ownerUserId: string;
  category: SurveyCategory;
  /** For `post_turn` this is the message id the thumbs were under; otherwise null. */
  subjectId: string | null;
  /** 1-5 score, the thumb vote, or null for a free-text answer. */
  score: number | null;
  vote: "up" | "down" | null;
  text: string | null;
  createdAt: Date;
};

export type SurveyStore = {
  record(input: {
    ownerUserId: string;
    category: SurveyCategory;
    subjectId: string | null;
    score: number | null;
    vote: "up" | "down" | null;
    text: string | null;
  }): Promise<SurveyResponseRecord>;
  list(
    ownerUserId: string,
    category?: SurveyCategory,
  ): Promise<SurveyResponseRecord[]>;
  /** When this person last answered in a category, or null if never. */
  lastAnsweredAt(
    ownerUserId: string,
    category: SurveyCategory,
  ): Promise<Date | null>;
};

/** Whether a category may be asked again now: never answered, or the cooldown has elapsed. */
export function surveyAvailable(
  category: SurveyCategory,
  lastAnsweredAt: Date | null,
  now: Date = new Date(),
  cooldownMs: number = SURVEY_CATALOGUE[category].cooldownMs,
): boolean {
  if (cooldownMs <= 0) return true;
  if (!lastAnsweredAt) return true;
  return now.getTime() - lastAnsweredAt.getTime() >= cooldownMs;
}

const responseInput = z
  .object({
    category: z.enum(SURVEY_CATEGORIES),
    subjectId: z.string().trim().min(1).max(200).optional(),
    score: z.number().int().min(1).max(5).optional(),
    vote: z.enum(["up", "down"]).optional(),
    text: z.string().trim().max(4000).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.score !== undefined ||
      value.vote !== undefined ||
      (value.text !== undefined && value.text.length > 0),
    { message: "Send a score, a vote, or some text." },
  );

export function createSurveyStore(database: Database): SurveyStore {
  return {
    async record(input) {
      const [row] = await database
        .insert(surveyResponses)
        .values({
          id: crypto.randomUUID(),
          ownerUserId: input.ownerUserId,
          category: input.category,
          subjectId: input.subjectId,
          score: input.score,
          vote: input.vote,
          text: input.text,
          createdAt: new Date(),
        })
        .returning();
      if (!row) throw new Error("survey response insert returned no row.");
      return {
        ...row,
        category: row.category as SurveyCategory,
        vote: (row.vote as "up" | "down" | null) ?? null,
      };
    },
    async list(ownerUserId, category) {
      const conditions = [eq(surveyResponses.ownerUserId, ownerUserId)];
      if (category) conditions.push(eq(surveyResponses.category, category));
      const rows = await database
        .select()
        .from(surveyResponses)
        .where(and(...conditions))
        .orderBy(desc(surveyResponses.createdAt))
        .limit(200);
      return rows.map((row) => ({
        ...row,
        category: row.category as SurveyCategory,
        vote: (row.vote as "up" | "down" | null) ?? null,
      }));
    },
    async lastAnsweredAt(ownerUserId, category) {
      const [row] = await database
        .select({ createdAt: surveyResponses.createdAt })
        .from(surveyResponses)
        .where(
          and(
            eq(surveyResponses.ownerUserId, ownerUserId),
            eq(surveyResponses.category, category),
          ),
        )
        .orderBy(desc(surveyResponses.createdAt))
        .limit(1);
      return row?.createdAt ?? null;
    },
  };
}

function dto(row: SurveyResponseRecord) {
  return {
    id: row.id,
    category: row.category,
    subjectId: row.subjectId ?? null,
    score: row.score ?? null,
    vote: row.vote ?? null,
    text: row.text ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function createSurveyRoutes(
  store: SurveyStore,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser, bodyLimit({ maxSize: 16_000 }));

  /**
   * `GET /api/surveys/availability`: which categories this person may be asked now, with the
   * catalogue and each category's cooldown. The client draws the survey only for the categories
   * whose `available` is true, so the cooldown lives in one place.
   */
  routes.get("/availability", async (context) => {
    const owner = context.var.actor.id;
    const now = new Date();
    const categories: Array<{
      category: SurveyCategory;
      label: string;
      scale: SurveyCategorySpec["scale"];
      cooldownMs: number;
      available: boolean;
      lastAnsweredAt: string | null;
    }> = [];
    for (const category of SURVEY_CATEGORIES) {
      const spec = SURVEY_CATALOGUE[category];
      const last = await store.lastAnsweredAt(owner, category);
      categories.push({
        category,
        label: spec.label,
        scale: spec.scale,
        cooldownMs: spec.cooldownMs,
        available: surveyAvailable(category, last, now),
        lastAnsweredAt: last ? last.toISOString() : null,
      });
    }
    return context.json({ categories });
  });

  /** The caller's own responses, newest first, optionally filtered by category. */
  routes.get("/", async (context) => {
    const url = new URL(context.req.url);
    const raw = url.searchParams.get("category");
    if (
      raw !== null &&
      raw !== "" &&
      !SURVEY_CATEGORIES.includes(raw as SurveyCategory)
    ) {
      return context.json({ error: "Unknown survey category." }, 400);
    }
    const category = raw ? (raw as SurveyCategory) : undefined;
    const responses = await store.list(context.var.actor.id, category);
    return context.json({ responses: responses.map(dto) });
  });

  /** Record one answer. The response's category must be one of the catalogue's. */
  routes.post("/", async (context) => {
    const raw = await context.req.json().catch(() => null);
    const parsed = responseInput.safeParse(raw);
    if (!parsed.success) {
      return context.json(
        {
          error: parsed.error.issues[0]?.message ?? "Invalid survey response.",
        },
        400,
      );
    }
    const stored = await store.record({
      ownerUserId: context.var.actor.id,
      category: parsed.data.category,
      subjectId: parsed.data.subjectId ?? null,
      score: parsed.data.score ?? null,
      vote: parsed.data.vote ?? null,
      text: parsed.data.text ?? null,
    });
    return context.json({ response: dto(stored) }, 201);
  });

  return routes;
}
