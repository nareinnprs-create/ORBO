/**
 * G41 - in-app announcements: operator-authored notices the signed-in app draws as a banner.
 *
 * One row per notice. `expires_at` null means it never expires; a dismissed banner is a browser
 * preference, not a row here, so there is no per-user table. Admin-authored (`created_by`).
 */
import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const announcements = pgTable(
  "announcements",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    body: text("body"),
    /** When the notice stops showing; null means it never expires. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /** The admin user who authored it, or null for a system notice. */
    createdBy: text("created_by"),
    createdAt: createdAt(),
  },
  (table) => [index("announcements_created_idx").on(table.createdAt)],
);

export type AnnouncementRow = typeof announcements.$inferSelect;
