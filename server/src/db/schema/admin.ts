/**
 * Enterprise controls: what members may use, how Bot computers reach the network, and the records
 * kept about what Bots did.
 *
 * Owned by `server/src/admin/**`. Every table here is read by an enforcement point that fails closed,
 * so a missing row means "the built-in default", never "unknown".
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
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./core";
import { jsonb } from "./json";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/**
 * One switch, at one scope.
 *
 * `organization` has an empty `scope_id` and is the baseline. `role` names `admin` or `user` and
 * replaces the baseline for that role. `group` names a directory group (the values in
 * `users.groups`, written by SCIM) and can only widen: a group row of `true` grants the capability to
 * its members whatever the baseline says, and a group row of `false` changes nothing. That is the
 * Grok Bot rule ("group settings only widen").
 */
export const capabilitySettings = pgTable(
  "capability_settings",
  {
    scopeKind: text("scope_kind")
      .$type<"organization" | "role" | "group">()
      .notNull(),
    scopeId: text("scope_id").notNull().default(""),
    capability: text("capability").notNull(),
    allowed: boolean("allowed").notNull(),
    updatedBy: text("updated_by"),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.scopeKind, table.scopeId, table.capability] }),
    check(
      "capability_settings_scope_kind_check",
      sql`${table.scopeKind} IN ('organization', 'role', 'group')`,
    ),
  ],
);

/**
 * Deployment-wide enterprise switches that are one value each.
 *
 * Keys: `sso_required`, `action_recording`, `inactive_computer_days`, `model_allowlist`,
 * `mcp_allowlist`. The value is `{ value: ... }` so every key stores a JSON object.
 */
export const enterpriseSettings = pgTable("enterprise_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

/**
 * Where Bot computers may connect.
 *
 * One row for the organization (`scope_id` empty) and optionally one per directory group. A group
 * row replaces the organization policy for Bots its members own, unless the organization row is
 * `locked`.
 */
export const networkPolicies = pgTable(
  "network_policies",
  {
    scopeKind: text("scope_kind").$type<"organization" | "group">().notNull(),
    scopeId: text("scope_id").notNull().default(""),
    mode: text("mode")
      .$type<"allow_all" | "defaults_plus_allowlist" | "allowlist_only">()
      .notNull(),
    /** `[{ type: "domain", value }, { type: "cidr", value, ports? }]`. */
    rules: jsonb("rules").notNull().default({ entries: [] }),
    locked: boolean("locked").notNull().default(false),
    updatedBy: text("updated_by"),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.scopeKind, table.scopeId] }),
    check(
      "network_policies_scope_kind_check",
      sql`${table.scopeKind} IN ('organization', 'group')`,
    ),
    check(
      "network_policies_mode_check",
      sql`${table.mode} IN ('allow_all', 'defaults_plus_allowlist', 'allowlist_only')`,
    ),
  ],
);

/**
 * Action Recording: every shell command a Bot ran, with secrets scrubbed, kept 90 days.
 *
 * Off by default and written only while `enterprise_settings.action_recording` is on. Separate from
 * the audit trail because it has its own retention and its own switch, and because the command text
 * here is scrubbed before it is stored.
 */
export const actionRecords = pgTable(
  "action_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** `cloud` for a Bot computer, `local` for a member's own machine. */
    surface: text("surface").$type<"cloud" | "local">().notNull(),
    botId: text("bot_id"),
    actorUserId: text("actor_user_id"),
    toolName: text("tool_name").notNull(),
    command: text("command").notNull(),
    outcome: text("outcome").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("action_records_created_idx").on(table.createdAt),
    index("action_records_bot_idx").on(table.botId, table.createdAt),
    check(
      "action_records_surface_check",
      sql`${table.surface} IN ('cloud', 'local')`,
    ),
  ],
);

/**
 * Which model served each Bot run, for the usage view and the allowlist.
 *
 * `source` says how the model is known: `configured` is the deployment's built-in model for a
 * built-in Bot, `observed` is a model the AG-UI stream itself named, `unknown` is a remote Bot that
 * named none.
 */
