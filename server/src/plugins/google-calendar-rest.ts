import {
  asResult,
  failure,
  type GoogleConnection,
  googleRequest,
  readJson,
  redactToken,
  stringArg,
} from "./google-rest";
import type { McpCallResult, McpTool } from "./mcp";

/**
 * Google Calendar, reached over its ordinary REST API as a governed connector.
 *
 * SAME CONTRACT AS DRIVE. This implements `listTools` and `callTool`, so {@link ./transport}
 * resolves it for the `google-calendar-rest` kind and every gate — per-tool grants, the policy
 * engine, the approval gate for writes, the audit trail and the per-person OAuth credential — is
 * the one the store already applies to every connector. Nothing here decides whether a call is
 * permitted.
 *
 * TOOL NAMES. Google's Calendar MCP server is in preview; the names below are this deployment's
 * reviewed contract and the catalogue's `writeTools` list names every write among them, so a grant
 * and a boundary written against them keep their meaning if the transport is swapped later.
 *
 * EVENTS. The event CRUD tools act on the `primary` calendar. A caller naming another calendar
 * gets that calendar; the id is validated as a calendar id (no path traversal) before it becomes a
 * path segment. Recurring instances are refused on update and delete: editing one occurrence is a
 * Calendar UI operation, not something to guess at through an API that would change the series.
 */

const SERVICE = "Google Calendar";

/** The base path of the Calendar API; the catalogue entry's path is `/calendar/v3`. */
const API = "/calendars";

const TOOLS: readonly McpTool[] = Object.freeze([
  {
    name: "list_calendars",
    description:
      "List the calendars the connected Google account can see, with each calendar's id, name, time zone and access role.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_events",
    description:
      "List events on a calendar within a time range, in start-time order. Returns each event's id, title, start, end, location and attendees.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: {
          type: "string",
          description: "The calendar's id. Defaults to `primary`.",
        },
        timeMin: {
          type: "string",
          description:
            "The start of the range, as an RFC 3339 timestamp with an offset.",
        },
        timeMax: {
          type: "string",
          description:
            "The end of the range, as an RFC 3339 timestamp with an offset.",
        },
        maxResults: {
          type: "number",
          description: "How many events to return, up to 25.",
        },
      },
    },
  },
  {
    name: "get_event",
    description: "Read one event on a calendar by its id.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: { type: "string", description: "Defaults to `primary`." },
        eventId: { type: "string", description: "The event's id." },
      },
      required: ["eventId"],
    },
  },
  {
    name: "create_event",
    description:
      "Create an event on a calendar. A timed event needs RFC 3339 start and end timestamps with offsets; an all-day event needs date-only start and end values.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: { type: "string", description: "Defaults to `primary`." },
        summary: { type: "string", description: "The event title." },
        description: { type: "string" },
        location: { type: "string" },
        start: {
          type: "string",
          description:
            "RFC 3339 timestamp with offset, or YYYY-MM-DD for an all-day event.",
        },
        end: {
          type: "string",
          description:
            "RFC 3339 timestamp with offset, or YYYY-MM-DD for an all-day event.",
        },
        timeZone: {
          type: "string",
          description: "An IANA time zone, such as Europe/London.",
        },
        attendees: {
          type: "array",
          items: { type: "string" },
          description: "Attendee email addresses.",
        },
      },
      required: ["summary", "start", "end"],
    },
  },
  {
    name: "update_event",
    description:
      "Replace an existing event on a calendar by its id. This changes the event for everyone invited.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: { type: "string", description: "Defaults to `primary`." },
        eventId: { type: "string", description: "The event's id." },
        summary: { type: "string" },
        description: { type: "string" },
        location: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        timeZone: { type: "string" },
        attendees: { type: "array", items: { type: "string" } },
      },
      required: ["eventId", "summary", "start", "end"],
    },
  },
  {
    name: "delete_event",
    description: "Delete an event on a calendar by its id.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: { type: "string", description: "Defaults to `primary`." },
        eventId: { type: "string", description: "The event's id." },
      },
      required: ["eventId"],
    },
  },
]);

export const listNeedsCredential = false;

/** The same list for everybody, because this adapter's capability is this code rather than a server. */
export async function listTools(
  _connection: GoogleConnection,
): Promise<McpTool[]> {
  return TOOLS.map((tool) => ({ ...tool }));
}

