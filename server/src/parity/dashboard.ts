/**
 * G4 — multi-agent dashboard: concurrency caps, queue/interject mid-run, and `/compact`.
 *
 * `agent_runs` is the live view: one row per running agent holding an owner-scoped slot. The cap
 * is enforced by the store before insert, and the unique `(owner, slot) where running` index makes
 * a race between two replicas a database refusal rather than two runs in one slot.
 *
 * Interjections are queued against a run and delivered in order when the run reads them. `/compact`
 * summarises a thread's context and records the snapshot (`context_compactions`) so the next turn
 * and a trace replay can see what was folded away.
 */
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import {
  agentInterjections,
  agentRuns,
  contextCompactions,
} from "../db/schema/parity";
import { audit, jsonBody, type RequireUser } from "./common";

export const DEFAULT_MAX_RUNNING = 4;
export const MAX_RUNNING_CEILING = 32;
export const MAX_INTERJECTION = 4000;
export const MAX_COMPACT_MESSAGES = 200;

export type AgentRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type AgentRunRecord = {
  id: string;
  agentId: string;
  channelId: string | null;
  threadId: string | null;
  slot: number;
  status: AgentRunStatus;
  summary: string;
  startedAt: string;
  finishedAt: string | null;
};

export type InterjectionRecord = {
  id: string;
  runId: string;
  text: string;
  kind: "queue" | "interject";
  deliveredAt: string | null;
  createdAt: string;
};

export type CompactionRecord = {
  id: string;
  threadId: string;
  channelId: string | null;
  summary: string;
  messageCount: number;
  tokensBefore: number;
  tokensAfter: number;
  createdAt: string;
};

