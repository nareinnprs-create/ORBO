/**
 * Legacy `AgentNotification` → `notifications` one-shot ETL (fixture-based, pure) — TD-08.
 *
 * Absorbs the OpenMuse `notifications` kind (`taskId`, `title`, `body`, `read`) into the
 * superset `notifications` table per 01 §6. Pure function over JSON: no database reads
 * or writes. The caller inserts the returned rows and records the report.
 *
 * Mapping decisions (01 §6 + notifications.ts header + TD-08):
 * - `id` → `legacy-<id>` (capped at 200 chars), so an imported alert can never collide
 *   with a monitor dedup key (`monitor:<id>:<seq>:<hash>`) or with another import.
 * - `owner` → `ownerUserId`; must be a non-empty string.
 * - `title` → verbatim, 1..200 characters; `body` → verbatim, ≤ 4000 characters. A row
 *   missing either is skipped, not repaired.
 * - `read` → boolean; absent falls to the column's own default `false`. A legacy int
 *   0/1 is accepted the way the legacy records export carries it.
 * - `taskId` → `taskId` ONLY when `options.taskIds` maps it to a unified task id. The
 *   legacy `AgentTask` it named has no row in the `tasks` ledger, and the column is a
 *   foreign key: an unmapped legacy id is dropped to null rather than breaking the FK.
 * - `createdAt` → epoch-ms, ISO string, or absent → `now` option (or import time).
 */

export type LegacyNotificationInput = {
  id: unknown;
  owner: unknown;
  taskId?: unknown;
  title: unknown;
  body: unknown;
  read?: unknown;
  createdAt?: unknown;
  [key: string]: unknown;
};

export type NotificationImportInput =
  | { notifications: LegacyNotificationInput[] }
  | LegacyNotificationInput[];

export type NotificationImportOptions = {
  /** Legacy AgentTask id → unified `tasks.id`. Unmapped ids drop to null (FK). */
  taskIds?: ReadonlyMap<string, string> | Record<string, string>;
  /** Clock for rows without a legacy timestamp; tests inject one. */
  now?: Date;
};

export type ImportedNotificationRow = {
  id: string;
  ownerUserId: string;
  taskId: string | null;
  title: string;
  body: string;
  read: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type NotificationImportSkip = {
  legacyId: string;
  reason: string;
};

export type NotificationImportReport = {
  imported: number;
  skipped: NotificationImportSkip[];
};

export type NotificationImportResult = {
  notifications: ImportedNotificationRow[];
  report: NotificationImportReport;
};

const MAX_ID = 200;
const MAX_TITLE = 200;
const MAX_BODY = 4000;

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

function toRead(value: unknown): boolean | "invalid" {
  if (value === undefined || value === null) return false;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return "invalid";
}

function mappedTaskId(
  legacyTaskId: unknown,
  map: NotificationImportOptions["taskIds"],
): string | null {
  if (typeof legacyTaskId !== "string" || legacyTaskId.trim() === "") {
    return null;
  }
  if (!map) return null;
  if (map instanceof Map) return map.get(legacyTaskId) ?? null;
  return (map as Record<string, string>)[legacyTaskId] ?? null;
}

/**
 * Map legacy AgentNotification JSON onto `notifications` rows. Throws `Error` on a
 * malformed envelope; per-record problems skip that record and land in
 * `report.skipped` — never truncated, never repaired.
 */
export function importNotifications(
  input: NotificationImportInput,
  options: NotificationImportOptions = {},
): NotificationImportResult {
  const now = options.now ?? new Date();
  const records = Array.isArray(input) ? input : input?.notifications;
  if (!Array.isArray(records)) {
    throw new Error(
      'notification-import: input must be a record array or an object with a "notifications" array.',
    );
  }

  const notifications: ImportedNotificationRow[] = [];
  const skipped: NotificationImportSkip[] = [];
  const seen = new Set<string>();

  for (const record of records) {
    if (typeof record !== "object" || record === null) {
      skipped.push({
        legacyId: "<unknown>",
        reason: "record is not an object",
      });
      continue;
    }
    const legacyId = describeId(record.id);
    if (typeof record.id !== "string" || record.id.trim() === "") {
      skipped.push({ legacyId, reason: "id must be a non-empty string" });
      continue;
    }
    const id = `legacy-${record.id}`.slice(0, MAX_ID);
    if (seen.has(id)) continue;

    if (typeof record.owner !== "string" || record.owner.trim() === "") {
      skipped.push({
        legacyId,
        reason: "owner must be a non-empty string; it becomes owner_user_id",
      });
      continue;
    }
    if (
      typeof record.title !== "string" ||
      record.title.trim() === "" ||
      record.title.length > MAX_TITLE
    ) {
      skipped.push({
        legacyId,
        reason: `title must be text between 1 and ${MAX_TITLE} characters`,
      });
      continue;
    }
    if (
      typeof record.body !== "string" ||
      record.body.trim() === "" ||
      record.body.length > MAX_BODY
    ) {
      skipped.push({
        legacyId,
        reason: `body must be text between 1 and ${MAX_BODY} characters`,
      });
      continue;
    }
    const read = toRead(record.read);
    if (read === "invalid") {
      skipped.push({
        legacyId,
        reason: "read must be boolean or 0/1 when present",
      });
      continue;
    }
    const createdAt = toTimestamp(record.createdAt, now);
    if (!createdAt) {
      skipped.push({
        legacyId,
        reason: "createdAt must be epoch-ms or an ISO timestamp",
      });
      continue;
    }

    seen.add(id);
    notifications.push({
      id,
      ownerUserId: record.owner,
      taskId: mappedTaskId(record.taskId, options.taskIds),
      title: record.title,
      body: record.body,
      read,
      createdAt,
      updatedAt: createdAt,
    });
  }

  return {
    notifications,
    report: { imported: notifications.length, skipped },
  };
}
