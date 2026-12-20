/**
 * Send actions for Bots: audited, approval-gated email and Slack, as ordinary Bot tools.
 *
 * This follows the same shape as every other outbound surface in this deployment: the grant is the
 * presence of the transport (a Bot gets the email tool only where SES is configured, the Slack tool
 * only where a webhook is stored), the policy is the approvals gateway this deployment already runs
 * for MCP writes, and every send is decided before it happens and audited after.
 *
 * THE APPROVAL TIER IS THE RECIPIENT. The candidate's `scope` is the email's recipient domain (or
 * the Slack webhook's credential key), so "always allow mail to our own domain, ask before anything
 * leaves it" is a personal approval rule the person writes once — `send/email` on
 * `example.com`, behaviour allow — and the gateway enforces it from then on. Without such a rule the
 * candidate is an ordinary write: the person's ask-before-changes setting, auto-review and the team
 * rules all apply exactly as they do to any other write, and the default is a waiting approval row.
 *
 * THE CAP COMES BEFORE THE GATE, and that order is not cosmetic: a person whose Bots have spent
 * today's allowance should not be shown an approval dialog for a send that cannot happen. The cap
 * is per person per day across every Bot, counted from the `bot_sends` ledger, so restarts and
 * replicas inherit it. Refused sends are audited — a refusal is one of the events an investigation
 * reaches for.
 *
 * Identities come from the run, never from model arguments: the person and the Bot are bound when
 * the tools are built, exactly as `../responsibilities/tools.ts` does.
 */
import { z } from "zod";
import type { ApprovalGate } from "../approvals/types";
import {
  ApprovalRefusedError,
  currentApprovalContext,
} from "../approvals/types";
import {
  type AuditEventType,
  type AuditInitiator,
  type AuditStore,
  recordAuditEvent,
} from "../audit";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import type { GrantedTool } from "../plugins/tools";
import { REFUSAL_MARKER } from "../plugins/tools";
import { EmailSendError, type EmailSender, parseRecipient } from "./email";
import {
  IMessageError,
  type IMessageSender,
  parseIMessageHandle,
} from "./imessage";
import {
  MailboxSendError,
  type MailboxSender,
  parseMailboxRecipient,
} from "./mailbox";
import { PhoneCallError, type PhoneCaller, parsePhoneNumber } from "./phone";
import { SlackSendError, type SlackSender } from "./slack";
import type { SendsStore } from "./store";

/** Sends per person per day, per kind, before a deployment tunes the caps. */
export const DEFAULT_SEND_DAILY_CAP = 25;

export function sendDailyCapFromEnv(
  env: Record<string, string | undefined>,
  name: string,
): number {
  const raw = env[name]?.trim();
  if (!raw) return DEFAULT_SEND_DAILY_CAP;
  const parsed = z.coerce.number().int().min(0).safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_SEND_DAILY_CAP;
}

export type SendToolsOptions = {
  store: SendsStore;
  /** Approval gateway; the same instance every governed tool in this deployment is judged by. */
  approvalGate: ApprovalGate;
  auditStore: AuditStore;
  ownerUserId: string;
  agentId: string;
  initiator?: AuditInitiator;
  email?: EmailSender;
  slack?: SlackSender;
  /** First-party send surfaces (G25): each offered only when its transport is configured. */
  phone?: PhoneCaller;
  imessage?: IMessageSender;
  gmail?: MailboxSender;
  outlook?: MailboxSender;
  /** Per-surface daily caps; a surface absent from the map uses {@link DEFAULT_SEND_DAILY_CAP}. */
  caps: Partial<Record<SendCapKind, number>> & { email: number; slack: number };
  /** Persists the durable action row (G25); absent means the send ledger alone records it. */
  actions?: SendActionsStore;
  now?: () => Date;
};

/** The kinds the per-day cap counts; `email` and `slack` are the original two. */
export type SendCapKind =
  | "email"
  | "slack"
  | "phone"
  | "imessage"
  | "gmail"
  | "outlook";

