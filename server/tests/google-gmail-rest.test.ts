import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { accessFor } from "../src/plugins/access";
import { catalogueEntry, classifyTool } from "../src/plugins/catalogue";
import { callTool, listTools } from "../src/plugins/google-gmail-rest";
import type { McpTool } from "../src/plugins/mcp";
import { transportFor } from "../src/plugins/transport";

/**
 * The Gmail REST adapter, asserted without Google.
 *
 * `fetch` is replaced rather than a server started, because what is under test is the translation:
 * which URL a tool becomes, what a refusal reads as, and that a token never comes back out. None of
 * that needs a network.
 */

const TOKEN = "ya29.test-access-token-0123456789";
const connection = {
  url: "https://gmail.googleapis.com/gmail/v1",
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
    threadId: "t1",
    draftId: "d1",
    to: ["a@example.com"],
    subject: "Hello",
    body: "Body",
  };
  return Object.fromEntries(
    required.map((name) => [String(name), base[String(name)] ?? "given"]),
  );
}

describe("the adapter is the transport the catalogue asks for", () => {
  test("the gmail entry resolves to this adapter, not to MCP", () => {
    const entry = catalogueEntry("gmail");
    expect(entry?.transport).toBe("google-gmail-rest");
    expect(
      transportFor(
        accessFor(
          {
            provenance: "first-party",
            url: "https://gmail.googleapis.com",
            authScheme: null,
          },
          entry,
        ).transport,
      ).callTool,
    ).toBe(callTool);
  });

  test("the entry asks for the person's own grant and names every write", () => {
    const entry = catalogueEntry("gmail");
    expect(entry?.auth.kind).toBe("user-oauth");
    if (entry?.auth.kind === "user-oauth") {
      expect(entry.auth.scopes).toEqual([
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
      ]);
      expect(entry.auth.authorizationParams).toEqual({
        access_type: "offline",
        prompt: "consent",
      });
    }
    for (const name of entry?.writeTools ?? []) {
      expect(classifyTool(entry, name, true)).toBe("write");
    }
    expect(classifyTool(entry, "list_threads", true)).toBe("read");
    expect(classifyTool(entry, "get_thread", true)).toBe("read");
    expect(classifyTool(entry, "list_drafts", true)).toBe("read");
  });

  test("every advertised tool is one the dispatcher handles", async () => {
    const tools = await listTools(connection);
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const calls = stubFetch({
        id: "x",
        threads: [],
        drafts: [],
        messages: [],
      });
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

describe("threads", () => {
  test("list_threads sends the caller's token and a Gmail query", async () => {
    const calls = stubFetch({ threads: [] });
    await callTool(connection, "list_threads", {
      query: "from:alice is:unread",
    });

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe(
      "https://gmail.googleapis.com/gmail/v1/users/me/threads",
    );
    expect(url.searchParams.get("q")).toBe("from:alice is:unread");
    expect(calls[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  test("an empty listing says so, and is not an error", async () => {
    stubFetch({ threads: [] });
    const result = await callTool(connection, "list_threads", {});
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Nothing was found");
  });

  test("a listed thread is named with its subject, sender and id", async () => {
    let served = 0;
    globalThis.fetch = (async () => {
      served += 1;
      return new Response(
        JSON.stringify(
          served === 1
            ? { threads: [{ id: "t1" }] }
            : {
                id: "t1",
                messages: [
                  {
                    id: "m1",
                    labelIds: ["UNREAD"],
                    payload: {
                      headers: [
                        { name: "Subject", value: "Quarterly plan" },
                        { name: "From", value: "Alice <alice@example.com>" },
                      ],
                    },
                  },
                ],
              },
        ),
        { headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await callTool(connection, "list_threads", {});
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Quarterly plan");
    expect(result.text).toContain("alice@example.com");
    expect(result.text).toContain("id: t1");
    expect(result.text).toContain("unread");
  });

  test("get_thread reads the plain-text body of each message", async () => {
    const plain = Buffer.from("Hello there", "utf8").toString("base64url");
    stubFetch({
      id: "t1",
      messages: [
        {
          id: "m1",
          internalDate: "1",
          payload: {
            mimeType: "multipart/alternative",
            headers: [
              { name: "Subject", value: "Hi" },
              { name: "From", value: "alice@example.com" },
              { name: "To", value: "me@example.com" },
            ],
            parts: [
              { mimeType: "text/plain", body: { data: plain } },
              {
                mimeType: "text/html",
                body: {
                  data: Buffer.from("<b>Hello</b>", "utf8").toString(
                    "base64url",
                  ),
                },
              },
            ],
          },
        },
      ],
    });

    const result = await callTool(connection, "get_thread", { threadId: "t1" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Hi");
    expect(result.text).toContain("Hello there");
    expect(result.text).not.toContain("<b>");
  });

  test("a thread id with a path traversal is refused before the network", async () => {
    const calls = stubFetch({});
    const result = await callTool(connection, "get_thread", {
      threadId: "../../drafts",
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("drafts", () => {
  test("create_draft posts a base64url RFC 2822 message and sends nothing", async () => {
    const calls = stubFetch({ id: "d1" });
    const result = await callTool(connection, "create_draft", {
      to: ["bob@example.com"],
      subject: "Lunch",
      body: "Noon?",
    });

    expect(result.isError).toBe(false);
    expect(result.text).toContain("created");
    expect(result.text).toContain("Nothing has been sent");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toContain("/users/me/drafts");
    const sent = JSON.parse(calls[0]!.body ?? "{}") as {
      message: { raw: string };
    };
    const decoded = Buffer.from(sent.message.raw, "base64url").toString("utf8");
    expect(decoded).toContain("To: bob@example.com");
    expect(decoded).toContain("Subject: Lunch");
    expect(decoded).toContain("Noon?");
  });

  test("update_draft puts to the draft's own id", async () => {
    const calls = stubFetch({ id: "d1" });
    const result = await callTool(connection, "update_draft", {
      draftId: "d1",
      to: ["bob@example.com"],
      subject: "Lunch",
      body: "Moved to one",
    });
    expect(result.isError).toBe(false);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url).toContain("/users/me/drafts/d1");
  });

  test("send_draft posts the draft id to drafts/send", async () => {
    const calls = stubFetch({ id: "m1", threadId: "t1" });
    const result = await callTool(connection, "send_draft", { draftId: "d1" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("sent");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toContain("/users/me/drafts/send");
    expect(JSON.parse(calls[0]!.body ?? "{}")).toEqual({ id: "d1" });
  });

  test("a subject with a newline is refused: header injection", async () => {
    const calls = stubFetch({ id: "d1" });
    const result = await callTool(connection, "create_draft", {
      to: ["bob@example.com"],
      subject: "Hi\r\nBcc: evil@example.com",
      body: "x",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("single line");
    expect(calls).toHaveLength(0);
  });

  test("a draft with no recipient is refused before the network", async () => {
    const calls = stubFetch({ id: "d1" });
    const result = await callTool(connection, "create_draft", {
      subject: "Hi",
      body: "x",
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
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
            message: `Request had insufficient authentication scopes for ${TOKEN}`,
          },
        }),
      },
    );
    const result = await callTool(connection, "list_threads", {});
    expect(result.isError).toBe(true);
    expect(result.text).toContain("403");
    expect(result.text).toContain("insufficient authentication scopes");
    expect(result.text).not.toContain(TOKEN);
  });

  test("a transport failure that quotes the token is redacted", async () => {
    globalThis.fetch = (async () => {
      throw new Error(`socket closed while sending ${TOKEN}`);
    }) as unknown as typeof fetch;
    const result = await callTool(connection, "list_threads", {});
    expect(result.isError).toBe(true);
    expect(result.text).toContain("could not be reached");
    expect(result.text).not.toContain(TOKEN);
  });

  test("a non-JSON 200 is an error, not a crash quoting the body", async () => {
    stubFetch(null, { status: 200, text: `<html>${TOKEN}</html>` });
    const result = await callTool(connection, "list_threads", {});
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain(TOKEN);
  });
});
