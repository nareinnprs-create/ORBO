import {
  asResult,
  failure,
  type GoogleConnection,
  googleRequest,
  PAGE_SIZE,
  readJson,
  redactToken,
  stringArg,
  stringListArg,
} from "./google-rest";
import type { McpCallResult, McpTool } from "./mcp";

/**
 * Gmail, reached over its ordinary REST API as a governed connector.
 *
 * SAME CONTRACT AS DRIVE. This implements `listTools` and `callTool`, so {@link ./transport}
 * resolves it for the `google-gmail-rest` kind and every gate — per-tool grants, the policy engine,
 * the approval gate for writes, the audit trail and the per-person OAuth credential — is the one
 * the store already applies to every connector. Nothing here decides whether a call is permitted.
 *
 * TOOL NAMES. Google's Gmail MCP server is in preview; the names below are this deployment's
 * reviewed contract and the catalogue's `writeTools` list names every write among them, so a grant
 * and a boundary written against them keep their meaning if the transport is swapped later.
 *
 * SCOPES. The catalogue entry asks for `gmail.readonly` plus `gmail.send` (which also covers
 * drafts). Google enforces the scopes at the vendor; the write list here is what keeps a boundary
 * written about writes covering them, so widening the scope cannot quietly turn a write into
 * something the policy engine has never heard of.
 */

const SERVICE = "Gmail";

/** The base path of the Gmail API; the catalogue entry's path is `/gmail/v1`. */
const API = "/users/me";

const TOOLS: readonly McpTool[] = Object.freeze([
  {
    name: "list_threads",
    description:
      "List Gmail threads in the mailbox, newest first, optionally filtered by a Gmail search query such as `from:alice is:unread`. Returns each thread's id, subject and participants.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "A Gmail search query, the same syntax as the Gmail search box.",
        },
        maxResults: {
          type: "number",
          description: "How many threads to return, up to 25.",
        },
      },
    },
  },
  {
    name: "get_thread",
    description:
      "Read one Gmail thread by its id: the subject, participants and the plain-text body of each message, oldest first.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "The thread's Gmail id." },
      },
      required: ["threadId"],
    },
  },
  {
    name: "list_drafts",
    description:
      "List the drafts in the Gmail mailbox. Returns each draft's id, the thread it belongs to and a short preview.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_draft",
    description:
      "Create a Gmail draft. Nothing is sent: the draft waits in the mailbox until it is sent or discarded.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "array",
          items: { type: "string" },
          description: "Recipient email addresses.",
        },
        cc: { type: "array", items: { type: "string" } },
        bcc: { type: "array", items: { type: "string" } },
        subject: {
          type: "string",
          description: "The subject line, single line.",
        },
        body: { type: "string", description: "The plain-text body." },
        threadId: {
          type: "string",
          description: "Optional thread to attach the draft to as a reply.",
        },
      },
      required: ["to", "subject", "body"],
    },
  },
  {
    name: "update_draft",
    description:
      "Replace the contents of an existing Gmail draft, by its draft id. Nothing is sent.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: { type: "string", description: "The draft's Gmail id." },
        to: { type: "array", items: { type: "string" } },
        cc: { type: "array", items: { type: "string" } },
        bcc: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["draftId", "to", "subject", "body"],
    },
  },
  {
    name: "send_draft",
    description:
      "Send an existing Gmail draft, by its draft id. This delivers the email to its recipients.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: { type: "string", description: "The draft's Gmail id." },
      },
      required: ["draftId"],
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

type GmailHeader = { name?: string; value?: string };
type GmailPayload = {
  mimeType?: string;
  headers?: GmailHeader[];
  body?: { data?: string };
  parts?: GmailPayload[];
};
type GmailMessage = {
  id?: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPayload;
};
type GmailThread = { id?: string; messages?: GmailMessage[] };
type GmailDraft = {
  id?: string;
  message?: GmailMessage;
};

const header = (message: GmailMessage, name: string): string | undefined =>
  message.payload?.headers?.find(
    (entry) => entry.name?.toLowerCase() === name.toLowerCase(),
  )?.value;