/** The durable action ledger (G25): `bot_send_actions` in `../db/schema/sends.ts`. */
export type SendActionsStore = {
  startAction(input: {
    ownerUserId: string;
    agentId: string;
    kind: "phone_call" | "imessage" | "gmail" | "outlook" | "slack_schedule";
    target: string;
    scheduledFor?: Date | null;
    summary?: string | null;
  }): Promise<{ id: string }>;
  finishAction(
    id: string,
    outcome: {
      status: "sent" | "scheduled" | "failed";
      providerId?: string | null;
      error?: string | null;
    },
  ): Promise<void>;
};

const phoneSchema = z
  .object({
    to: z.string().trim().min(3).max(32),
    message: z.string().trim().min(1).max(2_000),
  })
  .strict();

const imessageSchema = z
  .object({
    to: z.string().trim().min(3).max(320),
    text: z.string().trim().min(1).max(4_000),
  })
  .strict();

const slackScheduleSchema = z
  .object({
    text: z.string().trim().min(1).max(4000),
    /** ISO 8601 instant in the future when the message should post. */
    sendAt: z.string().trim().min(10).max(64),
  })
  .strict();

const mailboxSendSchema = z
  .object({
    to: z.string().trim().min(3).max(320),
    subject: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(20_000),
  })
  .strict();

const mailboxReplySchema = z
  .object({
    messageId: z.string().trim().min(1).max(512),
    body: z.string().trim().min(1).max(20_000),
  })
  .strict();

const mailboxForwardSchema = z
  .object({
    messageId: z.string().trim().min(1).max(512),
    to: z.string().trim().min(3).max(320),
    body: z.string().trim().max(20_000).optional(),
  })
  .strict();

/** The audit vocabulary for sends. Failures and refusals land on `send.refused` with a reason. */
const SEND_EVENT: AuditEventType = "send.succeeded";
const SEND_REFUSED: AuditEventType = "send.refused";

const emailSchema = z
  .object({
    to: z.string().trim().min(3).max(320),
    subject: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(20_000),
  })
  .strict();

const slackSchema = z
  .object({
    text: z.string().trim().min(1).max(4000),
  })
  .strict();

/**
 * The two send tools, or however many of them this deployment can actually perform. A tool whose
 * transport is not configured is worse than absent: a model that reaches for it collects a refusal
 * on every turn.
 */
