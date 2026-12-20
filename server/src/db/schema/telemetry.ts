/**
 * G46 - client crash/ANR reports (telemetry ingest).
 *
 * A client (browser tab or desktop window) spills a crash or a not-responding report here when it
 * dies. One row per client-generated report id, unique per owner so a replay after a lost
 * acknowledgement is a no-op rather than a duplicate. The owner scope is the session that sent it;
 * `accepted_at` is the durable acceptance the client's ack spool reads back.
 */
import {
  customType,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./core";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

/** A `jsonb` column holding a list (the shared `jsonb` helper is typed to objects only). */
const jsonAny = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (value) => value,
});

export type ClientReportBreadcrumb = {
  at: number;
  level: string;
  message: string;
};

export const clientReports = pgTable(
  "client_reports",
  {
    /** Client-generated report id (also the idempotency key for a replayed spool). */
    id: text("id").notNull(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `crash` (uncaught error) or `anr` (main thread unresponsive). */
    kind: text("kind").$type<"crash" | "anr">().notNull(),
    message: text("message").notNull(),
    stack: text("stack"),
    client: text("client"),
    platform: text("platform"),
    /** Bounded breadcrumb trail: `{ at, level, message }` entries. */
    breadcrumbs: jsonAny("breadcrumbs")
      .$type<ClientReportBreadcrumb[]>()
      .notNull()
      .default([]),
    /** When the client observed the event. */
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    /** When the server durably accepted it - the timestamp the ack replay reads. */
    acceptedAt: timestamp("accepted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("client_reports_owner_report_idx").on(
      table.ownerUserId,
      table.id,
    ),
    index("client_reports_owner_accepted_idx").on(
      table.ownerUserId,
      table.acceptedAt,
    ),
  ],
);

export type ClientReportRow = typeof clientReports.$inferSelect;
