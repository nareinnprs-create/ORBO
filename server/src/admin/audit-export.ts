/**
 * Audit trail CSV export (Wave 4: audit export/date/actor filters).
 *
 * The audit page's Export button links to `/api/admin/audit-events?…&format=csv`; the JSON
 * reader already understands `from`, `to`, `actorUserId`, `eventType` and friends, so the
 * export is the same query walked page by page. Every cell is CSV-quoted, and a cell that
 * would be read as a formula by a spreadsheet (`= + - @` prefix) is prefixed with an
 * apostrophe so a crafted payload cannot become a formula in an auditor's Excel.
 */
import type { AuditEvent, AuditReader } from "../audit";
import { AuditQueryError, auditQueryFromUrl } from "../audit";

export const MAX_EXPORT_EVENTS = 10_000;

export class AuditExportTooLargeError extends Error {
  constructor() {
    super(
      `The export would exceed ${MAX_EXPORT_EVENTS} events. Narrow the date or actor filter.`,
    );
    this.name = "AuditExportTooLargeError";
  }
}

/** One CSV cell: quoted, embedded quotes doubled, formula prefixes neutralised. */
export function csvCell(value: unknown): string {
  let text =
    value === null || value === undefined
      ? ""
      : typeof value === "string"
        ? value
        : typeof value === "object"
          ? JSON.stringify(value)
          : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

const COLUMNS = [
  "id",
  "createdAt",
  "eventType",
  "targetType",
  "targetId",
  "actorUserId",
  "initiatorKind",
  "initiatorId",
  "payload",
] as const;

function rowOf(event: AuditEvent): string {
  return COLUMNS.map((column) =>
    csvCell(
      column === "payload"
        ? event.payload
        : (event[column] as string | null | undefined),
    ),
  ).join(",");
}

/**
 * Walk the trail for the given query URL and return one CSV document (header + rows).
 * The query's `limit` is ignored: an export carries every matching event up to the cap.
 */
export async function exportAuditCsv(
  reader: AuditReader,
  url: URL,
): Promise<string> {
  const parsed = auditQueryFromUrl(url);
  const pageSize = 100;
  const lines: string[] = [COLUMNS.join(",")];
  let cursor: string | undefined;
  let count = 0;
  for (;;) {
    const page = await reader.list({
      ...parsed,
      cursor,
      limit: pageSize,
    });
    for (const event of page.events) {
      lines.push(rowOf(event));
      count += 1;
      if (count > MAX_EXPORT_EVENTS) throw new AuditExportTooLargeError();
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return `${lines.join("\r\n")}\r\n`;
}

export { AuditQueryError };
