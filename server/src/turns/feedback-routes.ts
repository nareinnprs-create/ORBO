/**
 * Turn feedback: the two thumbs under a finished answer (D3 post-turn micro-survey).
 *
 * The transcript held the vote in browser state because no endpoint existed; this is the
 * endpoint it can persist to. One row per `(owner, messageId)`: a second press on the same
 * answer replaces the choice (the transcript only shows one vote), and a press on another
 * answer adds a row. Owner-scoped on every read and write, so one person's answer ids are
 * never visible to another's.
 */
import { desc, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { turnFeedback } from "../db/schema";

export type TurnFeedbackRecord = {
  id: string;
  ownerUserId: string;
  messageId: string;
  agentId: string | null;
  threadId: string | null;
  vote: "up" | "down";
  createdAt: Date;
  updatedAt: Date;
};

export type TurnFeedbackStore = {
  record(input: {
    ownerUserId: string;
    messageId: string;
    agentId: string | null;
    threadId: string | null;
    vote: "up" | "down";
  }): Promise<TurnFeedbackRecord>;
  list(ownerUserId: string): Promise<TurnFeedbackRecord[]>;
};

const voteInput = z
  .object({
    messageId: z.string().trim().min(1).max(200),
    vote: z.enum(["up", "down"]),
    agentId: z.string().trim().min(1).max(128).optional(),
    threadId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export function createTurnFeedbackStore(database: Database): TurnFeedbackStore {
  return {
    async record(input) {
      const at = new Date();
      const [row] = await database
        .insert(turnFeedback)
        .values({
          id: crypto.randomUUID(),
          ownerUserId: input.ownerUserId,
          messageId: input.messageId,
          agentId: input.agentId,
          threadId: input.threadId,
          vote: input.vote,
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoUpdate({
          target: [turnFeedback.ownerUserId, turnFeedback.messageId],
          set: { vote: input.vote, updatedAt: at },
        })
        .returning();
      if (!row) throw new Error("turn-feedback insert returned no row.");
      return row;
    },
    async list(ownerUserId) {
      return database
        .select()
        .from(turnFeedback)
        .where(eq(turnFeedback.ownerUserId, ownerUserId))
        .orderBy(desc(turnFeedback.createdAt))
        .limit(200);
    },
  };
}

function dto(row: TurnFeedbackRecord) {
  return {
    id: row.id,
    messageId: row.messageId,
    agentId: row.agentId,
    threadId: row.threadId,
    vote: row.vote,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createTurnFeedbackRoutes(
  store: TurnFeedbackStore,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser, bodyLimit({ maxSize: 8_192 }));

  routes.get("/", async (context) =>
    context.json({
      feedback: (await store.list(context.var.actor.id)).map(dto),
    }),
  );

  routes.post("/", async (context) => {
    const raw = await context.req.json().catch(() => null);
    const parsed = voteInput.safeParse(raw);
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid vote." },
        400,
      );
    }
    const row = await store.record({
      ownerUserId: context.var.actor.id,
      messageId: parsed.data.messageId,
      agentId: parsed.data.agentId ?? null,
      threadId: parsed.data.threadId ?? null,
      vote: parsed.data.vote,
    });
    return context.json({ feedback: dto(row) }, 201);
  });

  return routes;
}
