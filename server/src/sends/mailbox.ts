/**
 * Gmail and Outlook send/reply/forward for Bots (G25).
 *
 * WHY A SEPARATE SENDER FROM `email.ts`. SES sends from the deployment's own address. These send
 * as the signed-in person, from the mailbox they already connected: the Gmail OAuth credential the
 * `gmail` connector holds (`mcp_user_credentials`, kind `mcp_user_token`), or a Microsoft Graph
 * token stored under the same shape for `outlook`. The same approval gate, send ledger and audit
 * trail govern them as every other send (`sends/tools.ts`).
 *
 * WHAT IS PINNED. Gmail's send endpoint is `POST https://gmail.googleapis.com/gmail/v1/users/me/
 * messages/send` with a raw RFC 2822 message in base64url. Graph's is `POST
 * https://graph.microsoft.com/v1.0/me/sendMail` (or `/me/messages/{id}/reply` and `/forward` for
 * a thread reply/forward) with a JSON message. Reply and forward take the provider's message id
 * so the thread is preserved; a plain send takes recipients, subject and body.
 *
 * The transport is an interface, so tests inject a fetch and assert the request without a network,
 * and the tool layer (`sends/tools.ts`) never knows which mailbox provider it is talking to.
 */
import type { ProviderFetch } from "../delivery/types";

export type MailboxKind = "gmail" | "outlook";

export type MailboxMessage = {
  to: string;
  subject: string;
  body: string;
};

export type MailboxReply = {
  /** The provider's message id being replied to. */
  messageId: string;
  body: string;
};

export type MailboxForward = {
  messageId: string;
  to: string;
  /** Optional note added above the forwarded content. */
  body?: string;
};

export class MailboxSendError extends Error {
  override name = "MailboxSendError";
  constructor(
    readonly uncertain: boolean,
    message: string,
  ) {
    super(message);
  }
}

export type MailboxSender = {
  kind: MailboxKind;
  send(message: MailboxMessage): Promise<{ id: string | null }>;
  reply(reply: MailboxReply): Promise<{ id: string | null }>;
  forward(forward: MailboxForward): Promise<{ id: string | null }>;
};

/** The address a mailbox message is addressed to, validated the same way as `email.ts`. */
export function parseMailboxRecipient(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  return /^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]{2,}$/.test(value)
    ? value
    : null;
}

/** RFC 2822 text for Gmail's `raw` field: plain text, one recipient, ASCII-safe subject. */
export function rfc2822(message: MailboxMessage): string {
  const subject = message.subject.replace(/[\r\n]+/g, " ").trim();
  return [
    `To: ${message.to}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "",
    message.body,
  ].join("\r\n");
}

const base64Url = (text: string) =>
  Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/**
 * Gmail, as the connected person. `fetchImpl` is injected in tests; production uses global fetch.
 * The caller supplies the access token (the connector's OAuth refresh flow owns minting it).
 */
export function createGmailSender(
  accessToken: string,
  fetchImpl: ProviderFetch = fetch,
): MailboxSender {
  const base = "https://gmail.googleapis.com/gmail/v1/users/me";
  async function post(
    path: string,
    body: unknown,
  ): Promise<{ id: string | null }> {
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new MailboxSendError(true, "Gmail could not be reached.");
    }
    const parsed = (await response.json().catch(() => null)) as {
      id?: unknown;
      error?: { message?: unknown };
    } | null;
    if (!response.ok) {
      const detail =
        typeof parsed?.error?.message === "string"
          ? parsed.error.message
          : `HTTP ${response.status}`;
      throw new MailboxSendError(
        response.status >= 500,
        `Gmail refused the message (${detail}).`,
      );
    }
    return { id: typeof parsed?.id === "string" ? parsed.id : null };
  }
  return {
    kind: "gmail",
    async send(message) {
      return post("/messages/send", {
        raw: base64Url(rfc2822(message)),
      });
    },
    async reply(reply) {
      const raw = base64Url(
        [
          "MIME-Version: 1.0",
          'Content-Type: text/plain; charset="UTF-8"',
          "",
          reply.body,
        ].join("\r\n"),
      );
      return post("/messages/send", { raw, threadId: reply.messageId });
    },
    async forward(forward) {
      const to = parseMailboxRecipient(forward.to);
      if (!to)
        throw new MailboxSendError(
          false,
          `"${forward.to}" is not an email address.`,
        );
      const raw = base64Url(
        [
          `To: ${to}`,
          "MIME-Version: 1.0",
          'Content-Type: text/plain; charset="UTF-8"',
          "",
          forward.body ?? "",
        ].join("\r\n"),
      );
      return post("/messages/send", { raw });
    },
  };
}

/** Microsoft Graph, as the connected person. */
export function createOutlookSender(
  accessToken: string,
  fetchImpl: ProviderFetch = fetch,
): MailboxSender {
  const base = "https://graph.microsoft.com/v1.0/me";
  async function request(
    method: "POST" | "DELETE",
    path: string,
    body: unknown,
    idFrom?: "id" | "location",
  ): Promise<{ id: string | null }> {
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new MailboxSendError(true, "Outlook could not be reached.");
    }
    if (!response.ok) {
      const parsed = (await response.json().catch(() => null)) as {
        error?: { message?: unknown };
      } | null;
      const detail =
        typeof parsed?.error?.message === "string"
          ? parsed.error.message
          : `HTTP ${response.status}`;
      throw new MailboxSendError(
        response.status >= 500,
        `Outlook refused the message (${detail}).`,
      );
    }
    if (idFrom === "location") {
      // sendMail/reply/forward answer 202 Accepted with no body; the id is not returned.
      return { id: null };
    }
    const parsed = (await response.json().catch(() => null)) as {
      id?: unknown;
    } | null;
    return { id: typeof parsed?.id === "string" ? parsed.id : null };
  }
  return {
    kind: "outlook",
    async send(message) {
      return request(
        "POST",
        "/sendMail",
        {
          message: {
            subject: message.subject,
            body: { contentType: "Text", content: message.body },
            toRecipients: [{ emailAddress: { address: message.to } }],
          },
          saveToSentItems: true,
        },
        "location",
      );
    },
    async reply(reply) {
      return request(
        "POST",
        `/messages/${encodeURIComponent(reply.messageId)}/reply`,
        { comment: reply.body },
        "location",
      );
    },
    async forward(forward) {
      const to = parseMailboxRecipient(forward.to);
      if (!to)
        throw new MailboxSendError(
          false,
          `"${forward.to}" is not an email address.`,
        );
      return request(
        "POST",
        `/messages/${encodeURIComponent(forward.messageId)}/forward`,
        {
          comment: forward.body ?? "",
          toRecipients: [{ emailAddress: { address: to } }],
        },
        "location",
      );
    },
  };
}

/**
 * A mailbox sender from a stored OAuth access token. The token comes from the connector
 * credential the person already connected; absent, the tool is not offered.
 */
export function createMailboxSender(
  kind: MailboxKind,
  accessToken: string,
  fetchImpl: ProviderFetch = fetch,
): MailboxSender {
  return kind === "gmail"
    ? createGmailSender(accessToken, fetchImpl)
    : createOutlookSender(accessToken, fetchImpl);
}