export function sendTools(options: SendToolsOptions): GrantedTool[] {
  const {
    store,
    approvalGate,
    auditStore,
    ownerUserId,
    agentId,
    initiator,
    email,
    slack,
    phone,
    imessage,
    gmail,
    outlook,
    caps,
    actions,
  } = options;
  const now = options.now ?? (() => new Date());

  async function underCap(kind: SendCapKind): Promise<string | null> {
    const cap = caps[kind] ?? DEFAULT_SEND_DAILY_CAP;
    const sent = await store.countToday(ownerUserId, kind, now());
    return sent >= cap
      ? `This person's Bots have already sent ${sent} ${kind} messages today, at the deployment's cap of ${cap}. The message was not sent.`
      : null;
  }

  /**
   * The shared governed path for a G25 surface: cap before gate, gate before provider, the durable
   * action row around the provider call, ledger and audit on every outcome. Kept in one helper so
   * the order cannot drift between the six new tools.
   */
  async function governed(input: {
    capKind: SendCapKind;
    toolRef: string;
    actionKind:
      | "phone_call"
      | "imessage"
      | "gmail"
      | "outlook"
      | "slack_schedule";
    /** The provider target recorded in the ledger and audit row. */
    target: string;
    /** What the approval gate scopes a pre-approval rule by (number, handle, mailbox, webhook). */
    scope: string;
    args: Record<string, unknown>;
    targetInfo: Record<string, unknown>;
    summary: string;
    scheduledFor?: Date;
    send: () => Promise<{ id: string | null; status?: string | null }>;
    failureText: string;
  }): Promise<string> {
    const cap = await underCap(input.capKind);
    if (cap) {
      await audit(SEND_REFUSED, {
        actor: ownerUserId,
        bot: agentId,
        kind: input.capKind,
        target: input.target,
        refusal: "rate_limited",
      });
      return `${REFUSAL_MARKER} ${cap}`;
    }
    let actionId: string | null = null;
    try {
      const approval = await approvalGate({
        actorId: ownerUserId,
        botId: agentId,
        toolRef: input.toolRef,
        effect: "write",
        scope: input.scope,
        args: input.args,
        target: input.targetInfo,
        continuation: currentApprovalContext(),
      });
      if (approval && "replay" in approval)
        return `Already handled by the person: ${JSON.stringify(approval.replay)}`;
      actionId =
        (
          await actions?.startAction({
            ownerUserId,
            agentId,
            kind: input.actionKind,
            target: input.target,
            scheduledFor: input.scheduledFor ?? null,
            summary: input.summary,
          })
        )?.id ?? null;
      const result = await input.send();
      const status = result.status === "scheduled" ? "scheduled" : "sent";
      if (actionId) {
        await actions?.finishAction(actionId, {
          status,
          providerId: result.id,
        });
      }
      await store.record({
        ownerUserId,
        agentId,
        kind: input.capKind,
        target: input.target,
        providerId: result.id,
      });
      await audit(SEND_EVENT, {
        actor: ownerUserId,
        bot: agentId,
        kind: input.capKind,
        target: input.target,
        summary: input.summary.slice(0, 200),
        providerId: result.id,
        ...(input.scheduledFor
          ? { scheduledFor: input.scheduledFor.toISOString() }
          : {}),
      });
      return JSON.stringify({
        sent: status === "sent",
        ...(status === "scheduled" ? { scheduled: true } : {}),
        to: input.target,
      });
    } catch (error) {
      if (error instanceof HeadlessToolSuspension) {
        // A waiting approval is not a failure: the run pauses and resumes with the decision.
        if (actionId)
          await actions
            ?.finishAction(actionId, {
              status: "failed",
              error: "approval_pending",
            })
            .catch(() => undefined);
        throw error;
      }
      const refusal =
        error instanceof ApprovalRefusedError ? "policy" : "provider_error";
      const text = sendFailure(error, input.failureText);
      if (actionId) {
        await actions
          ?.finishAction(actionId, {
            status: "failed",
            error: text.slice(0, 400),
          })
          .catch(() => undefined);
      }
      await audit(SEND_REFUSED, {
        actor: ownerUserId,
        bot: agentId,
        kind: input.capKind,
        target: input.target,
        refusal,
        failure: text.slice(0, 400),
      });
      return text;
    }
  }

  async function audit(
    eventType: AuditEventType,
    payload: Record<string, unknown>,
  ) {
    try {
      await recordAuditEvent(auditStore, {
        eventType,
        targetType: "send",
        targetId: agentId,
        actorUserId: ownerUserId,
        ...(initiator ? { initiator } : {}),
        payload,
      });
    } catch (error) {
      // The audit trail is not allowed to become the thing that breaks a send that was already
      // approved; a failed audit write is loud in the process log instead.
      console.error(
        JSON.stringify({
          type: "send-audit-write-failed",
          eventType,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  /**
   * How a throw from the governed path becomes the model's answer, in the same vocabulary
   * `../plugins/tools.ts` uses: a pause propagates so the run can wait for the person; the
   * gateway's own refusals (a declined action, a policy denial) read as refusals; anything else
   * is a failure to send, which is a different fact about the world.
   */
  function sendFailure(error: unknown, fallback: string): string {
    if (error instanceof ApprovalRefusedError)
      return `${REFUSAL_MARKER} ${error.message}`;
    if (
      error instanceof EmailSendError ||
      error instanceof SlackSendError ||
      error instanceof PhoneCallError ||
      error instanceof IMessageError ||
      error instanceof MailboxSendError
    )
      return `${REFUSAL_MARKER} ${error.message}`;
    return `${REFUSAL_MARKER} ${fallback}`;
  }

  const tools: GrantedTool[] = [];

  if (email) {
    tools.push({
      name: "send_email",
      ref: "send/email",
      description:
        "Send one plain-text email from this deployment's own address as a message on the person's behalf. The recipient's approval rules apply: without a rule allowing the recipient's domain, this waits for their approval.",
      parameters: emailSchema,
      async execute(args) {
        const parsed = emailSchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${parsed.error.issues[0]?.message ?? "Invalid arguments."}`;
        const { to, subject, body } = parsed.data;
        const recipient = parseRecipient(to);
        if (!recipient)
          return `${REFUSAL_MARKER} "${to}" is not an email address. Nothing was sent.`;
        const cap = await underCap("email");
        if (cap) {
          await audit(SEND_REFUSED, {
            actor: ownerUserId,
            bot: agentId,
            kind: "email",
            target: recipient,
            refusal: "rate_limited",
          });
          return `${REFUSAL_MARKER} ${cap}`;
        }
        try {
          // The gateway decides: a matching personal allow-rule proceeds, anything else opens a
          // request and this suspension pauses the run until the person answers.
          const approval = await approvalGate({
            actorId: ownerUserId,
            botId: agentId,
            toolRef: "send/email",
            effect: "write",
            // The recipient domain, so a pre-approval is about WHO may be mailed.
            scope: recipient.split("@")[1] ?? recipient,
            args: { to: recipient, subject, body },
            target: { kind: "email", to: recipient, from: email.config.from },
            continuation: currentApprovalContext(),
          });
          if (approval && "replay" in approval)
            return `Already handled by the person: ${JSON.stringify(approval.replay)}`;
          // G12: a send the safety sample passed is recorded as reviewed on the trail.
          if (approval?.sampled)
            await audit("send.sampled", {
              actor: ownerUserId,
              bot: agentId,
              kind: "email",
              target: recipient,
            });
          const result = await email.send({
            to: recipient,
            subject,
            body,
          });
          if (approval?.sampled)
            await audit("send.sampled", {
              actor: ownerUserId,
              bot: agentId,
              kind: "email",
              target: recipient,
            });
          await store.record({
            ownerUserId,
            agentId,
            kind: "email",
            target: recipient,
            providerId: result.id,
          });
          await audit(SEND_EVENT, {
            actor: ownerUserId,
            bot: agentId,
            kind: "email",
            target: recipient,
            // What was sent, named for the trail. The body never is: the trail records that a
            // message went out and what it was about, not a second copy of the message.
            subject: subject.slice(0, 200),
            providerId: result.id,
          });
          return JSON.stringify({ sent: true, to: recipient });
        } catch (error) {
          // A waiting approval is not a failure: the run pauses and the answer comes back as this
          // tool's result when the person decides. Everything recorded below is a real refusal.
          if (error instanceof HeadlessToolSuspension) throw error;
          await audit(SEND_REFUSED, {
            actor: ownerUserId,
            bot: agentId,
            kind: "email",
            target: recipient,
            refusal:
              error instanceof ApprovalRefusedError
                ? "policy"
                : "provider_error",
            failure: sendFailure(error, "The email could not be sent.").slice(
              0,
              400,
            ),
          });
          return sendFailure(error, "The email could not be sent.");
        }
      },
    });
  }

  if (slack) {
    tools.push({
      name: "send_slack_message",
      ref: "send/slack",
      description:
        "Post one message to this deployment's Slack through its stored incoming webhook. Without a rule allowing Slack sends, this waits for the person's approval.",
      parameters: slackSchema,
      async execute(args) {
        const parsed = slackSchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${parsed.error.issues[0]?.message ?? "Invalid arguments."}`;
        const cap = await underCap("slack");
        if (cap) {
          await audit(SEND_REFUSED, {
            actor: ownerUserId,
            bot: agentId,
            kind: "slack",
            refusal: "rate_limited",
          });
          return `${REFUSAL_MARKER} ${cap}`;
        }
        try {
          const approval = await approvalGate({
            actorId: ownerUserId,
            botId: agentId,
            toolRef: "send/slack",
            effect: "write",
            scope: "slack-webhook",
            args: parsed.data,
            target: { kind: "slack", webhook: "slack-webhook" },
            continuation: currentApprovalContext(),
          });
          if (approval && "replay" in approval)
            return `Already handled by the person: ${JSON.stringify(approval.replay)}`;
          if (approval?.sampled)
            await audit("send.sampled", {
              actor: ownerUserId,
              bot: agentId,
              kind: "slack",
              target: "slack-webhook",
            });
          const result = await slack.send(parsed.data);
          await store.record({
            ownerUserId,
            agentId,
            kind: "slack",
            target: "slack-webhook",
            providerId: result.id,
          });
          await audit(SEND_EVENT, {
            actor: ownerUserId,
            bot: agentId,
            kind: "slack",
            target: "slack-webhook",
            providerId: result.id,
          });
          return JSON.stringify({ sent: true });
        } catch (error) {
          if (error instanceof HeadlessToolSuspension) throw error;
          await audit(SEND_REFUSED, {
            actor: ownerUserId,
            bot: agentId,
            kind: "slack",
            refusal:
              error instanceof ApprovalRefusedError
                ? "policy"
                : "provider_error",
            failure: sendFailure(
              error,
              "The Slack message could not be posted.",
            ).slice(0, 400),
          });
          return sendFailure(error, "The Slack message could not be posted.");
        }
      },
    });

    tools.push({
      name: "schedule_slack_message",
      ref: "send/slack_schedule",
      description:
        "Schedule one Slack message for a future time through the deployment's Slack bot token. Without a rule allowing Slack sends, this waits for the person's approval.",
      parameters: slackScheduleSchema,
      async execute(args) {
        const parsed = slackScheduleSchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${parsed.error.issues[0]?.message ?? "Invalid arguments."}`;
        const sendAt = new Date(parsed.data.sendAt);
        if (Number.isNaN(sendAt.getTime()))
          return `${REFUSAL_MARKER} sendAt must be an ISO 8601 date-time.`;
        if (sendAt.getTime() <= now().getTime())
          return `${REFUSAL_MARKER} sendAt must be in the future. Nothing was scheduled.`;
        return governed({
          capKind: "slack",
          toolRef: "send/slack_schedule",
          actionKind: "slack_schedule",
          target: "slack-scheduled",
          scope: "slack-webhook",
          args: { text: parsed.data.text, sendAt: sendAt.toISOString() },
          targetInfo: { kind: "slack_schedule", webhook: "slack-webhook" },
          summary: `Slack message scheduled for ${sendAt.toISOString()}`,
          scheduledFor: sendAt,
          send: async () => {
            const result = await slack.send({
              text: parsed.data.text,
              scheduledFor: sendAt,
            });
            return { id: result.id, status: "scheduled" };
          },
          failureText: "The Slack message could not be scheduled.",
        });
      },
    });
  }

  if (phone) {
    tools.push({
      name: "place_phone_call",
      ref: "send/phone_call",
      description:
        "Place one outbound phone call through this deployment's Twilio Voice account, speaking a short message when the person answers. Without a rule allowing the number, this waits for the person's approval.",
      parameters: phoneSchema,
      async execute(args) {
        const parsed = phoneSchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${parsed.error.issues[0]?.message ?? "Invalid arguments."}`;
        const to = parsePhoneNumber(parsed.data.to);
        if (!to)
          return `${REFUSAL_MARKER} "${parsed.data.to}" is not a phone number in E.164 form. No call was placed.`;
        return governed({
          capKind: "phone",
          toolRef: "send/phone_call",
          actionKind: "phone_call",
          target: to,
          scope: to,
          args: { to, message: parsed.data.message },
          targetInfo: { kind: "phone", to, from: phone.config.from },
          summary: `Phone call to ${to}`,
          send: async () => phone.call({ to, message: parsed.data.message }),
          failureText: "The phone call could not be placed.",
        });
      },
    });
  }

  if (imessage) {
    tools.push({
      name: "send_imessage",
      ref: "send/imessage",
      description:
        "Send one iMessage from the person's Mac through the ORBO desktop bridge. Without a rule allowing the recipient, this waits for the person's approval.",
      parameters: imessageSchema,
      async execute(args) {
        const parsed = imessageSchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${parsed.error.issues[0]?.message ?? "Invalid arguments."}`;
        const to = parseIMessageHandle(parsed.data.to);
        if (!to)
          return `${REFUSAL_MARKER} "${parsed.data.to}" is not a phone number or Apple ID email. Nothing was sent.`;
        return governed({
          capKind: "imessage",
          toolRef: "send/imessage",
          actionKind: "imessage",
          target: to,
          scope: to,
          args: { to, text: parsed.data.text },
          targetInfo: { kind: "imessage", to },
          summary: `iMessage to ${to}`,
          send: async () => imessage.send({ to, text: parsed.data.text }),
          failureText: "The iMessage could not be sent.",
        });
      },
    });
  }

  for (const mailbox of [gmail, outlook].filter(
    (candidate): candidate is MailboxSender => candidate !== undefined,
  )) {
    const kind = mailbox.kind;
    const label = kind === "gmail" ? "Gmail" : "Outlook";
    tools.push({
      name: kind === "gmail" ? "gmail_send_message" : "outlook_send_mail",
      ref: `send/${kind}_send`,
      description: `Send one email from the person's own ${label} mailbox. Without a rule allowing the recipient's domain, this waits for the person's approval.`,
      parameters: mailboxSendSchema,
      async execute(args) {
        const parsed = mailboxSendSchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${parsed.error.issues[0]?.message ?? "Invalid arguments."}`;
        const to = parseMailboxRecipient(parsed.data.to);
        if (!to)
          return `${REFUSAL_MARKER} "${parsed.data.to}" is not an email address. Nothing was sent.`;
        return governed({
          capKind: kind,
          toolRef: `send/${kind}_send`,
          actionKind: kind,
          target: to,
          scope: to.split("@")[1] ?? to,
          args: { to, subject: parsed.data.subject, body: parsed.data.body },
          targetInfo: { kind, to, mailbox: kind },
          summary: `${label}: ${parsed.data.subject.slice(0, 160)}`,
          send: () =>
            mailbox.send({
              to,
              subject: parsed.data.subject,
              body: parsed.data.body,
            }),
          failureText: `The ${label} message could not be sent.`,
        });
      },
    });
    tools.push({
      name: kind === "gmail" ? "gmail_reply_message" : "outlook_reply_mail",
      ref: `send/${kind}_reply`,
      description: `Reply in the thread of a message in the person's own ${label} mailbox. Without a rule allowing replies, this waits for the person's approval.`,
      parameters: mailboxReplySchema,
      async execute(args) {
        const parsed = mailboxReplySchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${parsed.error.issues[0]?.message ?? "Invalid arguments."}`;
        return governed({
          capKind: kind,
          toolRef: `send/${kind}_reply`,
          actionKind: kind,
          target: `${kind}:reply:${parsed.data.messageId}`,
          scope: `${kind}-mailbox`,
          args: { messageId: parsed.data.messageId, body: parsed.data.body },
          targetInfo: { kind, mailbox: kind, replyTo: parsed.data.messageId },
          summary: `${label} reply to ${parsed.data.messageId}`,
          send: () =>
            mailbox.reply({
              messageId: parsed.data.messageId,
              body: parsed.data.body,
            }),
          failureText: `The ${label} reply could not be sent.`,
        });
      },
    });
    tools.push({
      name: kind === "gmail" ? "gmail_forward_message" : "outlook_forward_mail",
      ref: `send/${kind}_forward`,
      description: `Forward a message from the person's own ${label} mailbox to one recipient. Without a rule allowing the recipient's domain, this waits for the person's approval.`,
      parameters: mailboxForwardSchema,
      async execute(args) {
        const parsed = mailboxForwardSchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${parsed.error.issues[0]?.message ?? "Invalid arguments."}`;
        const to = parseMailboxRecipient(parsed.data.to);
        if (!to)
          return `${REFUSAL_MARKER} "${parsed.data.to}" is not an email address. Nothing was sent.`;
        return governed({
          capKind: kind,
          toolRef: `send/${kind}_forward`,
          actionKind: kind,
          target: to,
          scope: to.split("@")[1] ?? to,
          args: {
            messageId: parsed.data.messageId,
            to,
            ...(parsed.data.body ? { body: parsed.data.body } : {}),
          },
          targetInfo: {
            kind,
            to,
            mailbox: kind,
            forwardOf: parsed.data.messageId,
          },
          summary: `${label} forward of ${parsed.data.messageId} to ${to}`,
          send: () =>
            mailbox.forward({
              messageId: parsed.data.messageId,
              to,
              ...(parsed.data.body ? { body: parsed.data.body } : {}),
            }),
          failureText: `The ${label} message could not be forwarded.`,
        });
      },
    });
  }

  return tools;
}
