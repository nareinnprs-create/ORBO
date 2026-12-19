/**
 * Legacy conversation identity → `threads` one-shot ETL (fixture-based, pure) — TD-07.
 *
 * Absorbs the two legacy conversation tables into the superset `threads` table per
 * 01 §6: legacy `thread_bindings` (`dotId`→`agent_id`, `ownerId`→`owner_user_id`) and
 * legacy `conversations` (owner string→`owner_user_id`). Pure function over JSON: no
 * database reads or writes. The caller inserts the returned rows and records the report.
 *
 * Mapping decisions (01 §6 + threads.ts header + TD-07):
 * - `id` → prefixed `legacy-<source>-<id>` (capped at 200 chars), so an imported row can
 *   never collide with a live one or with another imported record. `source` records
 *   which legacy system minted the row (`"legacy"` per the register; `thread_bindings`
 *   rows keep `"opendots"` — the stored value the importer and tests pin — still a
 *   legacy row).
 * - `dotId` (thread_bindings) / `agentId` (conversations, optional) → `agentId`; `null`
 *   when absent. The column is nullable; the caller's foreign keys decide whether the
 *   referenced agent/user exists (no repair, skipped by the DB, never truncated).
 * - `ownerId` / `owner` → `ownerUserId`; must be a non-empty string.
 * - `title` → verbatim; missing falls back to `"Imported conversation"` (the column is
 *   NOT NULL; a legacy row without a title still names a conversation).
 * - `learningContainerId` → kept verbatim after the shared learning-container slug rule
 *   (same rule dots-import enforces); absent/empty → null; a bad slug skips the record.
 * - `threadId` (conversations) is NOT imported: it names a legacy conversation thread
 *   that has no row here. `channelId` stays null — neither legacy source had a channel.
 * - Timestamps: epoch-ms number, ISO string, or absent → `now` option (or import time).
 */

import { isLearningContainerId } from "../../../shared/learning";

export type LegacyThreadBindingInput = {
  id: unknown;
  dotId: unknown;
  ownerId: unknown;
  title?: unknown;
  learningContainerId?: unknown;
  createdAt?: unknown;
  [key: string]: unknown;
};

export type LegacyConversationInput = {
  id: unknown;
  owner: unknown;
  title?: unknown;
  agentId?: unknown;
  threadId?: unknown;
  createdAt?: unknown;
  [key: string]: unknown;
};

export type ThreadImportInput =
  | {
      threadBindings?: LegacyThreadBindingInput[];
      conversations?: LegacyConversationInput[];
    }
  | LegacyThreadBindingInput[]
  | LegacyConversationInput[];

export type ThreadImportOptions = {
  /** Clock for rows without a legacy timestamp; tests inject one. */
  now?: Date;
};

export type ImportedThreadRow = {
  threadId: string;
  channelId: null;
  agentId: string | null;
  ownerUserId: string;
  title: string;
  learningContainerId: string | null;
  source: "legacy" | "opendots";
  createdAt: Date;
  updatedAt: Date;
};

export type ThreadImportSkip = {
  source: "thread_bindings" | "conversations";
  legacyId: string;
  reason: string;
};

export type ThreadImportReport = {
  imported: number;
  skipped: ThreadImportSkip[];
};

export type ThreadImportResult = {
  threads: ImportedThreadRow[];
  report: ThreadImportReport;
};

const MAX_THREAD_ID = 200;
const MAX_TITLE = 200;
const DEFAULT_TITLE = "Imported conversation";

function describeId(value: unknown): string {
  return typeof value === "string" && value ? value : "<unknown>";
}

