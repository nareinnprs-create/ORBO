/**
 * G37/G38 - enterprise seats, spend caps, trial grants, service accounts and org policy.
 *
 * Seats and spend caps are two rows keyed by `subject_kind`/`subject_id`: the organization
 * (`subject_kind = 'org'`, `subject_id = ''`) or one person (`subject_kind = 'user'`, the user id).
 * Trial grants are one row per grant; the active one is the latest with a future `expires_at`.
 * Service accounts are non-human actors that present a bearer token; only the token hash is stored.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const seatAssignments = pgTable(
  "seat_assignments",
  {
    subjectKind: text("subject_kind").$type<"org" | "user">().notNull(),
    subjectId: text("subject_id").notNull().default(""),
    seats: integer("seats").notNull().default(0),
    updatedBy: text("updated_by"),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.subjectKind, table.subjectId] }),
    check(
      "seat_assignments_subject_kind_check",
      sql`${table.subjectKind} IN ('org', 'user')`,
    ),
    check("seat_assignments_seats_check", sql`${table.seats} >= 0`),
  ],
);

/** `limit_micros` null means uncapped. */
export const spendCaps = pgTable(
  "spend_caps",
  {
    subjectKind: text("subject_kind").$type<"org" | "user">().notNull(),
    subjectId: text("subject_id").notNull().default(""),
    limitMicros: bigint("limit_micros", { mode: "number" }),
    updatedBy: text("updated_by"),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.subjectKind, table.subjectId] }),
    check(
      "spend_caps_subject_kind_check",
      sql`${table.subjectKind} IN ('org', 'user')`,
    ),
    check(
      "spend_caps_limit_check",
      sql`${table.limitMicros} IS NULL OR ${table.limitMicros} >= 0`,
    ),
  ],
);

export const trialGrants = pgTable(
  "trial_grants",
  {
    id: text("id").primaryKey(),
    subjectKind: text("subject_kind").$type<"org" | "user">().notNull(),
    subjectId: text("subject_id").notNull().default(""),
    seats: integer("seats").notNull().default(0),
    /** Optional spend ceiling the trial carries, in micro-dollars. */
    spendLimitMicros: bigint("spend_limit_micros", { mode: "number" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    grantedBy: text("granted_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    index("trial_grants_subject_idx").on(table.subjectKind, table.subjectId),
    check(
      "trial_grants_subject_kind_check",
      sql`${table.subjectKind} IN ('org', 'user')`,
    ),
    check("trial_grants_seats_check", sql`${table.seats} >= 0`),
  ],
);

/**
 * A non-human actor: a bearer token with an owner and a narrow capability set.
 * `scopes` is a JSON array of strings (`read`, `write`, `bots`, `admin`). Only the hash is kept.
 */
export const serviceAccounts = pgTable(
  "service_accounts",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    ownerUserId: text("owner_user_id"),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    scopes: text("scopes")
      .array()
      .notNull()
      .default(sql`ARRAY['read']::text[]`),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      "service_accounts_scopes_check",
      sql`cardinality(${table.scopes}) >= 1`,
    ),
  ],
);

/** Org policy rows keyed by a stable name (`public_share`, `repo_allowlist`, ...). */
export const orgPolicies = pgTable("org_policies", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

export type SeatAssignmentRow = typeof seatAssignments.$inferSelect;
export type SpendCapRow = typeof spendCaps.$inferSelect;
export type TrialGrantRow = typeof trialGrants.$inferSelect;
export type ServiceAccountRow = typeof serviceAccounts.$inferSelect;
export type OrgPolicyRow = typeof orgPolicies.$inferSelect;
