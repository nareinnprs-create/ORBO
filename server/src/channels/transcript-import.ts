/**
 * Wave 3 module 9 — transcript migration utility.
 *
 * Legacy Intelligence transcripts → the ORBO `threads` table. The retired platform kept a
 * conversation's messages on its own side (the platform's `threads` + `messages`, read through
 * `OrboIntelligence.getThreadMessages`). ORBO now owns thread identity (`db/schema/threads.ts`), so
 * a deployment that held conversations before that switch needs a one-shot ETL that turns each
 * legacy transcript into a `threads` row (and, where a channel maps the thread, keeps that link).
 *
 * Pure over JSON like `thread-import.ts`: no database reads or writes here. The caller supplies an
 * export of legacy threads with their messages and inserts the returned rows, recording the
 * report. Mapping decisions, each of which is a way a naive import loses or corrupts a row:
 *
 * - The row's id is the legacy thread id, prefixed `legacy-transcript-<id>` (capped at 200), so an
 *   imported row can never collide with a live one or another import. `source` is `"legacy"`.
 * - `ownerUserId` comes from the transcript's owner (`userId` / `owner` / `ownerId`); it must be a
 *   non-empty string. A transcript without an owner is skipped, never guessed.
 * - `agentId` is kept when present and a non-empty string; absent becomes `null`.
 * - `channelId` is kept only when the transcript names one; otherwise `null` (a direct `/bot` chat
 *   has no channel).
 * - `title` is the thread's title, else the first user message trimmed to 200 chars, else
 *   "Imported conversation" — a legacy transcript with no title still names a conversation.
 * - `learningContainerId` is kept when it is a valid learning-container slug; a bad slug skips the
 *   record rather than being silently dropped (same rule as `thread-import.ts`).
 * - Messages are counted, not stored here: ORBO's thread identity row is what this migration owns;
 *   the platform's message store is read through the runtime, not copied into `threads`.
 * - A transcript whose id or owner is missing, or whose timestamps cannot be parsed, is skipped and
 *   reported; nothing is truncated and nothing is repaired.
 */
import { isLearningContainerId } from "../../../shared/learning";

export type LegacyTranscriptMessage = {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  [key: string]: unknown;
};

export type LegacyTranscript = {
  threadId?: unknown;
  id?: unknown;
  userId?: unknown;
  owner?: unknown;
  ownerId?: unknown;
  agentId?: unknown;
  channelId?: unknown;
  title?: unknown;
  learningContainerId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  messages?: unknown;
  [key: string]: unknown;
};

export type TranscriptMigrationInput =
  | { transcripts?: LegacyTranscript[] }
  | LegacyTranscript[];

export type TranscriptMigrationOptions = {
  /** Clock for rows without a legacy timestamp; tests inject one. */
  now?: Date;
};

export type ImportedTranscriptRow = {
  threadId: string;
  channelId: string | null;
  agentId: string | null;
  ownerUserId: string;
  title: string;
  learningContainerId: string | null;
  source: "legacy";
  createdAt: Date;
  updatedAt: Date;
};

export type TranscriptMigrationSkip = {
  legacyId: string;
  reason: string;
};

export type TranscriptMigrationReport = {
  imported: number;
  messages: number;
  skipped: TranscriptMigrationSkip[];
};

export type TranscriptMigrationResult = {
  threads: ImportedTranscriptRow[];
  report: TranscriptMigrationReport;
};

const MAX_THREAD_ID = 200;
const MAX_TITLE = 200;
const DEFAULT_TITLE = "Imported conversation";

function describeId(value: unknown): string {
  return typeof value === "string" && value ? value : "<unknown>";
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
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

function transcriptIdOf(legacyId: string): string {
  return `legacy-transcript-${legacyId}`.slice(0, MAX_THREAD_ID);
}

/** The title of a legacy transcript: its own, else its first user message, else the default. */
function titleOf(transcript: LegacyTranscript): string | null {
  const own = transcript.title;
  if (own !== undefined && own !== null) {
    if (typeof own !== "string") return null;
    const trimmed = own.trim();
    if (trimmed.length > MAX_TITLE) return null;
    if (trimmed !== "") return trimmed;
  }
  const messages = Array.isArray(transcript.messages)
    ? (transcript.messages as LegacyTranscriptMessage[])
    : [];
  const firstUser = messages.find((message) => message?.role === "user");
  if (firstUser) {
    const content = firstUser.content;
    if (typeof content === "string" && content.trim() !== "") {
      return content.trim().slice(0, MAX_TITLE);
    }
  }
  return DEFAULT_TITLE;
}

function learningContainerOf(
  value: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, value: null };
  }
  if (typeof value !== "string" || !isLearningContainerId(value))
    return { ok: false };
  return { ok: true, value };
}