type EventDateTime = { date?: string; dateTime?: string; timeZone?: string };
type CalendarEvent = {
  id?: string;
  summary?: string;
  description?: string;
  location?: string;
  status?: string;
  start?: EventDateTime;
  end?: EventDateTime;
  attendees?: { email?: string }[];
  htmlLink?: string;
  recurringEventId?: string;
};
type CalendarListEntry = {
  id?: string;
  summary?: string;
  summaryOverride?: string;
  timeZone?: string;
  accessRole?: string;
  primary?: boolean;
};

const PAGE_SIZE = 25;

/** A calendar id may not be empty, too long, control-laden, or a traversal segment. */
function calendarIdOf(
  args: Record<string, unknown>,
): string | { refusal: string } {
  const raw = stringArg(args, "calendarId") ?? "primary";
  if (
    raw.length === 0 ||
    raw.length > 1024 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters in a calendar id is the rule.
    /[\u0000-\u001f\u007f]/.test(raw) ||
    raw === "." ||
    raw === ".." ||
    // A path segment the API resolves rather than a calendar id: `..` or a slash in a decoded
    // segment would let the id walk out of `/calendars/<id>/events`.
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.split("/").includes("..")
  ) {
    return { refusal: "Invalid Google calendar ID." };
  }
  return raw;
}

const EVENT_ID = /^[A-Za-z0-9_-]+$/;

function eventIdOf(args: Record<string, unknown>): string | null {
  const value = stringArg(args, "eventId");
  return value && EVENT_ID.test(value) ? value : null;
}

function calendarPath(calendarId: string): string {
  return `${API}/${encodeURIComponent(calendarId)}/events`;
}

const ALL_DAY = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_DATETIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Whether an ISO timestamp names a real calendar date and time. */
function validTimestamp(value: string): boolean {
  const match = OFFSET_DATETIME.exec(value);
  if (!match) return false;
  return !Number.isNaN(Date.parse(value));
}

