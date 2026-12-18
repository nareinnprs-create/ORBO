/**
 * Spaces + agent↔space membership (D2:A; 01 §5–§6).
 *
 * Spaces survive as the workspace container: one row per workspace, owned by one
 * person (`owner_user_id`), holding pages. Absorbs legacy `spaces` (`name`,
 * `description`) per 01 §6; the legacy single-owner string becomes `owner_user_id`
 * on import — no raw owner strings are stored.
 *
 * `agent_spaces` is the legacy `dot_spaces` ACL verbatim (`dotId`→`agent_id`):
 * which agents may work in which space. The default page destination previously kept
 * as a scalar (`dots.spaceId`) moves here as membership instead; the importer keeps
 * the `spaceId ∈ spaceIds` rule (`workspace.ts:175-181`).
 *
 * Additive per 01 §7: new empty tables, so existing surfaces keep working while
 * the importer lands. `page_threads` / `page_reviews` land with the review flow,
 * not here.
 */
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { agents, attachments, users } from "./core";
import { jsonb } from "./json";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const spaces = pgTable(
  "spaces",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("spaces_owner_idx").on(table.ownerUserId, table.createdAt)],
);

export const agentSpaces = pgTable(
  "agent_spaces",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.agentId, table.spaceId] }),
    // The reverse lookup: every agent that may work in one space. The primary
    // key serves the forward direction (every space one agent may enter).
    index("agent_spaces_space_idx").on(table.spaceId),
  ],
);

/**
 * A PDF in a Space (23 §2.1). Metadata only; the bytes live in `attachments` so
 * the deployment keeps one blob store and one `pg_dump` restore story (08 §7).
 * `parent_id` records fill lineage: a filled copy points at the original, which
 * stays untouched. `source` says where the row came from ("Uploaded by you",
 * "Filled from <name>").
 */
export const spaceArtifacts = pgTable(
  "space_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull().default("application/pdf"),
    sizeBytes: integer("size_bytes").notNull(),
    pageCount: integer("page_count").notNull(),
    /** `[{ name, value, type }]` as inspected from the form, jsonb. */
    fields: jsonb("fields").notNull().default(sql`'[]'::jsonb`),
    source: text("source").notNull(),
    parentId: uuid("parent_id").references(
      (): AnyPgColumn => spaceArtifacts.id,
      {
        onDelete: "set null",
      },
    ),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (table) => [
    index("space_artifacts_space_idx").on(table.spaceId, table.createdAt),
    index("space_artifacts_owner_idx").on(table.ownerUserId, table.createdAt),
    index("space_artifacts_parent_idx").on(table.parentId),
  ],
);

export type Space = typeof spaces.$inferSelect;
export type AgentSpace = typeof agentSpaces.$inferSelect;
export type SpaceArtifact = typeof spaceArtifacts.$inferSelect;