function toTimestamp(value: unknown, fallback: Date): Date | null {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function threadIdOf(source: string, legacyId: string): string {
  return `legacy-${source}-${legacyId}`.slice(0, MAX_THREAD_ID);
}

function titleOf(value: unknown): string | null {
  if (value === undefined || value === null) return DEFAULT_TITLE;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return DEFAULT_TITLE;
  if (trimmed.length > MAX_TITLE) return null;
  return trimmed;
}

function learningContainerOf(
  value: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, value: null };
  }
  if (typeof value !== "string" || !isLearningContainerId(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}

/**
 * Map legacy `thread_bindings` + `conversations` JSON onto `threads` rows. Throws
 * `Error` on a malformed envelope; per-record problems skip that record and land in
 * `report.skipped` — never truncated, never repaired.
 */
export function importThreads(
  input: ThreadImportInput,
  options: ThreadImportOptions = {},
): ThreadImportResult {
  const now = options.now ?? new Date();
  const bindings = Array.isArray(input)
    ? (input as LegacyThreadBindingInput[])
    : input?.threadBindings;
  const conversations = Array.isArray(input) ? [] : input?.conversations;
  if (
    (bindings !== undefined && !Array.isArray(bindings)) ||
    (conversations !== undefined && !Array.isArray(conversations))
  ) {
    throw new Error(
      'thread-import: input must be a record array or an object with "threadBindings" and/or "conversations" arrays.',
    );
  }

  const threads: ImportedThreadRow[] = [];
  const skipped: ThreadImportSkip[] = [];

  const seen = new Set<string>();
  const push = (row: ImportedThreadRow) => {
    // A duplicate id inside one export is the same conversation seen twice: one row.
    if (seen.has(row.threadId)) return;
    seen.add(row.threadId);
    threads.push(row);
  };

  for (const record of bindings ?? []) {
    if (typeof record !== "object" || record === null) {
      skipped.push({
        source: "thread_bindings",
        legacyId: "<unknown>",
        reason: "record is not an object",
      });
      continue;
    }
    const legacyId = describeId(record.id);
    if (typeof record.id !== "string" || record.id.trim() === "") {
      skipped.push({
        source: "thread_bindings",
        legacyId,
        reason: "id must be a non-empty string",
      });
      continue;
    }
    if (typeof record.ownerId !== "string" || record.ownerId.trim() === "") {
      skipped.push({
        source: "thread_bindings",
        legacyId,
        reason: "ownerId must be a non-empty string; it becomes owner_user_id",
      });
      continue;
    }
    if (typeof record.dotId !== "string" || record.dotId.trim() === "") {
      skipped.push({
        source: "thread_bindings",
        legacyId,
        reason: "dotId must be a non-empty string; it becomes agent_id",
      });
      continue;
    }
    const title = titleOf(record.title);
    if (title === null) {
      skipped.push({
        source: "thread_bindings",
        legacyId,
        reason: `title must be text of at most ${MAX_TITLE} characters`,
      });
      continue;
    }
    const learning = learningContainerOf(record.learningContainerId);
    if (!learning.ok) {
      skipped.push({
        source: "thread_bindings",
        legacyId,
        reason:
          "learningContainerId must be a lowercase-hyphen id of at most 64 characters",
      });
      continue;
    }
    const at = toTimestamp(record.createdAt, now);
    if (!at) {
      skipped.push({
        source: "thread_bindings",
        legacyId,
        reason: "createdAt must be epoch-ms or an ISO timestamp",
      });
      continue;
    }
    push({
      threadId: threadIdOf("opendots", record.id),
      channelId: null,
      agentId: record.dotId,
      ownerUserId: record.ownerId,
      title,
      learningContainerId: learning.value,
      source: "opendots",
      createdAt: at,
      updatedAt: at,
    });
  }

  for (const record of conversations ?? []) {
    if (typeof record !== "object" || record === null) {
      skipped.push({
        source: "conversations",
        legacyId: "<unknown>",
        reason: "record is not an object",
      });
      continue;
    }
    const legacyId = describeId(record.id);
    if (typeof record.id !== "string" || record.id.trim() === "") {
      skipped.push({
        source: "conversations",
        legacyId,
        reason: "id must be a non-empty string",
      });
      continue;
    }
    if (typeof record.owner !== "string" || record.owner.trim() === "") {
      skipped.push({
        source: "conversations",
        legacyId,
        reason: "owner must be a non-empty string; it becomes owner_user_id",
      });
      continue;
    }
    let agentId: string | null = null;
    if (record.agentId !== undefined && record.agentId !== null) {
      if (typeof record.agentId !== "string" || record.agentId.trim() === "") {
        skipped.push({
          source: "conversations",
          legacyId,
          reason: "agentId must be a non-empty string when present",
        });
        continue;
      }
      agentId = record.agentId;
    }
    const title = titleOf(record.title);
    if (title === null) {
      skipped.push({
        source: "conversations",
        legacyId,
        reason: `title must be text of at most ${MAX_TITLE} characters`,
      });
      continue;
    }
    const at = toTimestamp(record.createdAt, now);
    if (!at) {
      skipped.push({
        source: "conversations",
        legacyId,
        reason: "createdAt must be epoch-ms or an ISO timestamp",
      });
      continue;
    }
    push({
      threadId: threadIdOf("openmuse", record.id),
      channelId: null,
      agentId,
      ownerUserId: record.owner,
      title,
      learningContainerId: null,
      source: "legacy",
      createdAt: at,
      updatedAt: at,
    });
  }

  return {
    threads,
    report: { imported: threads.length, skipped },
  };
}