function validDate(value: string): boolean {
  if (!ALL_DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

type EventInput = {
  summary: string;
  description?: string;
  location?: string;
  start: EventDateTime;
  end: EventDateTime;
  attendees?: { email: string }[];
};

/**
 * Read and validate an event body from tool arguments.
 *
 * Timed and all-day shapes do not mix: a timed event needs an offset datetime and an optional IANA
 * zone, an all-day event needs date-only values. End must be after start. Refusals name the rule,
 * not the value.
 */
function readEvent(
  args: Record<string, unknown>,
): EventInput | { refusal: string } {
  const summary = stringArg(args, "summary");
  if (!summary) return { refusal: "An event needs a title in `summary`." };
  const startRaw = stringArg(args, "start");
  const endRaw = stringArg(args, "end");
  if (!startRaw || !endRaw) {
    return { refusal: "An event needs a `start` and an `end`." };
  }
  const startIsDate = validDate(startRaw);
  const endIsDate = validDate(endRaw);
  const startIsTime = validTimestamp(startRaw);
  const endIsTime = validTimestamp(endRaw);
  if (!startIsDate && !startIsTime) {
    return {
      refusal:
        "`start` must be an RFC 3339 timestamp with an offset, or YYYY-MM-DD for an all-day event.",
    };
  }
  if (!endIsDate && !endIsTime) {
    return {
      refusal:
        "`end` must be an RFC 3339 timestamp with an offset, or YYYY-MM-DD for an all-day event.",
    };
  }
  if (startIsDate !== endIsDate) {
    return {
      refusal:
        "An event is either all-day (date-only start and end) or timed (timestamp start and end), not both.",
    };
  }
  if (startIsDate && endIsDate) {
    if (endRaw <= startRaw) {
      return {
        refusal: "An all-day event's end date must be after its start date.",
      };
    }
  } else if (Date.parse(endRaw) <= Date.parse(startRaw)) {
    return { refusal: "An event's end must be after its start." };
  }

  const timeZone = stringArg(args, "timeZone");
  if (timeZone && !validTimeZone(timeZone)) {
    return { refusal: "`timeZone` must be an IANA time zone name." };
  }
  if (timeZone && startIsDate) {
    return {
      refusal: "A time zone applies to a timed event, not an all-day one.",
    };
  }

  const description = stringArg(args, "description") ?? undefined;
  const location = stringArg(args, "location") ?? undefined;
  const attendees = Array.isArray(args.attendees)
    ? args.attendees
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
        .map((email) => ({ email }))
    : undefined;

  return {
    summary,
    ...(description ? { description } : {}),
    ...(location ? { location } : {}),
    start: startIsDate
      ? { date: startRaw }
      : { dateTime: startRaw, ...(timeZone ? { timeZone } : {}) },
    end: endIsDate
      ? { date: endRaw }
      : { dateTime: endRaw, ...(timeZone ? { timeZone } : {}) },
    ...(attendees && attendees.length > 0 ? { attendees } : {}),
  };
}

function when(value: EventDateTime | undefined): string {
  if (!value) return "(unspecified)";
  return value.date ?? value.dateTime ?? "(unspecified)";
}

function eventLine(event: CalendarEvent): string {
  const parts = [
    `[${event.summary || "(no title)"}]`,
    `${when(event.start)} → ${when(event.end)}`,
    event.location ? `at ${event.location}` : null,
    event.id ? `id: ${event.id}` : null,
  ].filter(Boolean);
  return `- ${parts.join(" · ")}`;
}

function eventDetail(event: CalendarEvent): string {
  const lines = [
    event.summary || "(no title)",
    `When: ${when(event.start)} → ${when(event.end)}`,
  ];
  if (event.location) lines.push(`Where: ${event.location}`);
  if (event.attendees?.length) {
    lines.push(
      `Attendees: ${event.attendees.map((a) => a.email ?? "(unknown)").join(", ")}`,
    );
  }
  if (event.description) lines.push("", event.description);
  if (event.id) lines.push("", `id: ${event.id}`);
  if (event.htmlLink) lines.push(`link: ${event.htmlLink}`);
  return lines.join("\n");
}

const isRecurring = (event: CalendarEvent): boolean =>
  typeof event.recurringEventId === "string" && event.recurringEventId !== "";

/**
 * Call one tool.
 *
 * Whether the call was permitted is decided before this module, exactly as it is for Drive. An
 * unknown tool is refused here rather than guessed at: a name that reaches this point and is not
 * in {@link TOOLS} means the stored tool list and this code have diverged.
 */
export async function callTool(
  connection: GoogleConnection,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpCallResult> {
  const token = connection.token;

  if (toolName === "list_calendars") {
    const result = await googleRequest(connection, SERVICE, `${API}`, {
      query: { maxResults: String(PAGE_SIZE), minAccessRole: "reader" },
    });
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<{ items?: CalendarListEntry[] }>(
      result.response,
      token,
      SERVICE,
    );
    if (!body.ok) return failure(body.message, token);
    const items = body.value.items ?? [];
    const lines = items.map((entry) => {
      const name = entry.summaryOverride ?? entry.summary ?? "(unnamed)";
      const parts = [
        `[${name}${entry.primary ? " (primary)" : ""}]`,
        entry.id ? `id: ${entry.id}` : null,
        entry.timeZone ? `time zone ${entry.timeZone}` : null,
        entry.accessRole ? entry.accessRole : null,
      ].filter(Boolean);
      return `- ${parts.join(" · ")}`;
    });
    return asResult(lines.join("\n"), token);
  }

  if (toolName === "list_events") {
    const calendarId = calendarIdOf(args);
    if (typeof calendarId !== "string")
      return failure(calendarId.refusal, token);
    const timeMin = stringArg(args, "timeMin");
    const timeMax = stringArg(args, "timeMax");
    if (timeMin && !validTimestamp(timeMin)) {
      return failure(
        "`timeMin` must be an RFC 3339 timestamp with an offset.",
        token,
      );
    }
    if (timeMax && !validTimestamp(timeMax)) {
      return failure(
        "`timeMax` must be an RFC 3339 timestamp with an offset.",
        token,
      );
    }
    if (timeMin && timeMax && Date.parse(timeMax) <= Date.parse(timeMin)) {
      return failure("`timeMax` must be after `timeMin`.", token);
    }
    const maxResults = Math.min(
      Math.max(Number(args.maxResults) || PAGE_SIZE, 1),
      PAGE_SIZE,
    );
    const result = await googleRequest(
      connection,
      SERVICE,
      calendarPath(calendarId),
      {
        query: {
          maxResults: String(maxResults),
          singleEvents: "true",
          orderBy: "startTime",
          ...(timeMin ? { timeMin } : {}),
          ...(timeMax ? { timeMax } : {}),
        },
      },
    );
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<{ items?: CalendarEvent[] }>(
      result.response,
      token,
      SERVICE,
    );
    if (!body.ok) return failure(body.message, token);
    return asResult((body.value.items ?? []).map(eventLine).join("\n"), token);
  }

  if (toolName === "get_event") {
    const calendarId = calendarIdOf(args);
    if (typeof calendarId !== "string")
      return failure(calendarId.refusal, token);
    const eventId = eventIdOf(args);
    if (!eventId)
      return failure("An event id is needed to read an event.", token);
    const result = await googleRequest(
      connection,
      SERVICE,
      `${calendarPath(calendarId)}/${eventId}`,
    );
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<CalendarEvent>(result.response, token, SERVICE);
    if (!body.ok) return failure(body.message, token);
    return asResult(eventDetail(body.value), token);
  }

  if (toolName === "create_event") {
    const calendarId = calendarIdOf(args);
    if (typeof calendarId !== "string")
      return failure(calendarId.refusal, token);
    const event = readEvent(args);
    if ("refusal" in event) return failure(event.refusal, token);
    const result = await googleRequest(
      connection,
      SERVICE,
      calendarPath(calendarId),
      {
        method: "POST",
        body: event,
      },
    );
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<CalendarEvent>(result.response, token, SERVICE);
    if (!body.ok) return failure(body.message, token);
    return asResult(
      `Event created${body.value.id ? ` (id: ${body.value.id})` : ""}: ${eventLine(body.value)}`,
      token,
    );
  }

  if (toolName === "update_event") {
    const calendarId = calendarIdOf(args);
    if (typeof calendarId !== "string")
      return failure(calendarId.refusal, token);
    const eventId = eventIdOf(args);
    if (!eventId)
      return failure("An event id is needed to update an event.", token);
    const event = readEvent(args);
    if ("refusal" in event) return failure(event.refusal, token);

    /*
     * Re-read first: a recurring instance cannot be edited through the series endpoint, and
     * refusing it before the PUT says so rather than letting Calendar answer with a generic error.
     */
    const existing = await googleRequest(
      connection,
      SERVICE,
      `${calendarPath(calendarId)}/${eventId}`,
    );
    if (!existing.ok) return failure(existing.message, token);
    const current = await readJson<CalendarEvent>(
      existing.response,
      token,
      SERVICE,
    );
    if (!current.ok) return failure(current.message, token);
    if (isRecurring(current.value)) {
      return failure(
        "This event is one instance of a recurring series, which cannot be edited through this connector. Open it in Google Calendar instead.",
        token,
      );
    }

    const result = await googleRequest(
      connection,
      SERVICE,
      `${calendarPath(calendarId)}/${eventId}`,
      { method: "PUT", body: event },
    );
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<CalendarEvent>(result.response, token, SERVICE);
    if (!body.ok) return failure(body.message, token);
    return asResult(`Event updated: ${eventLine(body.value)}`, token);
  }

  if (toolName === "delete_event") {
    const calendarId = calendarIdOf(args);
    if (typeof calendarId !== "string")
      return failure(calendarId.refusal, token);
    const eventId = eventIdOf(args);
    if (!eventId)
      return failure("An event id is needed to delete an event.", token);

    const existing = await googleRequest(
      connection,
      SERVICE,
      `${calendarPath(calendarId)}/${eventId}`,
    );
    if (!existing.ok) return failure(existing.message, token);
    const current = await readJson<CalendarEvent>(
      existing.response,
      token,
      SERVICE,
    );
    if (!current.ok) return failure(current.message, token);
    if (isRecurring(current.value)) {
      return failure(
        "This event is one instance of a recurring series, which cannot be deleted through this connector. Open it in Google Calendar instead.",
        token,
      );
    }

    const result = await googleRequest(
      connection,
      SERVICE,
      `${calendarPath(calendarId)}/${eventId}`,
      { method: "DELETE" },
    );
    if (!result.ok) return failure(result.message, token);
    return asResult(`Event ${eventId} deleted.`, token);
  }

  return failure(
    `${redactToken(toolName, token)} is not a tool this connector implements. The stored tool list is out of date; refresh it on the Plugins page.`,
    token,
  );
}