/** Base64url text as a string; Gmail uses base64url for bodies. */
function decodeBase64(value: string | undefined): string {
  if (!value) return "";
  try {
    return Buffer.from(value, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

/**
 * The plain-text body of a message, walking nested multipart payloads.
 *
 * `text/plain` is preferred; `text/html` is only used when no plain part exists, and its tags are
 * stripped so a model is not handed raw markup. Anything else — an attachment, an image — is left
 * out; the list of what a message carries is not the message.
 */
function messageText(payload: GmailPayload | undefined): string {
  if (!payload) return "";
  const type = (payload.mimeType ?? "text/plain").toLowerCase();
  if (type === "text/plain") return decodeBase64(payload.body?.data);
  if (type === "text/html") {
    return decodeBase64(payload.body?.data)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (Array.isArray(payload.parts) && payload.parts.length > 0) {
    const plain = payload.parts
      .map((part) =>
        part.mimeType === "text/plain" ? decodeBase64(part.body?.data) : "",
      )
      .filter(Boolean);
    if (plain.length > 0) return plain.join("\n");
    return payload.parts.map(messageText).filter(Boolean).join("\n");
  }
  return "";
}

/** A thread's messages as the lines a model reads, oldest first. */
function threadText(thread: GmailThread): string {
  const messages = [...(thread.messages ?? [])].sort(
    (left, right) =>
      Number(left.internalDate ?? 0) - Number(right.internalDate ?? 0),
  );
  if (messages.length === 0) return "";
  const subject = messages
    .map((message) => header(message, "Subject"))
    .find(Boolean);
  const lines: string[] = [
    `Thread ${thread.id ?? "(unknown)"}${subject ? `: ${subject}` : ""}`,
  ];
  for (const message of messages) {
    const from = header(message, "From") ?? "(unknown sender)";
    const to = header(message, "To") ?? "";
    const date = header(message, "Date") ?? message.internalDate ?? "";
    const unread = message.labelIds?.includes("UNREAD") ? " [unread]" : "";
    lines.push(
      "",
      `From: ${from}${to ? ` · To: ${to}` : ""}${date ? ` · ${date}` : ""}${unread}`,
    );
    lines.push(messageText(message.payload) || message.snippet || "(no text)");
  }
  return lines.join("\n");
}

function threadLine(thread: GmailThread): string {
  const messages = thread.messages ?? [];
  const first = messages[0];
  const subject = first ? header(first, "Subject") : undefined;
  const from = first ? header(first, "From") : undefined;
  const unread = messages.some((message) =>
    message.labelIds?.includes("UNREAD"),
  );
  const parts = [
    `[${subject || "(no subject)"}]`,
    from ? `from ${from}` : null,
    thread.id ? `id: ${thread.id}` : null,
    `${messages.length} message${messages.length === 1 ? "" : "s"}`,
    unread ? "unread" : null,
  ].filter(Boolean);
  return `- ${parts.join(" · ")}`;
}

function draftLine(draft: GmailDraft): string {
  const message = draft.message;
  const subject = message ? header(message, "Subject") : undefined;
  const to = message ? header(message, "To") : undefined;
  const parts = [
    `[${subject || "(no subject)"}]`,
    to ? `to ${to}` : null,
    draft.id ? `draftId: ${draft.id}` : null,
    message?.snippet ? `“${message.snippet.slice(0, 120)}”` : null,
  ].filter(Boolean);
  return `- ${parts.join(" · ")}`;
}

const ID = /^[A-Za-z0-9_-]+$/;

/** A Gmail resource id is an opaque token; anything else is refused before it becomes a path. */
function safeId(value: string | null): string | null {
  return value && ID.test(value) ? value : null;
}

const MAX_SUBJECT = 998;
const MAX_BODY = 100_000;

type OutgoingMessage = {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  threadId?: string;
};

/** Header values may not carry CR/LF: a newline is a header injection. */
function headerSafe(value: string): boolean {
  return !/[\r\n]/.test(value);
}

function readOutgoing(
  args: Record<string, unknown>,
): OutgoingMessage | { refusal: string } {
  const to = stringListArg(args, "to");
  if (!to) return { refusal: "A draft needs at least one recipient in `to`." };
  const subject = stringArg(args, "subject");
  if (!subject) return { refusal: "A draft needs a subject." };
  if (subject.length > MAX_SUBJECT) {
    return { refusal: `The subject is longer than ${MAX_SUBJECT} characters.` };
  }
  if (!headerSafe(subject)) {
    return { refusal: "The subject must be a single line." };
  }
  const body = typeof args.body === "string" ? args.body : "";
  if (body.length > MAX_BODY) {
    return { refusal: `The body is longer than ${MAX_BODY} characters.` };
  }
  const cc = stringListArg(args, "cc") ?? [];
  const bcc = stringListArg(args, "bcc") ?? [];
  for (const address of [...to, ...cc, ...bcc]) {
    if (!headerSafe(address)) {
      return { refusal: "An address must be a single line." };
    }
  }
  const threadId = safeId(stringArg(args, "threadId"));
  return {
    to,
    cc,
    bcc,
    subject,
    body,
    ...(threadId ? { threadId } : {}),
  };
}

/** RFC 2822 message as base64url, which is what Gmail's `raw` field takes. */
function encodeMessage(message: OutgoingMessage): string {
  const lines = [
    `To: ${message.to.join(", ")}`,
    ...(message.cc.length > 0 ? [`Cc: ${message.cc.join(", ")}`] : []),
    ...(message.bcc.length > 0 ? [`Bcc: ${message.bcc.join(", ")}`] : []),
    `Subject: ${message.subject}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "",
    message.body,
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

/** The full path to one draft, with the id validated before it becomes a path segment. */
function draftPath(draftId: string, suffix = ""): string {
  return `${API}/drafts/${encodeURIComponent(draftId)}${suffix}`;
}

/** The full path to one thread, with the id validated before it becomes a path segment. */
function threadPath(threadId: string): string {
  return `${API}/threads/${encodeURIComponent(threadId)}`;
}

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

  if (toolName === "list_threads") {
    const query = stringArg(args, "query");
    const maxResults = Math.min(
      Math.max(Number(args.maxResults) || PAGE_SIZE, 1),
      PAGE_SIZE,
    );
    const result = await googleRequest(connection, SERVICE, `${API}/threads`, {
      query: {
        maxResults: String(maxResults),
        ...(query ? { q: query } : {}),
      },
    });
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<{ threads?: { id?: string }[] }>(
      result.response,
      token,
      SERVICE,
    );
    if (!body.ok) return failure(body.message, token);
    const threads = body.value.threads ?? [];
    if (threads.length === 0) return asResult("", token);

    /*
     * Gmail's list returns ids only, so each thread is fetched to name its subject and sender.
     * Bounded by maxResults above, so a listing cannot fan out into an unbounded number of calls.
     */
    const lines: string[] = [];
    for (const listed of threads) {
      const id = safeId(listed.id ?? null);
      if (!id) continue;
      const fetched = await googleRequest(connection, SERVICE, threadPath(id), {
        query: { format: "metadata" },
      });
      if (!fetched.ok) return failure(fetched.message, token);
      const thread = await readJson<GmailThread>(
        fetched.response,
        token,
        SERVICE,
      );
      if (!thread.ok) return failure(thread.message, token);
      lines.push(threadLine({ ...thread.value, id: thread.value.id ?? id }));
    }
    return asResult(lines.join("\n"), token);
  }

  if (toolName === "get_thread") {
    const threadId = safeId(stringArg(args, "threadId"));
    if (!threadId)
      return failure("A thread id is needed to read a thread.", token);
    const result = await googleRequest(
      connection,
      SERVICE,
      threadPath(threadId),
      {
        query: { format: "full" },
      },
    );
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<GmailThread>(result.response, token, SERVICE);
    if (!body.ok) return failure(body.message, token);
    return asResult(
      threadText({ ...body.value, id: body.value.id ?? threadId }),
      token,
    );
  }

  if (toolName === "list_drafts") {
    const result = await googleRequest(connection, SERVICE, `${API}/drafts`, {
      query: { maxResults: String(PAGE_SIZE), includeSpamTrash: "false" },
    });
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<{ drafts?: { id?: string }[] }>(
      result.response,
      token,
      SERVICE,
    );
    if (!body.ok) return failure(body.message, token);
    const drafts = body.value.drafts ?? [];
    if (drafts.length === 0) return asResult("", token);
    const lines: string[] = [];
    for (const listed of drafts) {
      const id = safeId(listed.id ?? null);
      if (!id) continue;
      const fetched = await googleRequest(connection, SERVICE, draftPath(id), {
        query: { format: "metadata" },
      });
      if (!fetched.ok) return failure(fetched.message, token);
      const draft = await readJson<GmailDraft>(
        fetched.response,
        token,
        SERVICE,
      );
      if (!draft.ok) return failure(draft.message, token);
      lines.push(draftLine({ ...draft.value, id: draft.value.id ?? id }));
    }
    return asResult(lines.join("\n"), token);
  }

  if (toolName === "create_draft" || toolName === "update_draft") {
    const outgoing = readOutgoing(args);
    if ("refusal" in outgoing) return failure(outgoing.refusal, token);

    const draftId =
      toolName === "update_draft" ? safeId(stringArg(args, "draftId")) : null;
    if (toolName === "update_draft" && !draftId) {
      return failure("A draft id is needed to update a draft.", token);
    }

    const message = {
      raw: encodeMessage(outgoing),
      ...(outgoing.threadId ? { threadId: outgoing.threadId } : {}),
    };
    const result = await googleRequest(
      connection,
      SERVICE,
      draftId ? draftPath(draftId) : `${API}/drafts`,
      {
        method: draftId ? "PUT" : "POST",
        body: { message },
      },
    );
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<GmailDraft>(result.response, token, SERVICE);
    if (!body.ok) return failure(body.message, token);
    const id = body.value.id ?? draftId ?? "(unknown)";
    return asResult(
      `Draft ${id} ${draftId ? "updated" : "created"}: [${outgoing.subject}] to ${outgoing.to.join(", ")}. Nothing has been sent.`,
      token,
    );
  }

  if (toolName === "send_draft") {
    const draftId = safeId(stringArg(args, "draftId"));
    if (!draftId)
      return failure("A draft id is needed to send a draft.", token);
    const result = await googleRequest(
      connection,
      SERVICE,
      `${API}/drafts/send`,
      { method: "POST", body: { id: draftId } },
    );
    if (!result.ok) return failure(result.message, token);
    const body = await readJson<{ id?: string; threadId?: string }>(
      result.response,
      token,
      SERVICE,
    );
    if (!body.ok) return failure(body.message, token);
    return asResult(
      `Draft ${draftId} sent${body.value.id ? ` (message id: ${body.value.id})` : ""}.`,
      token,
    );
  }

  return failure(
    `${redactToken(toolName, token)} is not a tool this connector implements. The stored tool list is out of date; refresh it on the Plugins page.`,
    token,
  );
}
