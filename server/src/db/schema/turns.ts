/**
 * Turn feedback (D3): the two thumbs under a finished answer.
 *
 * One row per `(owner_user_id, message_id)` — a person's vote on one answer; pressing the
 * other thumb replaces it. `agent_id` / `thread_id` are optional context (a direct chat
 * may have no channel thread) and are not foreign keys: the answer outlives a deleted Bot
 * or conversation, and the vote is about the answer, not the row.
 */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./core";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const turnFeedback = pgTable(
  "turn_feedback",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull(),
    agentId: text("agent_id"),
    threadId: text("thread_id"),
    vote: text("vote").$type<"up" | "down">().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("turn_feedback_owner_message_idx").on(
      table.ownerUserId,
      table.messageId,
    ),
    index("turn_feedback_owner_idx").on(table.ownerUserId, table.createdAt),
    check("turn_feedback_vote_check", sql`${table.vote} IN ('up', 'down')`),
  ],
);

export type TurnFeedback = typeof turnFeedback.$inferSelect;
