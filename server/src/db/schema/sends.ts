import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { agents, users } from "./core";

/**
 * Schema owned by Sends: the ledger of what Bots have actually sent out of this deployment.
 *
 * One row per send, written when the send was handed to its provider. The table answers two
 * questions and nothing else: how many sends one person's Bots have made today (the per-user
 * per-day cap reads it), and what went out (the audit trail names the decision, this names the
 * send). Message bodies are deliberately absent — the audit trail's redaction rules and the
 * approval preview already govern where content is allowed to be copied, and a second copy of
 * every message body in a ledger nobody reads is a retention liability, not a record.
 */
export const botSends = pgTable(
  "bot_sends",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    /** `email` (SES), `slack` (incoming webhook), `phone`, `imessage`, `gmail` or `outlook`. */
    kind: text("kind").notNull(),
    /**
     * Who the send reached: the email address, or the credential key of the Slack webhook.
     * Never the message itself — see the table comment.
     */
    target: text("target").notNull(),
    /** The provider's own id for the send, when it gave one (SES's MessageId). */
    providerId: text("provider_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("bot_sends_owner_kind_idx").on(
      table.ownerUserId,
      table.kind,
      table.createdAt,
    ),
    check(
      "bot_sends_kind_check",
      sql`${table.kind} IN ('email', 'slack', 'phone', 'imessage', 'gmail', 'outlook')`,
    ),
  ],
);

/**
 * First-party send tools: phone calls, iMessage, Gmail/Outlook send-reply-forward, Slack schedules.
 *
 * One table because every row is the same three facts — which person and Bot, which surface, and the
 * state the provider last reported — and because the surfaces differ only in their payload. A row is
 * written before the provider is asked (so a crash mid-call is visible as `pending`), then moved to
 * `sent`/`scheduled`/`failed`. Bodies are not kept: `summary` is the subject line or a short label.
 */
export const botSendActions = pgTable(
  "bot_send_actions",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    /** What the send is aimed at: E.164 number, iMessage handle, mailbox, channel, or address. */
    target: text("target").notNull(),
    /** The provider's id (Twilio CallSid, message id, Slack schedule id), when one was returned. */
    providerId: text("provider_id"),
    status: text("status").notNull().default("pending"),
    /** When a scheduled send is due, for `kind = 'slack_schedule'`. */
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
    summary: text("summary"),
    /** Why the last attempt failed, or why it was refused, when the row records one. */
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("bot_send_actions_owner_kind_idx").on(
      table.ownerUserId,
      table.kind,
      table.createdAt,
    ),
    check(
      "bot_send_actions_kind_check",
      sql`${table.kind} IN ('phone_call', 'imessage', 'gmail', 'outlook', 'slack_schedule')`,
    ),
    check(
      "bot_send_actions_status_check",
      sql`${table.status} IN ('pending', 'sent', 'scheduled', 'failed')`,
    ),
  ],
);

/**
 * SCM repository allowlist (G26): the repositories a deployment's Bots may read or act on.
 *
 * Empty list means no repository is allowed (fail closed): an administrator adds rows for the
 * repos this deployment works with, per forge. `pattern` is `owner/name` or `owner/*`; matching is
 * case-insensitive and exact on the owner. `writes` separates read-only repos from ones a Bot may
 * comment on or open reviews for (and even then through the approval gate).
 */
export const scmRepoAllowlist = pgTable(
  "scm_repo_allowlist",
  {
    id: text("id").primaryKey(),
    forge: text("forge").notNull(),
    pattern: text("pattern").notNull(),
    /** Whether writes (comment, draft review) are allowed on matching repos. */
    allowWrites: boolean("allow_writes").notNull().default(false),
    addedBy: text("added_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("scm_repo_allowlist_forge_pattern_key").on(
      table.forge,
      table.pattern,
    ),
    check(
      "scm_repo_allowlist_forge_check",
      sql`${table.forge} IN ('github', 'gitlab', 'bitbucket', 'bitbucket-server', 'gitea')`,
    ),
  ],
);
