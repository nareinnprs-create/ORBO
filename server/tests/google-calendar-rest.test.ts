import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { accessFor } from "../src/plugins/access";
import { catalogueEntry, classifyTool } from "../src/plugins/catalogue";
import { callTool, listTools } from "../src/plugins/google-calendar-rest";
import type { McpTool } from "../src/plugins/mcp";
import { transportFor } from "../src/plugins/transport";

/**
 * The Google Calendar REST adapter, asserted without Google.
 *
 * `fetch` is replaced rather than a server started, because what is under test is the translation:
 * which URL a tool becomes, what validation refuses before any request, and that a token never
 * comes back out.
 */

const TOKEN = "ya29.test-calendar-token-0123456789";
const connection = {
  url: "https://www.googleapis.com/calendar/v3",
  token: TOKEN,
};

const realFetch = globalThis.fetch;
let escapedToNetwork: string[] = [];

beforeEach(() => {
  escapedToNetwork = [];
  globalThis.fetch = (async (input: string | URL): Promise<Response> => {
    escapedToNetwork.push(String(input));
    throw new Error(`unstubbed fetch escaped to the network: ${String(input)}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  expect(escapedToNetwork).toEqual([]);
});

type Call = {
  url: string;
  method: string;
  authorization: string | null;
  body: string | null;
};

function stubFetch(
  body: unknown,
  init: { status?: number; text?: string } = {},
) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL, options?: RequestInit) => {
    calls.push({
      url: String(input),
      method: options?.method ?? "GET",
      authorization: new Headers(options?.headers).get("authorization") ?? null,
      body: typeof options?.body === "string" ? options.body : null,
    });
    const payload = init.text ?? JSON.stringify(body);
    return new Response(payload, {
      status: init.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

function argsFor(tool: McpTool): Record<string, unknown> {
  const required: unknown[] = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required
    : [];
  const base: Record<string, unknown> = {
    eventId: "ev1",
    summary: "Standup",
    start: "2026-12-19T09:00:00Z",
    end: "2026-12-19T09:30:00Z",
  };
  return Object.fromEntries(
    required.map((name) => [String(name), base[String(name)] ?? "given"]),
  );
}

describe("the adapter is the transport the catalogue asks for", () => {
  test("the calendar entry resolves to this adapter, not to MCP", () => {
    const entry = catalogueEntry("calendar");
    expect(entry?.transport).toBe("google-calendar-rest");
    expect(
      transportFor(
        accessFor(
          {
            provenance: "first-party",
            url: "https://www.googleapis.com",
            authScheme: null,
          },
          entry,
        ).transport,
      ).callTool,
    ).toBe(callTool);
  });

  test("the entry asks for the person's own grant and names every write", () => {
    const entry = catalogueEntry("calendar");
    expect(entry?.auth.kind).toBe("user-oauth");
    if (entry?.auth.kind === "user-oauth") {
      expect(entry.auth.scopes).toEqual([
        "https://www.googleapis.com/auth/calendar.events",
      ]);
      expect(entry.auth.authorizationParams).toEqual({
        access_type: "offline",
        prompt: "consent",
      });
    }
    for (const name of entry?.writeTools ?? []) {
      expect(classifyTool(entry, name, true)).toBe("write");
    }
    expect(classifyTool(entry, "list_calendars", true)).toBe("read");
    expect(classifyTool(entry, "list_events", true)).toBe("read");
    expect(classifyTool(entry, "get_event", true)).toBe("read");
  });

  test("every advertised tool is one the dispatcher handles", async () => {
    const tools = await listTools(connection);
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const calls = stubFetch({ id: "x", items: [] });
      const result = await callTool(connection, tool.name, argsFor(tool));
      expect(calls.length).toBeGreaterThan(0);
      expect(result.isError).toBe(false);
    }
  });

  test("a tool the dispatcher does not implement is refused without a request", async () => {
    const calls = stubFetch({});
    const result = await callTool(connection, "delete_everything", {});
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("a call with no credential never leaves the process", () => {
  const withoutToken = { url: connection.url };

  test("every advertised tool refuses, and none of them requests anything", async () => {
    const tools = await listTools(withoutToken);
    for (const tool of tools) {
      const calls = stubFetch({});
      const result = await callTool(withoutToken, tool.name, argsFor(tool));
      expect(calls).toHaveLength(0);
      expect(result.isError).toBe(true);
    }
  });

  test("listing what the adapter offers asks nobody", async () => {
    expect(await listTools(withoutToken)).toEqual(await listTools(connection));
    expect(escapedToNetwork).toEqual([]);
  });
});

describe("calendars and listings", () => {
  test("list_calendars sends the caller's token", async () => {
    const calls = stubFetch({
      items: [
        {
          id: "primary",
          summary: "Work",
          timeZone: "Europe/London",
          accessRole: "owner",
          primary: true,
        },
      ],
    });
    const result = await callTool(connection, "list_calendars", {});
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Work (primary)");
    expect(result.text).toContain("Europe/London");
    expect(calls[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(new URL(calls[0]!.url).pathname).toBe("/calendar/v3/calendars");
  });

  test("list_events defaults to primary, orders by start time and asks for expanded instances", async () => {
    const calls = stubFetch({ items: [] });
    await callTool(connection, "list_events", {
      timeMin: "2026-12-19T00:00:00Z",
      timeMax: "2026-12-20T00:00:00Z",
    });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/calendar/v3/calendars/primary/events");
    expect(url.searchParams.get("singleEvents")).toBe("true");
    expect(url.searchParams.get("orderBy")).toBe("startTime");
    expect(url.searchParams.get("timeMin")).toBe("2026-12-19T00:00:00Z");
    expect(url.searchParams.get("timeMax")).toBe("2026-12-20T00:00:00Z");
  });

  test("an empty listing says so, and is not an error", async () => {
    stubFetch({ items: [] });
    const result = await callTool(connection, "list_events", {});
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Nothing was found");
  });

  test("an event is named with its title, range and id", async () => {
    stubFetch({
      items: [
        {
          id: "ev1",
          summary: "Standup",
          start: { dateTime: "2026-12-19T09:00:00Z" },
          end: { dateTime: "2026-12-19T09:30:00Z" },
          location: "Room 1",
        },
      ],
    });
    const result = await callTool(connection, "list_events", {});
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Standup");
    expect(result.text).toContain("Room 1");
    expect(result.text).toContain("id: ev1");
  });

  test("a calendar id with a traversal segment is refused before the network", async () => {
    const calls = stubFetch({ items: [] });
    const result = await callTool(connection, "list_events", {
      calendarId: "../users/me",
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("a range whose end is before its start is refused", async () => {
    const calls = stubFetch({ items: [] });
    const result = await callTool(connection, "list_events", {
      timeMin: "2026-12-20T00:00:00Z",
      timeMax: "2026-12-19T00:00:00Z",
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("event CRUD", () => {
  test("create_event posts a timed event with an offset and zone", async () => {
    const calls = stubFetch({ id: "ev1", summary: "Standup" });
    const result = await callTool(connection, "create_event", {
      summary: "Standup",
      start: "2026-12-19T09:00:00+00:00",
      end: "2026-12-19T09:30:00+00:00",
      timeZone: "Europe/London",
      attendees: ["alice@example.com"],
    });
    expect(result.isError).toBe(false);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toContain("/calendars/primary/events");
    const sent = JSON.parse(calls[0]!.body ?? "{}") as {
      start: { dateTime: string; timeZone: string };
      attendees: { email: string }[];
    };
    expect(sent.start.dateTime).toBe("2026-12-19T09:00:00+00:00");
    expect(sent.start.timeZone).toBe("Europe/London");
    expect(sent.attendees).toEqual([{ email: "alice@example.com" }]);
  });

  test("create_event accepts an all-day event with date-only values", async () => {
    const calls = stubFetch({ id: "ev2", summary: "Holiday" });
    const result = await callTool(connection, "create_event", {
      summary: "Holiday",
      start: "2026-12-24",
      end: "2026-12-27",
    });
    expect(result.isError).toBe(false);
    const sent = JSON.parse(calls[0]!.body ?? "{}") as {
      start: { date: string };
      end: { date: string };
    };
    expect(sent.start.date).toBe("2026-12-24");
    expect(sent.end.date).toBe("2026-12-27");
  });

  test("a timed event without an offset is refused", async () => {
    const calls = stubFetch({ id: "ev1" });
    const result = await callTool(connection, "create_event", {
      summary: "Standup",
      start: "2026-12-19T09:00:00",
      end: "2026-12-19T09:30:00",
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("mixing an all-day start with a timed end is refused", async () => {
    const calls = stubFetch({ id: "ev1" });
    const result = await callTool(connection, "create_event", {
      summary: "Standup",
      start: "2026-12-19",
      end: "2026-12-19T09:30:00Z",
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("update_event refuses a recurring instance before the PUT", async () => {
    const calls = stubFetch({
      id: "ev1",
      recurringEventId: "series-1",
      summary: "Standup",
    });
    const result = await callTool(connection, "update_event", {
      eventId: "ev1",
      summary: "Changed",
      start: "2026-12-19T09:00:00Z",
      end: "2026-12-19T09:30:00Z",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("recurring series");
    // One read, no write.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
  });

  test("update_event puts the full event body", async () => {
    let served = 0;
    const calls: Call[] = [];
    globalThis.fetch = (async (input: string | URL, options?: RequestInit) => {
      served += 1;
      calls.push({
        url: String(input),
        method: options?.method ?? "GET",
        authorization: null,
        body: typeof options?.body === "string" ? options.body : null,
      });
      return new Response(
        JSON.stringify(
          served === 1
            ? { id: "ev1", summary: "Standup" }
            : { id: "ev1", summary: "Changed" },
        ),
        { headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await callTool(connection, "update_event", {
      eventId: "ev1",
      summary: "Changed",
      start: "2026-12-19T09:00:00Z",
      end: "2026-12-19T09:30:00Z",
    });
    expect(result.isError).toBe(false);
    expect(calls[1]!.method).toBe("PUT");
    expect(calls[1]!.url).toContain("/calendars/primary/events/ev1");
  });

  test("delete_event deletes a single event", async () => {
    let served = 0;
    const calls: Call[] = [];
    globalThis.fetch = (async (input: string | URL, options?: RequestInit) => {
      served += 1;
      calls.push({
        url: String(input),
        method: options?.method ?? "GET",
        authorization: null,
        body: null,
      });
      return served === 1
        ? new Response(JSON.stringify({ id: "ev1", summary: "Standup" }), {
            headers: { "content-type": "application/json" },
          })
        : new Response(null, { status: 204 });
    }) as typeof fetch;

    const result = await callTool(connection, "delete_event", {
      eventId: "ev1",
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("deleted");
    expect(calls[1]!.method).toBe("DELETE");
  });
});

describe("refusals and token redaction", () => {
  test("Google's own refusal is passed through, with the token stripped", async () => {
    stubFetch(
      {},
      {
        status: 403,
        text: JSON.stringify({
          error: {
            message: `Insufficient permission for ${TOKEN}`,
          },
        }),
      },
    );
    const result = await callTool(connection, "list_calendars", {});
    expect(result.isError).toBe(true);
    expect(result.text).toContain("403");
    expect(result.text).toContain("Insufficient permission");
    expect(result.text).not.toContain(TOKEN);
  });

  test("a transport failure that quotes the token is redacted", async () => {
    globalThis.fetch = (async () => {
      throw new Error(`socket closed while sending ${TOKEN}`);
    }) as unknown as typeof fetch;
    const result = await callTool(connection, "list_calendars", {});
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain(TOKEN);
  });

  test("a non-JSON 200 is an error, not a crash quoting the body", async () => {
    stubFetch(null, { status: 200, text: `<html>${TOKEN}</html>` });
    const result = await callTool(connection, "list_calendars", {});
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain(TOKEN);
  });
});