export const modelUsage = pgTable(
  "model_usage",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id"),
    agentId: text("agent_id").notNull(),
    threadId: text("thread_id"),
    runId: text("run_id"),
    model: text("model").notNull(),
    source: text("source")
      .$type<"configured" | "observed" | "unknown">()
      .notNull(),
    allowed: boolean("allowed").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("model_usage_created_idx").on(table.createdAt),
    index("model_usage_model_idx").on(table.model, table.createdAt),
    check(
      "model_usage_source_check",
      sql`${table.source} IN ('configured', 'observed', 'unknown')`,
    ),
  ],
);

/**
 * The people an administrator has rostered into this deployment, by address.
 *
 * A roster row is a pre-approval, not an account: it lets an address join (when join controls
 * require approval) and lets an administrator assign a group before the person ever signs in.
 * `acceptedAt` is stamped the first time the address signs in against the roster; a later roster
 * edit keeps that timestamp so "when did they accept" stays one answer.
 */
export const rosterEntries = pgTable(
  "roster_entries",
  {
    email: text("email").primaryKey(),
    name: text("name"),
    /** Assigned directory group, the same values `users.groups` carries. */
    groupName: text("group_name"),
    /** Who rostered them: `admin:<email>` or `scim:<connection>`. */
    addedBy: text("added_by").notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("roster_entries_group_idx").on(table.groupName)],
);

/**
 * Which policy document version each person accepted, and when.
 *
 * Append-only in practice: a new version writes a new row, and the latest row per person is the
 * acceptance that counts. The `(user_id, policy_version)` key makes re-accepting idempotent.
 */
export const policyAcceptances = pgTable(
  "policy_acceptances",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    policyVersion: text("policy_version").notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.policyVersion] }),
    index("policy_acceptances_version_idx").on(
      table.policyVersion,
      table.acceptedAt,
    ),
  ],
);

/** The policy version this deployment currently asks people to accept. One row, key `policy`. */
export const onboardingPolicies = pgTable("onboarding_policies", {
  key: text("key").primaryKey(),
  version: text("version").notNull(),
  body: text("body").notNull().default(""),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

/**
 * One person's recorded deletion request. A DSR is a two-step act: the request records what was
 * asked and what was removed, then the user row is erased by the erasure path. The row itself
 * outlives the person (no FK) because the record of a deletion is not the person's data.
 */
export const dataSubjectRequests = pgTable(
  "data_subject_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull(),
    email: text("email").notNull(),
    kind: text("kind").$type<"export" | "deletion">().notNull(),
    status: text("status")
      .$type<"completed" | "blocked">()
      .notNull()
      .default("completed"),
    requestedBy: text("requested_by").notNull(),
    /** What was exported or erased, by table, so the audit answers "what happened". */
    summary: jsonb("summary").notNull().default({}),
    createdAt: createdAt(),
  },
  (table) => [
    index("data_subject_requests_user_idx").on(table.userId, table.createdAt),
    check(
      "data_subject_requests_kind_check",
      sql`${table.kind} IN ('export', 'deletion')`,
    ),
  ],
);

/**
 * Per-user token and cost metering, one row per model call reported by a runtime.
 *
 * `model_usage` says which model served a run; this says what the run cost. Kept apart so the
 * allowlist/usage view is not rewritten by every token count and so a deployment can set prices
 * without touching usage. `costMicros` is USD millionths, integer so sums are exact.
 */
export const usageMetering = pgTable(
  "usage_metering",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id"),
    agentId: text("agent_id"),
    threadId: text("thread_id"),
    runId: text("run_id"),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    createdAt: createdAt(),
  },
  (table) => [
    index("usage_metering_user_idx").on(table.userId, table.createdAt),
    index("usage_metering_created_idx").on(table.createdAt),
    check(
      "usage_metering_tokens_check",
      sql`${table.inputTokens} >= 0 AND ${table.outputTokens} >= 0 AND ${table.costMicros} >= 0`,
    ),
  ],
);

/** Per-model prices, in USD millionths per million tokens (so costMicros = tokens * microsPerMillion / 1e6). */
export const modelPrices = pgTable("model_prices", {
  model: text("model").primaryKey(),
  inputMicrosPerMillion: bigint("input_micros_per_million", {
    mode: "number",
  })
    .notNull()
    .default(0),
  outputMicrosPerMillion: bigint("output_micros_per_million", {
    mode: "number",
  })
    .notNull()
    .default(0),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});
