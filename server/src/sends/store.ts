/**
 * The send ledger (see `../db/schema/sends.ts`): what this deployment's Bots have actually sent.
 *
 * Two questions are answered here and nowhere else. The per-user per-day cap is counted from these
 * rows, so a restart or a second replica counts the same sends rather than starting fresh; and a
 * row is written for every send that left the deployment, so "what did that Bot email" has an
 * answer that does not depend on a provider's own history.
 *
 * CAPS COUNT UTC DAYS, on purpose. A quiet-hours window needs the person's local clock, because it
 * is about waking somebody; a send cap is about volume, and the deployment already reports its
 * numbers in one clock. Two clocks for one table would be a bug generator, not flexibility.
 */
import { randomUUID } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { botSendActions, botSends } from "../db/schema/sends";

/** The kind of a send, the same vocabulary the table's check constraint holds. */
export type SendKind =
  | "email"
  | "slack"
  | "phone"
  | "imessage"
  | "gmail"
  | "outlook";

/** The kind of a durable first-party send action (G25), as `bot_send_actions.kind` holds it. */
export type SendActionKind =
  | "phone_call"
  | "imessage"
  | "gmail"
  | "outlook"
  | "slack_schedule";

export function createSendsStore(database: Database) {
  return {
    /** How many sends of one kind this person's Bots have made today (UTC day). */
    async countToday(
      ownerUserId: string,
      kind: SendKind,
      now: Date,
    ): Promise<number> {
      const dayStart = new Date(now);
      dayStart.setUTCHours(0, 0, 0, 0);
      const [row] = await database
        .select({ count: sql<number>`count(*)::int` })
        .from(botSends)
        .where(
          and(
            eq(botSends.ownerUserId, ownerUserId),
            eq(botSends.kind, kind),
            gte(botSends.createdAt, dayStart),
          ),
        );
      return row?.count ?? 0;
    },
    /** One send that left the deployment. Written after the provider accepted it. */
    async record(input: {
      ownerUserId: string;
      agentId: string;
      kind: SendKind;
      target: string;
      providerId: string | null;
    }): Promise<void> {
      await database.insert(botSends).values({
        id: randomUUID(),
        ownerUserId: input.ownerUserId,
        agentId: input.agentId,
        kind: input.kind,
        target: input.target.slice(0, 500),
        providerId: input.providerId?.slice(0, 500) ?? null,
      });
    },
    /**
     * Open a durable action row before the provider is asked (G25). A crash mid-call leaves the
     * row `pending` rather than losing the fact that a send was attempted.
     */
    async startAction(input: {
      ownerUserId: string;
      agentId: string;
      kind: SendActionKind;
      target: string;
      scheduledFor?: Date | null;
      summary?: string | null;
    }): Promise<{ id: string }> {
      const id = randomUUID();
      await database.insert(botSendActions).values({
        id,
        ownerUserId: input.ownerUserId,
        agentId: input.agentId,
        kind: input.kind,
        target: input.target.slice(0, 500),
        status: "pending",
        scheduledFor: input.scheduledFor ?? null,
        summary: input.summary?.slice(0, 300) ?? null,
        error: null,
      });
      return { id };
    },
    /** Move an action row to its outcome. Written after the provider answered. */
    async finishAction(
      id: string,
      outcome: {
        status: "sent" | "scheduled" | "failed";
        providerId?: string | null;
        error?: string | null;
      },
    ): Promise<void> {
      await database
        .update(botSendActions)
        .set({
          status: outcome.status,
          providerId: outcome.providerId?.slice(0, 500) ?? null,
          error: outcome.error?.slice(0, 400) ?? null,
          updatedAt: new Date(),
        })
        .where(eq(botSendActions.id, id));
    },
    /** The recent actions for one person, newest first — the read behind any send history UI. */
    async listActions(ownerUserId: string, limit = 50) {
      return database
        .select()
        .from(botSendActions)
        .where(eq(botSendActions.ownerUserId, ownerUserId))
        .orderBy(sql`${botSendActions.createdAt} desc`)
        .limit(Math.min(200, Math.max(1, limit)));
    },
  };
}

export type SendsStore = ReturnType<typeof createSendsStore>;
