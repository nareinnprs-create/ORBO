/**
 * G30 - scheduled Slack messages: a Slack post a Bot (or its owner) wants to go out later.
 *
 * Scheduling goes through `SlackSender.send({ text, scheduledFor })` — the sender in
 * `../sends/slack.ts` calls `chat.scheduleMessage` with the stored `slack-bot` token and
 * `ORBO_SLACK_SCHEDULE_CHANNEL` (an incoming webhook cannot schedule). This module owns the
 * schedule ledger (`bot_send_actions`, `kind = 'slack_schedule'`, `status = 'scheduled'`,
 * `scheduled_for`): a schedule row is written when the person asks, the sender is asked at that
 * moment (so a missing bot token or channel is refused immediately, not stored to fail later),
 * and the row's `provider_id` is Slack's `scheduled_message_id`. A later sweep marks rows whose
 * scheduled time has passed as `sent` (Slack posts them; there is nothing left for us to send).
 *
 * Scheduling is refused without a configured sender, so a deployment that holds no bot token
 * cannot accept a schedule that can never fire; the routes answer 503 instead of pretending.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { botSendActions } from "../db/schema/sends";
import { SlackSendError, type SlackSender } from "../sends/slack";

export const SLACK_SCHEDULE_TARGET = "slack-scheduled";
export const MAX_SLACK_SCHEDULE_TEXT = 4000;
/** How far ahead a schedule may be set: a year. */
export const MAX_SLACK_SCHEDULE_AHEAD_MS = 365 * 24 * 3_600_000;
/** How many due schedules one sweep pass marks. */
const SWEEP_LIMIT = 20;

export class SlackScheduleError extends Error {
  override name = "SlackScheduleError";
}

export type SlackSchedule = {
  id: string;
  agentId: string;
  text: string;
  scheduledFor: string;
  status: "pending" | "sent" | "scheduled" | "failed";
  error: string | null;
  providerId: string | null;
  createdAt: string;
};

type Row = typeof botSendActions.$inferSelect;

