/**
 * Standalone notifications (W0 D9:A; 01 §5).
 *
 * Watch/monitor firings and task-done fan-out land here, absorbing legacy
 * `AgentNotification` (`taskId`, `title`, `body`, `read`) per 01 §6. Deliberately separate
 * from `proactive_suggestions`: suggestions answer "what should I consider", notifications
 * answer "what happened". Owner-scoped like every other person-visible row; the legacy
 * owner string becomes `owner_user_id` on import.
 *
 * `task_id` references the unified `tasks` table (TD-03/TD-08 step 1), nullable and
 * `on delete set null` — an alert outlives the task row that caused it. The legacy import
 * (`src/notifications/import.ts`) only carries a task id the unified ledger knows.
 */
import { boolean, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { users } from "./core";
import { tasks } from "./work";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    read: boolean("read").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("notifications_owner_idx").on(table.ownerUserId, table.createdAt),
    index("notifications_task_idx").on(table.taskId),
  ],
);