function messageCount(transcript: LegacyTranscript): number {
  return Array.isArray(transcript.messages) ? transcript.messages.length : 0;
}

/**
 * Map legacy Intelligence transcripts onto `threads` rows. Throws `Error` on a malformed envelope;
 * per-record problems skip that record and land in `report.skipped`.
 */
export function importTranscripts(
  input: TranscriptMigrationInput,
  options: TranscriptMigrationOptions = {},
): TranscriptMigrationResult {
  const now = options.now ?? new Date();
  const transcripts = Array.isArray(input) ? input : input?.transcripts;
  if (transcripts !== undefined && !Array.isArray(transcripts)) {
    throw new Error(
      'transcript-import: input must be an array of transcripts or an object with a "transcripts" array.',
    );
  }

  const threads: ImportedTranscriptRow[] = [];
  const skipped: TranscriptMigrationSkip[] = [];
  let messages = 0;
  const seen = new Set<string>();

  for (const transcript of transcripts ?? []) {
    if (typeof transcript !== "object" || transcript === null) {
      skipped.push({
        legacyId: "<unknown>",
        reason: "record is not an object",
      });
      continue;
    }
    const rawId =
      nonEmptyString(transcript.threadId) ?? nonEmptyString(transcript.id);
    const legacyId = describeId(transcript.threadId ?? transcript.id);
    if (!rawId) {
      skipped.push({ legacyId, reason: "threadId must be a non-empty string" });
      continue;
    }
    const owner =
      nonEmptyString(transcript.userId) ??
      nonEmptyString(transcript.owner) ??
      nonEmptyString(transcript.ownerId);
    if (!owner) {
      skipped.push({
        legacyId,
        reason:
          "userId/owner must be a non-empty string; it becomes owner_user_id",
      });
      continue;
    }
    const agentId =
      transcript.agentId === undefined || transcript.agentId === null
        ? null
        : nonEmptyString(transcript.agentId);
    if (
      transcript.agentId !== undefined &&
      transcript.agentId !== null &&
      !agentId
    ) {
      skipped.push({
        legacyId,
        reason: "agentId must be a non-empty string when present",
      });
      continue;
    }
    const channelId =
      transcript.channelId === undefined || transcript.channelId === null
        ? null
        : nonEmptyString(transcript.channelId);
    if (
      transcript.channelId !== undefined &&
      transcript.channelId !== null &&
      !channelId
    ) {
      skipped.push({
        legacyId,
        reason: "channelId must be a non-empty string when present",
      });
      continue;
    }
    const title = titleOf(transcript);
    if (title === null) {
      skipped.push({
        legacyId,
        reason: `title must be text of at most ${MAX_TITLE} characters`,
      });
      continue;
    }
    const learning = learningContainerOf(transcript.learningContainerId);
    if (!learning.ok) {
      skipped.push({
        legacyId,
        reason:
          "learningContainerId must be a lowercase-hyphen id of at most 64 characters",
      });
      continue;
    }
    const createdAt = toTimestamp(transcript.createdAt, now);
    if (!createdAt) {
      skipped.push({
        legacyId,
        reason: "createdAt must be epoch-ms or an ISO timestamp",
      });
      continue;
    }
    const updatedAt = toTimestamp(transcript.updatedAt, createdAt);
    if (!updatedAt) {
      skipped.push({
        legacyId,
        reason: "updatedAt must be epoch-ms or an ISO timestamp",
      });
      continue;
    }
    const row: ImportedTranscriptRow = {
      threadId: transcriptIdOf(rawId),
      channelId,
      agentId,
      ownerUserId: owner,
      title,
      learningContainerId: learning.value,
      source: "legacy",
      createdAt,
      updatedAt,
    };
    // A duplicate id inside one export is the same conversation seen twice: one row.
    if (seen.has(row.threadId)) continue;
    seen.add(row.threadId);
    threads.push(row);
    messages += messageCount(transcript);
  }

  return {
    threads,
    report: { imported: threads.length, messages, skipped },
  };
}