function toSchedule(row: Row): SlackSchedule {
  return {
    id: row.id,
    agentId: row.agentId,
    text: row.summary ?? "",
    scheduledFor: (row.scheduledFor ?? row.createdAt).toISOString(),
    status: row.status as SlackSchedule["status"],
    error: row.error,
    providerId: row.providerId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function parseSlackScheduleInput(input: unknown): {
  agentId: string;
  text: string;
  scheduledFor: Date;
} {
  if (!input || typeof input !== "object") {
    throw new SlackScheduleError(
      "Send a Slack message, a Bot and a time to post it.",
    );
  }
  const body = input as Record<string, unknown>;
  const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const at =
    typeof body.scheduledFor === "string"
      ? Date.parse(body.scheduledFor)
      : Number.NaN;
  if (!agentId || agentId.length > 200) {
    throw new SlackScheduleError(
      "Choose the Bot that should post the message.",
    );
  }
  if (!text || text.length > MAX_SLACK_SCHEDULE_TEXT) {
    throw new SlackScheduleError(
      `A scheduled Slack message needs text of at most ${MAX_SLACK_SCHEDULE_TEXT} characters.`,
    );
  }
  if (!Number.isFinite(at)) {
    throw new SlackScheduleError(
      "A scheduled Slack message needs a valid time.",
    );
  }
  if (at < Date.now() - 60_000) {
    throw new SlackScheduleError(
      "That time is in the past; schedule the message for later.",
    );
  }
  if (at > Date.now() + MAX_SLACK_SCHEDULE_AHEAD_MS) {
    throw new SlackScheduleError(
      "A Slack message can be scheduled at most a year ahead.",
    );
  }
  return { agentId, text, scheduledFor: new Date(at) };
}

export type SlackScheduleStore = {
  create(input: {
    ownerUserId: string;
    agentId: string;
    text: string;
    scheduledFor: Date;
    /** Slack's `scheduled_message_id`, returned by `chat.scheduleMessage`. */
    providerId?: string;
  }): Promise<SlackSchedule>;
  list(ownerUserId: string, limit?: number): Promise<SlackSchedule[]>;
  cancel(ownerUserId: string, id: string): Promise<boolean>;
  /** Due rows moved to `pending` (claimed) for one sweep pass. */
  claimDue(
    now: Date,
    limit?: number,
  ): Promise<{ id: string; agentId: string; text: string }[]>;
  finish(
    id: string,
    outcome: { status: "sent" | "failed"; providerId?: string; error?: string },
  ): Promise<void>;
};

export function createSlackScheduleStore(
  database: Database,
): SlackScheduleStore {
  return {
    async create(input) {
      const [row] = await database
        .insert(botSendActions)
        .values({
          id: `slack_schedule_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          agentId: input.agentId,
          kind: "slack_schedule",
          target: SLACK_SCHEDULE_TARGET,
          status: "scheduled",
          providerId: input.providerId ?? null,
          scheduledFor: input.scheduledFor,
          summary: input.text.slice(0, MAX_SLACK_SCHEDULE_TEXT),
          updatedAt: new Date(),
        })
        .returning();
      if (!row)
        throw new SlackScheduleError("The Slack schedule could not be saved.");
      return toSchedule(row);
    },
    async list(ownerUserId, limit = 50) {
      const rows = await database
        .select()
        .from(botSendActions)
        .where(
          and(
            eq(botSendActions.ownerUserId, ownerUserId),
            eq(botSendActions.kind, "slack_schedule"),
          ),
        )
        .orderBy(botSendActions.scheduledFor)
        .limit(Math.min(Math.max(limit, 1), 200));
      return rows.map(toSchedule);
    },
    async cancel(ownerUserId, id) {
      const removed = await database
        .update(botSendActions)
        .set({
          status: "failed",
          error: "cancelled by the owner",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(botSendActions.ownerUserId, ownerUserId),
            eq(botSendActions.id, id),
            eq(botSendActions.kind, "slack_schedule"),
            eq(botSendActions.status, "scheduled"),
          ),
        )
        .returning({ id: botSendActions.id });
      return removed.length > 0;
    },
    async claimDue(now, limit = SWEEP_LIMIT) {
      // One statement claims and moves to `pending`, so two sweeps never post one schedule twice.
      const claimed = (await database.execute(sql`
        update bot_send_actions
        set status = 'pending', updated_at = now()
        where id in (
          select id from bot_send_actions
          where kind = 'slack_schedule' and status = 'scheduled'
            and scheduled_for <= ${now}
          order by scheduled_for asc
          limit ${limit}
          for update skip locked
        )
        returning id, agent_id, summary
      `)) as unknown as {
        id: string;
        agent_id: string;
        summary: string | null;
      }[];
      return claimed.map((row) => ({
        id: row.id,
        agentId: row.agent_id,
        text: row.summary ?? "",
      }));
    },
    async finish(id, outcome) {
      await database
        .update(botSendActions)
        .set({
          status: outcome.status,
          providerId: outcome.providerId ?? null,
          error: outcome.error?.slice(0, 400) ?? null,
          updatedAt: new Date(),
        })
        .where(eq(botSendActions.id, id));
    },
  };
}

/**
 * G30: ask Slack to schedule the message now, through the sender's `chat.scheduleMessage` path.
 * The provider id is Slack's `scheduled_message_id`. A refusal (no bot token, no channel, Slack
 * said no) throws `SlackScheduleError` so the route answers 400/502 instead of storing a row.
 */
export async function scheduleSlackMessage(input: {
  sender: SlackSender;
  text: string;
  scheduledFor: Date;
}): Promise<{ providerId: string }> {
  try {
    const result = await input.sender.send({
      text: input.text,
      scheduledFor: input.scheduledFor,
    });
    return { providerId: result.id };
  } catch (error) {
    if (error instanceof SlackSendError) {
      throw new SlackScheduleError(error.message);
    }
    throw new SlackScheduleError("Slack could not schedule the message.");
  }
}

/**
 * G30 sweep: Slack posts a scheduled message at its `post_at` itself, so there is nothing for
 * this deployment to send. Rows whose moment has passed are marked `sent` here so the list stops
 * showing them as waiting; a row left `scheduled` past its time is still Slack's to deliver.
 */
export async function sweepDueSlackSchedules(input: {
  store: SlackScheduleStore;
  now?: Date;
}): Promise<{ marked: string[] }> {
  const due = await input.store.claimDue(input.now ?? new Date());
  const marked: string[] = [];
  for (const item of due) {
    await input.store.finish(item.id, { status: "sent" });
    marked.push(item.id);
  }
  return { marked };
}

/** Whether a schedule is due at `now` — pure, for the store's SQL and for tests. */
export function isSlackScheduleDue(scheduledFor: Date, now: Date): boolean {
  return scheduledFor.getTime() <= now.getTime();
}
