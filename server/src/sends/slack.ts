/**
 * Slack sends for Bots, through a stored incoming webhook.
 *
 * WHY A WEBHOOK. Slack outbound already exists on this deployment for chat delivery, but it is the
 * OrboTag pairing: a bound person's bound channels, reached as that person's Bot. A Bot ACTION —
 * "post this to the team channel" — is a different thing: it posts where the webhook points, as
 * whatever identity created it, to people who may have no ORBO account at all. The Composio
 * adapter would be the other door, but this deployment's Composio surface is generic per-app
 * tooling and carries no Slack toolkit surface of its own, so the webhook is the minimal audited
 * path: one URL in the credential vault, one POST.
 *
 * THE WEBHOOK LIVES IN THE VAULT, never in the environment: an administrator stores it with
 * `POST /api/admin/credentials` (kind `connector`, provider `slack-webhook`), so rotation and
 * revocation are the vault's own audited acts and the URL is never in a config file or a log.
 * Reads happen per send, so a rotated webhook is used by the next send rather than after a restart.
 *
 * Fail closed on shape: anything that is not an https `hooks.slack.com/services/…` URL is refused
 * before the network, because a vault value is operator-supplied and a mistyped webhook must not
 * become a POST to somewhere else.
 */
import {
  type CredentialSecretReader,
  type CredentialStore,
  CredentialUnusableError,
  decryptCredentialForUse,
} from "../credentials";

export const SLACK_WEBHOOK_PROVIDER = "slack-webhook";
/** The deployment holds one team webhook under this key; more would need a channel chooser. */
export const SLACK_WEBHOOK_KEY_ID = "deployment";

const SLACK_WEBHOOK_HOST = "hooks.slack.com";
const SLACK_WEBHOOK_PATH = /^\/services\/[\w/]+$/;

export function slackWebhookUrlRefusal(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The Slack webhook is not a URL.";
  }
  if (url.protocol !== "https:")
    return "The Slack webhook must be an https URL.";
  if (url.hostname !== SLACK_WEBHOOK_HOST)
    return "The Slack webhook must be on hooks.slack.com.";
  if (!SLACK_WEBHOOK_PATH.test(url.pathname))
    return "The Slack webhook must be a hooks.slack.com/services/ URL.";
  // The webhook path IS the credential; nothing of it belongs in a log or an audit row, and the
  // refusals above deliberately never quote it back.
  return null;
}

export type SlackPost = {
  text: string /** When set, the message is scheduled for that instant. */;
  scheduledFor?: Date;
};

export type SlackWebhookReader = {
  /** The live webhook URL, or null when this deployment holds none. */
  readWebhook(): Promise<string | null>;
  /**
   * The live bot token (G25), or null when this deployment holds none. A bot token is what makes
   * scheduled messages possible: incoming webhooks have no `chat.scheduleMessage` API. Stored as
   * a `connector` credential, provider `slack-bot`, key `deployment`.
   */
  readBotToken?(): Promise<string | null>;
};

/** The vault provider/key a Slack bot token is stored under (G25). */
export const SLACK_BOT_PROVIDER = "slack-bot";

/** The `chat.scheduleMessage` endpoint; pinned, never taken from a caller. */
const SLACK_SCHEDULE_URL = "https://slack.com/api/chat.scheduleMessage";

/** Production reader: one live `connector` credential out of the vault, decrypted per send. */
export function createSlackWebhookReader(input: {
  store: CredentialStore;
  reader: CredentialSecretReader;
  encryptionKey: string;
}): SlackWebhookReader {
  return {
    async readWebhook() {
      const found = await input.store.findLiveByKey({
        kind: "connector",
        provider: SLACK_WEBHOOK_PROVIDER,
        keyId: SLACK_WEBHOOK_KEY_ID,
      });
      if (!found) return null;
      try {
        return await decryptCredentialForUse(
          input.encryptionKey,
          input.reader,
          found.id,
        );
      } catch (error) {
        if (error instanceof CredentialUnusableError) return null;
        throw error;
      }
    },
    async readBotToken() {
      const found = await input.store.findLiveByKey({
        kind: "connector",
        provider: SLACK_BOT_PROVIDER,
        keyId: SLACK_WEBHOOK_KEY_ID,
      });
      if (!found) return null;
      try {
        return await decryptCredentialForUse(
          input.encryptionKey,
          input.reader,
          found.id,
        );
      } catch (error) {
        if (error instanceof CredentialUnusableError) return null;
        throw error;
      }
    },
  };
}

