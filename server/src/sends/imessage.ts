/**
 * iMessage for Bots (G25): a macOS surface reached through the desktop's host bridge.
 *
 * WHY THERE IS NO DIRECT TRANSPORT. Apple exposes no server-side iMessage API: Messages is a macOS
 * app, and the only supported way to send is AppleScript (`tell application "Messages" to send … to
 * participant "imessage:…"`) run on a signed-in Mac. So this deployment cannot send iMessage on its
 * own; the desktop app does it when the Bot runs on (or hands the send to) a macOS host, exactly
 * like the host-folder tools (`host-access`).
 *
 * THE BRIDGE CONTRACT. The desktop's host worker exposes one command, `imessage.send`, taking
 * `{ to: string, text: string }` where `to` is a phone number (E.164) or an Apple ID email; it
 * returns `{ ok: true }` or `{ ok: false, error }`. `createHostIMessageSender` is the server side
 * of that contract: it posts to the desktop host bridge (`ORBO_DESKTOP_IMESSAGE_URL`, a loopback
 * URL with `ORBO_DESKTOP_HOST_TOKEN` as the bearer) and turns a non-ok answer into a refusal.
 *
 * NOT CONFIGURED means the tool is absent — the same rule as every other send transport. A
 * deployment without a macOS host bridge offers no `send_imessage` tool rather than one that
 * always refuses.
 *
 * See docs/imessage-surface.md for the desktop side of the contract.
 */

export type IMessageConfig = {
  /** The desktop host bridge URL, e.g. `http://127.0.0.1:47800/imessage`. Loopback only. */
  bridgeUrl: string;
  /** The desktop host token, sent as a bearer; the same token the host worker polls with. */
  token: string;
};

export function imessageConfigFromEnv(
  env: Record<string, string | undefined>,
): IMessageConfig | null {
  const raw = env.ORBO_DESKTOP_IMESSAGE_URL?.trim() ?? "";
  const token = env.ORBO_DESKTOP_HOST_TOKEN?.trim() ?? "";
  if (!raw || !token) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // Loopback only: the bridge is the user's own Mac, never a remote address.
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  ) {
    return null;
  }
  return { bridgeUrl: url.toString(), token };
}

export type OutgoingIMessage = {
  /** A phone number (E.164) or an Apple ID email. */
  to: string;
  text: string;
};

export class IMessageError extends Error {
  override name = "IMessageError";
  constructor(
    readonly uncertain: boolean,
    message: string,
  ) {
    super(message);
  }
}

export type IMessageSender = {
  send(message: OutgoingIMessage): Promise<{ id: string | null }>;
};

/** A recipient is a bare E.164 number or an email address; no display names, no handles with spaces. */
export function parseIMessageHandle(raw: string): string | null {
  const value = raw.trim();
  if (/^\+[1-9]\d{6,14}$/.test(value.replace(/[\s().-]/g, "")))
    return value.replace(/[\s().-]/g, "");
  return /^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]{2,}$/.test(value)
    ? value.toLowerCase()
    : null;
}

export function createHostIMessageSender(
  config: IMessageConfig,
  fetchImpl: typeof fetch = fetch,
): IMessageSender {
  return {
    async send(message) {
      const to = parseIMessageHandle(message.to);
      if (!to) {
        throw new IMessageError(
          false,
          `"${message.to}" is not a phone number or Apple ID email.`,
        );
      }
      const text = message.text.trim();
      if (!text) throw new IMessageError(false, "The message is empty.");
      let response: Response;
      try {
        response = await fetchImpl(config.bridgeUrl, {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: {
            authorization: `Bearer ${config.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ to, text }),
        });
      } catch {
        throw new IMessageError(
          true,
          "The desktop iMessage bridge could not be reached. Is the ORBO desktop app running on a Mac?",
        );
      }
      const body = (await response.json().catch(() => null)) as {
        ok?: unknown;
        error?: unknown;
        id?: unknown;
      } | null;
      if (!response.ok || body?.ok !== true) {
        const detail =
          typeof body?.error === "string" && body.error
            ? body.error
            : `HTTP ${response.status}`;
        throw new IMessageError(
          response.status >= 500,
          `iMessage could not be sent (${detail}).`,
        );
      }
      return { id: typeof body?.id === "string" ? body.id : null };
    },
  };
}