type AgentRunRow = typeof agentRuns.$inferSelect;
function toRun(row: AgentRunRow): AgentRunRecord {
  return {
    id: row.id,
    agentId: row.agentId,
    channelId: row.channelId,
    threadId: row.threadId,
    slot: row.slot,
    status: row.status,
    summary: row.summary,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}
type InterjectionRow = typeof agentInterjections.$inferSelect;
function toInterjection(row: InterjectionRow): InterjectionRecord {
  return {
    id: row.id,
    runId: row.runId,
    text: row.text,
    kind: row.kind,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
type CompactionRow = typeof contextCompactions.$inferSelect;
function toCompaction(row: CompactionRow): CompactionRecord {
  return {
    id: row.id,
    threadId: row.threadId,
    channelId: row.channelId,
    summary: row.summary,
    messageCount: row.messageCount,
    tokensBefore: row.tokensBefore,
    tokensAfter: row.tokensAfter,
    createdAt: row.createdAt.toISOString(),
  };
}

export class DashboardRefusedError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 429 | 503 = 400,
  ) {
    super(message);
    this.name = "DashboardRefusedError";
  }
}

export type DashboardStore = {
  /** Claim the first free slot for an owner, or refuse when the cap is reached. */
  claim(input: {
    ownerUserId: string;
    agentId: string;
    channelId?: string | null;
    threadId?: string | null;
    summary?: string;
    maxRunning: number;
  }): Promise<AgentRunRecord>;
  get(ownerUserId: string, id: string): Promise<AgentRunRecord | null>;
  listRunning(ownerUserId: string): Promise<AgentRunRecord[]>;
  finish(
    ownerUserId: string,
    id: string,
    status: "completed" | "failed" | "cancelled",
  ): Promise<AgentRunRecord | null>;
  interject(input: {
    ownerUserId: string;
    runId: string;
    text: string;
    kind: "queue" | "interject";
  }): Promise<InterjectionRecord>;
  interjections(
    ownerUserId: string,
    runId: string,
  ): Promise<InterjectionRecord[]>;
  /** Mark pending interjections delivered and return them in order. */
  deliverPending(
    ownerUserId: string,
    runId: string,
  ): Promise<InterjectionRecord[]>;
  recordCompaction(input: {
    ownerUserId: string;
    threadId: string;
    channelId?: string | null;
    summary: string;
    messageCount: number;
    tokensBefore: number;
    tokensAfter: number;
  }): Promise<CompactionRecord>;
  latestCompaction(
    ownerUserId: string,
    threadId: string,
  ): Promise<CompactionRecord | null>;
};

export function createDashboardStore(database: Database): DashboardStore {
  return {
    async claim(input) {
      const maxRunning = Math.min(
        Math.max(input.maxRunning, 1),
        MAX_RUNNING_CEILING,
      );
      // Serialise claims per owner so the slot choice is atomic across replicas.
      return database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`agent_runs:${input.ownerUserId}`}))`,
        );
        const [countRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.ownerUserId, input.ownerUserId),
              eq(agentRuns.status, "running"),
            ),
          );
        if ((countRow?.count ?? 0) >= maxRunning) {
          throw new DashboardRefusedError(
            `At most ${maxRunning} agents may run at once. Finish one or raise the concurrency cap.`,
            429,
          );
        }
        const [used] = await tx
          .select({
            slots: sql<number[]>`coalesce(array_agg(${agentRuns.slot}), '{}')`,
          })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.ownerUserId, input.ownerUserId),
              eq(agentRuns.status, "running"),
            ),
          );
        const taken = new Set(used?.slots ?? []);
        let slot = 0;
        while (taken.has(slot)) slot++;
        const [row] = await tx
          .insert(agentRuns)
          .values({
            id: `run_${crypto.randomUUID()}`,
            ownerUserId: input.ownerUserId,
            agentId: input.agentId,
            channelId: input.channelId ?? null,
            threadId: input.threadId ?? null,
            slot,
            status: "running",
            summary: input.summary ?? "",
            startedAt: new Date(),
            finishedAt: null,
          })
          .returning();
        if (!row) throw new Error("The run could not be recorded.");
        return toRun(row);
      });
    },
    async get(ownerUserId, id) {
      const [row] = await database
        .select()
        .from(agentRuns)
        .where(
          and(eq(agentRuns.id, id), eq(agentRuns.ownerUserId, ownerUserId)),
        )
        .limit(1);
      return row ? toRun(row) : null;
    },
    async listRunning(ownerUserId) {
      const rows = await database
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.ownerUserId, ownerUserId),
            eq(agentRuns.status, "running"),
          ),
        )
        .orderBy(asc(agentRuns.slot));
      return rows.map(toRun);
    },
    async finish(ownerUserId, id, status) {
      const [row] = await database
        .update(agentRuns)
        .set({ status, finishedAt: new Date() })
        .where(
          and(
            eq(agentRuns.id, id),
            eq(agentRuns.ownerUserId, ownerUserId),
            eq(agentRuns.status, "running"),
          ),
        )
        .returning();
      return row ? toRun(row) : null;
    },
    async interject(input) {
      const [row] = await database
        .insert(agentInterjections)
        .values({
          id: `interject_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          runId: input.runId,
          text: input.text,
          kind: input.kind,
          deliveredAt: null,
          createdAt: new Date(),
        })
        .returning();
      if (!row) throw new Error("The interjection could not be recorded.");
      return toInterjection(row);
    },
    async interjections(ownerUserId, runId) {
      const rows = await database
        .select()
        .from(agentInterjections)
        .where(
          and(
            eq(agentInterjections.runId, runId),
            eq(agentInterjections.ownerUserId, ownerUserId),
          ),
        )
        .orderBy(asc(agentInterjections.createdAt));
      return rows.map(toInterjection);
    },
    async deliverPending(ownerUserId, runId) {
      return database.transaction(async (tx) => {
        const pending = await tx
          .select()
          .from(agentInterjections)
          .where(
            and(
              eq(agentInterjections.runId, runId),
              eq(agentInterjections.ownerUserId, ownerUserId),
              isNull(agentInterjections.deliveredAt),
            ),
          )
          .orderBy(asc(agentInterjections.createdAt));
        if (pending.length === 0) return [];
        const ids = pending.map((row) => row.id);
        await tx
          .update(agentInterjections)
          .set({ deliveredAt: new Date() })
          .where(sql`${agentInterjections.id} IN ${ids}`);
        return pending.map((row) => ({
          ...toInterjection(row),
          deliveredAt: new Date().toISOString(),
        }));
      });
    },
    async recordCompaction(input) {
      const [row] = await database
        .insert(contextCompactions)
        .values({
          id: `compact_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          threadId: input.threadId,
          channelId: input.channelId ?? null,
          summary: input.summary,
          messageCount: input.messageCount,
          tokensBefore: input.tokensBefore,
          tokensAfter: input.tokensAfter,
          createdAt: new Date(),
        })
        .returning();
      if (!row) throw new Error("The compaction could not be recorded.");
      return toCompaction(row);
    },
    async latestCompaction(ownerUserId, threadId) {
      const [row] = await database
        .select()
        .from(contextCompactions)
        .where(
          and(
            eq(contextCompactions.threadId, threadId),
            eq(contextCompactions.ownerUserId, ownerUserId),
          ),
        )
        .orderBy(desc(contextCompactions.createdAt))
        .limit(1);
      return row ? toCompaction(row) : null;
    },
  };
}

/** A rough token estimate: ~4 characters per token, rounded up. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Build the compaction prompt for a transcript. */
export function compactionPrompt(
  messages: readonly { role: string; text: string }[],
): string {
  const lines = messages
    .slice(-MAX_COMPACT_MESSAGES)
    .map((message) => `${message.role}: ${message.text.slice(0, 4000)}`)
    .join("\n\n");
  return [
    "Summarise this conversation into a compact context that preserves decisions, facts, open questions and constraints. Keep names, numbers and commitments exact.",
    "",
    lines,
  ].join("\n");
}

export type CompactSummarizer = (prompt: string) => Promise<string>;

/** Fallback summary when no model is configured: a truncated transcript digest. */
export function fallbackSummary(
  messages: readonly { role: string; text: string }[],
): string {
  const lines = messages
    .slice(-20)
    .map((message) => `${message.role}: ${message.text.slice(0, 200)}`);
  return `Earlier conversation summary (${messages.length} messages):\n${lines.join("\n")}`.slice(
    0,
    4000,
  );
}

export type DashboardRoutesDeps = {
  store: DashboardStore;
  auditStore?: AuditStore;
  /** Per-owner concurrency cap; absent uses the default. */
  maxRunning?: (ownerUserId: string) => Promise<number> | number;
  /** Optional summariser for `/compact`; absent uses a deterministic digest. */
  summarize?: CompactSummarizer;
  /** Optional thread reader for `/compact`; returns messages to fold. */
  readThread?: (
    ownerUserId: string,
    threadId: string,
  ) => Promise<{ role: string; text: string }[]>;
};

const claimSchema = z.object({
  agentId: z.string().trim().min(1).max(200),
  channelId: z.string().trim().min(1).max(200).optional(),
  threadId: z.string().trim().min(1).max(200).optional(),
  summary: z.string().max(500).optional(),
});

const interjectSchema = z.object({
  text: z.string().trim().min(1).max(MAX_INTERJECTION),
  kind: z.enum(["queue", "interject"]).optional(),
});

const compactSchema = z.object({
  threadId: z.string().trim().min(1).max(200),
  channelId: z.string().trim().min(1).max(200).optional(),
  messages: z
    .array(
      z.object({
        role: z.string().min(1).max(40),
        text: z.string().max(8000),
      }),
    )
    .max(MAX_COMPACT_MESSAGES)
    .optional(),
});

export function createDashboardRoutes(
  deps: DashboardRoutesDeps,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const owner = context.var.actor.id;
    const running = await deps.store.listRunning(owner);
    const cap = (await deps.maxRunning?.(owner)) ?? DEFAULT_MAX_RUNNING;
    return context.json({ running, cap });
  });

  routes.post("/runs", requireUser, async (context) => {
    const parsed = claimSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json({ error: "An agentId is required." }, 400);
    }
    const owner = context.var.actor.id;
    const cap = (await deps.maxRunning?.(owner)) ?? DEFAULT_MAX_RUNNING;
    try {
      const run = await deps.store.claim({
        ownerUserId: owner,
        agentId: parsed.data.agentId,
        ...(parsed.data.channelId ? { channelId: parsed.data.channelId } : {}),
        ...(parsed.data.threadId ? { threadId: parsed.data.threadId } : {}),
        ...(parsed.data.summary ? { summary: parsed.data.summary } : {}),
        maxRunning: cap,
      });
      await audit(deps.auditStore, {
        eventType: "configuration.changed",
        targetType: "agent_run",
        targetId: run.id,
        actorUserId: owner,
        payload: { agentId: run.agentId, slot: run.slot, cap },
      });
      return context.json({ run }, 201);
    } catch (error) {
      if (error instanceof DashboardRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  routes.post("/runs/:id/finish", requireUser, async (context) => {
    const body = await jsonBody(context.req.raw);
    const status =
      body?.status === "failed" || body?.status === "cancelled"
        ? body.status
        : "completed";
    const run = await deps.store.finish(
      context.var.actor.id,
      context.req.param("id"),
      status,
    );
    if (!run) return context.json({ error: "That run is not running." }, 404);
    return context.json({ run });
  });

  routes.get("/runs/:id/interjections", requireUser, async (context) => {
    const owner = context.var.actor.id;
    const id = context.req.param("id");
    const run = await deps.store.get(owner, id);
    if (!run) return context.json({ error: "That run was not found." }, 404);
    const interjections = await deps.store.interjections(owner, id);
    return context.json({ interjections });
  });

  routes.post("/runs/:id/interject", requireUser, async (context) => {
    const parsed = interjectSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json({ error: "A message is required." }, 400);
    }
    const owner = context.var.actor.id;
    const id = context.req.param("id");
    const run = await deps.store.get(owner, id);
    if (!run) return context.json({ error: "That run was not found." }, 404);
    if (run.status !== "running") {
      return context.json({ error: "That run has already finished." }, 409);
    }
    const interjection = await deps.store.interject({
      ownerUserId: owner,
      runId: id,
      text: parsed.data.text,
      kind: parsed.data.kind ?? "queue",
    });
    await audit(deps.auditStore, {
      eventType: "configuration.changed",
      targetType: "agent_run",
      targetId: id,
      actorUserId: owner,
      payload: {
        kind: interjection.kind,
        characters: interjection.text.length,
      },
    });
    return context.json({ interjection }, 201);
  });

  routes.post("/runs/:id/deliver", requireUser, async (context) => {
    const owner = context.var.actor.id;
    const id = context.req.param("id");
    const run = await deps.store.get(owner, id);
    if (!run) return context.json({ error: "That run was not found." }, 404);
    const delivered = await deps.store.deliverPending(owner, id);
    return context.json({ delivered });
  });

  /** `/compact` — summarise a thread's context and record the snapshot. */
  routes.post("/compact", requireUser, async (context) => {
    const parsed = compactSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json({ error: "A threadId is required." }, 400);
    }
    const owner = context.var.actor.id;
    const { threadId, channelId, messages } = parsed.data;
    let source = messages;
    if (!source && deps.readThread) {
      source = await deps.readThread(owner, threadId).catch(() => undefined);
    }
    if (!source) {
      return context.json(
        {
          error:
            "No messages to compact: send messages or configure a thread reader.",
        },
        400,
      );
    }
    if (source.length === 0) {
      return context.json({ error: "There is nothing to compact." }, 400);
    }
    const before = estimateTokens(source.map((m) => m.text).join("\n"));
    const summary = deps.summarize
      ? await deps.summarize(compactionPrompt(source))
      : fallbackSummary(source);
    const after = estimateTokens(summary);
    const compaction = await deps.store.recordCompaction({
      ownerUserId: owner,
      threadId,
      ...(channelId ? { channelId } : {}),
      summary,
      messageCount: source.length,
      tokensBefore: before,
      tokensAfter: after,
    });
    await audit(deps.auditStore, {
      eventType: "configuration.changed",
      targetType: "context_compaction",
      targetId: compaction.id,
      actorUserId: owner,
      payload: {
        threadId,
        messageCount: compaction.messageCount,
        tokensBefore: before,
        tokensAfter: after,
      },
    });
    return context.json({ compaction }, 201);
  });

  routes.get("/compact/:threadId", requireUser, async (context) => {
    const compaction = await deps.store.latestCompaction(
      context.var.actor.id,
      context.req.param("threadId"),
    );
    return context.json({ compaction });
  });

  return routes;
}
