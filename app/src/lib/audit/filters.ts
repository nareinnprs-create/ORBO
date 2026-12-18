import { DID_NOT_HAPPEN_EVENT_TYPES, REFUSED_EVENT_TYPES } from "./outcome";

/** One saved view: the query string the server's `/api/admin/audit-events` understands. */
export type AuditView = { label: string; search: string };

const eventType = (types: readonly string[]) => `?eventType=${types.join(",")}`;

/**
 * The saved views, built from the same lists the row label and colour are decided by
 * (`./outcome`), so a refusal added there is in the "Blocked" view without a second edit here.
 */
export const AUDIT_VIEWS: readonly AuditView[] = [
  { label: "Everything", search: "" },
  { label: "Computer actions", search: "?eventType=computer.action_allowed" },
  { label: "Blocked", search: eventType(REFUSED_EVENT_TYPES) },
  { label: "Did not happen", search: eventType(DID_NOT_HAPPEN_EVENT_TYPES) },
  {
    label: "Nobody watching",
    search: "?initiatorKind=routine,handoff,responsibility,memory",
  },
];

/** What the filter bar adds on top of a saved view. */
export type AuditFilters = {
  /** `YYYY-MM-DD` from a date input, or empty. */
  from: string;
  /** `YYYY-MM-DD` from a date input, or empty. */
  to: string;
  actorUserId: string;
};

export const EMPTY_FILTERS: AuditFilters = {
  from: "",
  to: "",
  actorUserId: "",
};

/**
 * The query string for a view plus the date and actor filters.
 *
 * The saved view's own query is kept as-is and the extra parameters are appended, so a view that
 * already narrows `eventType` or `initiatorKind` stays narrowed. Dates are widened to whole UTC
 * days: `from` is the start of that day, `to` the start of the next, because the server compares
 * `created_at > from` and `created_at < to` — passing the raw `to` date would silently drop every
 * event on the day the person picked. `to` before `from` is dropped rather than sent, since the
 * server would answer with an empty page nobody asked for.
 */
export function auditQuery(viewSearch: string, filters: AuditFilters): string {
  const params = new URLSearchParams(
    viewSearch.startsWith("?") ? viewSearch.slice(1) : viewSearch,
  );
  const from = filters.from.trim();
  const to = filters.to.trim();
  if (from && (!to || from <= to)) {
    const start = new Date(`${from}T00:00:00.000Z`);
    if (!Number.isNaN(start.getTime())) params.set("from", start.toISOString());
  }
  if (to && (!from || to >= from)) {
    const end = new Date(`${to}T00:00:00.000Z`);
    if (!Number.isNaN(end.getTime())) {
      end.setUTCDate(end.getUTCDate() + 1);
      params.set("to", end.toISOString());
    }
  }
  const actor = filters.actorUserId.trim();
  if (actor) params.set("actorUserId", actor);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** The one-line sentence for the export button: which filters the file will carry. */
export function auditFilterSummary(filters: AuditFilters): string {
  const parts = [
    filters.from ? `from ${filters.from}` : "",
    filters.to ? `to ${filters.to}` : "",
    filters.actorUserId.trim() ? `actor ${filters.actorUserId.trim()}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "no date or actor filter";
}