export class SlackSendError extends Error {
  override name = "SlackSendError";
}

export type SlackSender = {
  send(post: SlackPost): Promise<{ id: string }>;
};

export function createSlackWebhookSender(
  reader: SlackWebhookReader,
  postJson: (
    url: string,
    init: RequestInit,
  ) => Promise<{ ok: boolean; status: number; text: string }> = async (
    url,
    init,
  ) => {
    const response = await fetch(url, init);
    return {
      ok: response.ok,
      status: response.status,
      text: await response.text(),
    };
  },
): SlackSender {
  return {
    async send(post) {
      const webhook = await reader.readWebhook();
      if (!webhook)
        throw new SlackSendError(
          "No Slack webhook is stored on this deployment, so nothing was sent. An administrator can add one as a `slack-webhook` connector credential.",
        );
      const refusal = slackWebhookUrlRefusal(webhook);
      if (refusal) throw new SlackSendError(`${refusal} Nothing was sent.`);
      if (post.scheduledFor) {
        return scheduleMessage(post, post.scheduledFor);
      }
      const answered = await postJson(webhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: post.text }),
      });
      // Slack answers the literal text `ok` on success and a JSON error otherwise; anything else
      // (a proxy page, an empty body) is a failure with a status, not a success.
      if (!answered.ok || answered.text.trim() !== "ok")
        throw new SlackSendError(
          `Slack refused the message (HTTP ${answered.status}).`,
        );
      // No provider id worth keeping: the webhook path IS the credential, so no fragment of it
      // belongs in the send ledger.
      return { id: "slack-webhook" };
    },
  };

  /**
   * Schedule one message (G25) through `chat.scheduleMessage`, using the stored bot token and
   * the channel the token's app was invited to (`SLACK_SCHEDULE_CHANNEL`). A webhook cannot
   * schedule, so without a bot token and channel this is a clear refusal, never a silent send.
   */
  async function scheduleMessage(
    post: SlackPost,
    scheduledFor: Date,
  ): Promise<{ id: string }> {
    const token = await reader.readBotToken?.();
    if (!token)
      throw new SlackSendError(
        "Scheduling a Slack message needs a bot token stored as a `slack-bot` connector credential; an incoming webhook cannot schedule. Nothing was sent.",
      );
    const channel = process.env.ORBO_SLACK_SCHEDULE_CHANNEL?.trim();
    if (!channel)
      throw new SlackSendError(
        "Scheduling a Slack message needs ORBO_SLACK_SCHEDULE_CHANNEL (the channel id the bot posts to). Nothing was sent.",
      );
    const when = Math.floor(scheduledFor.getTime() / 1000);
    if (when * 1000 <= Date.now())
      throw new SlackSendError(
        "The scheduled time is in the past. Nothing was sent.",
      );
    const answered = await postJson(SLACK_SCHEDULE_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ channel, text: post.text, post_at: when }),
    });
    let parsed: {
      ok?: unknown;
      scheduled_message_id?: unknown;
      error?: unknown;
    } | null = null;
    try {
      parsed = JSON.parse(answered.text) as {
        ok?: unknown;
        scheduled_message_id?: unknown;
        error?: unknown;
      } | null;
    } catch {
      // Not JSON: a proxy page, not Slack's answer.
    }
    if (!answered.ok || parsed?.ok !== true)
      throw new SlackSendError(
        `Slack refused to schedule the message (${typeof parsed?.error === "string" ? parsed.error : `HTTP ${answered.status}`}).`,
      );
    return {
      id:
        typeof parsed.scheduled_message_id === "string"
          ? parsed.scheduled_message_id
          : "slack-scheduled",
    };
  }
}
