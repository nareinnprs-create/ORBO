/**
 * G42 - feedback and survey responses.
 *
 * One row per answer a person gave to a survey category (post-turn thumbs, periodic pulse,
 * feature probe, onboarding check-in). The categories are a fixed catalogue in
 * `server/src/feedback/survey-routes.ts`; cooldowns are derived from `created_at`, so there is no
 * second table to keep in step. Owner-scoped on every read and write.
 */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { users } from "./core";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const surveyResponses = pgTable(
  "survey_responses",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** One of the SURVEY_CATEGORIES in the route module. */
    category: text("category").notNull(),
    /** For `post_turn`: the message id the thumbs were under; otherwise null. */
    subjectId: text("subject_id"),
    /** 1-5 score for score-scaled categories. */
    score: integer("score"),
    /** Thumb vote for `post_turn`. */
    vote: text("vote"),
    /** Free-text answer for a text-scaled category. */
    text: text("text"),
    createdAt: createdAt(),
  },
  (table) => [
    index("survey_responses_owner_category_idx").on(
      table.ownerUserId,
      table.category,
      table.createdAt,
    ),
    check(
      "survey_responses_score_check",
      sql`${table.score} IS NULL OR (${table.score} >= 1 AND ${table.score} <= 5)`,
    ),
    check(
      "survey_responses_vote_check",
      sql`${table.vote} IS NULL OR ${table.vote} IN ('up', 'down')`,
    ),
  ],
);

export type SurveyResponseRow = typeof surveyResponses.$inferSelect;
