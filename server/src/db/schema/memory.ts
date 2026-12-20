import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { MemoryRecord, MemorySource } from "../../memory/types";
import { agents, users } from "./core";
import { jsonb } from "./json";

export const memorySources = pgTable(
  "memory_sources",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    toolRef: text("tool_ref").notNull(),
    title: text("title").notNull(),
    args: jsonb("args").$type<Record<string, unknown>>().notNull().default({}),
    enabled: boolean("enabled").notNull().default(true),
    syncStatus: text("sync_status")
      .$type<MemorySource["syncStatus"]>()
      .notNull()
      .default("idle"),
    syncError: text("sync_error"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    nextSyncAt: timestamp("next_sync_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("memory_sources_owner_idx").on(table.ownerUserId),
    index("memory_sources_due_idx").on(table.enabled, table.nextSyncAt),
  ],
);
export const personalMemories = pgTable(
  "personal_memories",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceId: text("source_id").references(() => memorySources.id, {
      onDelete: "cascade",
    }),
    externalId: text("external_id"),
    importDigest: text("import_digest"),
    content: text("content").notNull(),
    provenance: text("provenance").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    reviewState: text("review_state")
      .$type<MemoryRecord["reviewState"]>()
      .notNull()
      .default("unreviewed"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /**
     * Who formed it: the person, a source import, or a Bot that observed it. A Bot-formed memory is
     * delivered only to the Bot that formed it, and only while that Bot still holds the app it
     * was read from (`source_ref`), so revoking the app withdraws the memory with it.
     */
    formedBy: text("formed_by")
      .$type<MemoryRecord["formedBy"]>()
      .notNull()
      .default("person"),
    formedByAgentId: text("formed_by_agent_id").references(() => agents.id, {
      onDelete: "cascade",
    }),
    /**
     * How many times mining saw the person correct the same thing and produced this one intent.
     * 1 is an ordinary fact; 2 or more means the correction repeated and the fact is ranked first
     * in every Bot's context. Null on rows that were not mined.
     */
    evidenceCount: integer("evidence_count"),
    /** The last time mining saw the correction behind this row, so a repeat bumps it. */
    lastReinforcedAt: timestamp("last_reinforced_at", { withTimezone: true }),
    /**
     * When the retention window forgets this row, set from the person's current preference. Null
     * keeps it forever; a row past this date is hidden at once and reclaimed by the sweep.
     */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    sourceApp: text("source_app"),
    sourceRef: text("source_ref"),
    sourceLink: text("source_link"),
    observedAt: timestamp("observed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("personal_memories_owner_idx").on(table.ownerUserId, table.enabled),
    index("personal_memories_formed_idx").on(
      table.ownerUserId,
      table.formedByAgentId,
    ),
    uniqueIndex("personal_memories_import_idx").on(
      table.sourceId,
      table.externalId,
    ),
    // One Bot-formed fact per person and content: two runs forming the same fact at once store it
    // once, which a read-then-insert cannot promise.
    uniqueIndex("personal_memories_formed_digest_idx")
      .on(table.ownerUserId, table.importDigest)
      .where(sql`${table.formedBy} = 'bot'`),
    // A mined fact is one row per person and content, tombstone included: a repeated correction
    // bumps the row's evidence instead of storing a second copy, and a forgotten one stays gone.
    uniqueIndex("personal_memories_mined_digest_idx")
      .on(table.ownerUserId, table.importDigest)
      .where(sql`${table.formedBy} = 'mining'`),
  ],
);

/**
 * What the person told their desktop, and which app they are in, for the next turn.
 *
 * One row per person, replaced in place. This is a context feed, not history: a turn reads the
 * latest state and nothing else, so the table never grows and nothing older than the last report
 * is kept. `context` is the desktop's own JSON, stored as reported and capped by the route; it
 * is handed to the model as untrusted data, never as instructions.
 */
export const workspaceContext = pgTable("workspace_context", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  platform: text("platform").notNull(),
  context: jsonb("context").$type<Record<string, unknown>>().notNull(),
  reportedAt: timestamp("reported_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * How far mining has read each conversation it read at all.
 *
 * One row per Intelligence thread, written after a pass mined it. A conversation is offered again
 * only when something was said in it after this date, so a quiet channel costs one indexed lookup
 * per pass and a chatty one is re-read whole — the transcript read carries no message dates, so
 * there is nothing finer to cut on.
 */
export const memoryMining = pgTable("memory_mining", {
  threadId: text("thread_id").primaryKey(),
  ownerUserId: text("owner_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  minedAt: timestamp("mined_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
