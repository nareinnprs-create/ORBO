/**
 * G2 — subagents: parallel delegation with messaging, per-subagent transcripts and a budget.
 *
 * A subagent is a child run of a parent (a Bot, or another subagent). It gets its own thread
 * (`threadId`), its own transcript and a delegation budget: the number of children the parent may
 * still spawn. Messages flow both ways — a parent sends work (`in`), the subagent reports back
 * (`out`) — and a message to a running subagent is delivered as an interjection.
 *
 * The execution primitive is injected (`run`) so the route layer is testable without a model; the
 * production wiring binds it to the runtime's headless turn path.
 */
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { subagentMessages, subagents } from "../db/schema/parity";
import type { TaskLedger } from "../work/tasks";
import { audit, failure, jsonBody, type RequireUser } from "./common";

export const SUBAGENT_PRODUCER_KIND = "subagent";
export const MAX_SUBAGENT_BUDGET = 20;
export const DEFAULT_SUBAGENT_BUDGET = 3;
export const MAX_SUBAGENTS_PER_PARENT = 20;
export const MAX_SUBAGENT_MESSAGE = 8000;

export type SubagentStatus = "queued" | "running" | "completed" | "failed";
export type SubagentRecord = {
  id: string;
  parentId: string | null;
  agentId: string;
  channelId: string | null;
  threadId: string;
  title: string;
  status: SubagentStatus;
  budget: number;
  transcript: { role: "user" | "assistant"; text: string }[];
  result: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};
export type SubagentMessageRecord = {
  id: string;
  subagentId: string;
  direction: "in" | "out";
  text: string;
  createdAt: string;
};

type SubagentRow = typeof subagents.$inferSelect;
function toRecord(row: SubagentRow): SubagentRecord {
  return {
    id: row.id,
    parentId: row.parentId,
    agentId: row.agentId,
    channelId: row.channelId,
    threadId: row.threadId,
    title: row.title,
    status: row.status,
    budget: row.budget,
    transcript: Array.isArray(row.transcript)
      ? (row.transcript as SubagentRecord["transcript"])
      : [],
    result: row.result,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class SubagentRefusedError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 503 = 400,
  ) {
    super(message);
    this.name = "SubagentRefusedError";
  }
}

export type SubagentStore = {
  create(input: {
    ownerUserId: string;
    parentId?: string | null;
    agentId: string;
    channelId?: string | null;
    threadId: string;
    title: string;
    budget?: number;
  }): Promise<SubagentRecord>;
  get(ownerUserId: string, id: string): Promise<SubagentRecord | null>;
  list(
    ownerUserId: string,
    options?: { parentId?: string | null; limit?: number },
  ): Promise<SubagentRecord[]>;
  /** Children of a parent (or top-level subagents when parentId is null). */
  children(
    ownerUserId: string,
    parentId: string | null,
  ): Promise<SubagentRecord[]>;
  update(
    ownerUserId: string,
    id: string,
    patch: {
      status?: SubagentStatus;
      transcript?: SubagentRecord["transcript"];
      result?: string | null;
      error?: string | null;
    },
  ): Promise<SubagentRecord | null>;
  /** Append a message to the subagent's inbox/outbox. */
  message(input: {
    ownerUserId: string;
    subagentId: string;
    direction: "in" | "out";
    text: string;
  }): Promise<SubagentMessageRecord>;
  messages(
    ownerUserId: string,
    subagentId: string,
  ): Promise<SubagentMessageRecord[]>;
  /** Count children already spawned under a parent for a budget check. */
  countChildren(ownerUserId: string, parentId: string | null): Promise<number>;
};

export function createSubagentStore(database: Database): SubagentStore {
  return {
    async create(input) {
      const now = new Date();
      const [row] = await database
        .insert(subagents)
        .values({
          id: `subagent_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          parentId: input.parentId ?? null,
          agentId: input.agentId,
          channelId: input.channelId ?? null,
          threadId: input.threadId,
          title: input.title,
          status: "queued",
          budget: input.budget ?? DEFAULT_SUBAGENT_BUDGET,
          transcript: [],
          result: null,
          error: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!row) throw new Error("The subagent could not be created.");
      return toRecord(row);
    },
    async get(ownerUserId, id) {
      const [row] = await database
        .select()
        .from(subagents)
        .where(
          and(eq(subagents.id, id), eq(subagents.ownerUserId, ownerUserId)),
        )
        .limit(1);
      return row ? toRecord(row) : null;
    },
    async list(ownerUserId, options) {
      const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
      const rows = await database
        .select()
        .from(subagents)
        .where(
          options?.parentId === undefined
            ? eq(subagents.ownerUserId, ownerUserId)
            : and(
                eq(subagents.ownerUserId, ownerUserId),
                options.parentId === null
                  ? isNull(subagents.parentId)
                  : eq(subagents.parentId, options.parentId),
              ),
        )
        .orderBy(desc(subagents.createdAt))
        .limit(limit);
      return rows.map(toRecord);
    },
    async children(ownerUserId, parentId) {
      const rows = await database
        .select()
        .from(subagents)
        .where(
          and(
            eq(subagents.ownerUserId, ownerUserId),
            parentId === null
              ? isNull(subagents.parentId)
              : eq(subagents.parentId, parentId),
          ),
        )
        .orderBy(asc(subagents.createdAt));
      return rows.map(toRecord);
    },
    async update(ownerUserId, id, patch) {
      const [row] = await database
        .update(subagents)
        .set({
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.transcript !== undefined
            ? { transcript: patch.transcript }
            : {}),
          ...(patch.result !== undefined ? { result: patch.result } : {}),
          ...(patch.error !== undefined ? { error: patch.error } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(eq(subagents.id, id), eq(subagents.ownerUserId, ownerUserId)),
        )
        .returning();
      return row ? toRecord(row) : null;
    },
    async message(input) {
      const [row] = await database
        .insert(subagentMessages)
        .values({
          id: `subagent_msg_${crypto.randomUUID()}`,
          subagentId: input.subagentId,
          ownerUserId: input.ownerUserId,
          direction: input.direction,
          text: input.text,
          createdAt: new Date(),
        })
        .returning();
      if (!row) throw new Error("The message could not be recorded.");
      return {
        id: row.id,
        subagentId: row.subagentId,
        direction: row.direction,
        text: row.text,
        createdAt: row.createdAt.toISOString(),
      };
    },
    async messages(ownerUserId, subagentId) {
      const rows = await database
        .select()
        .from(subagentMessages)
        .where(
          and(
            eq(subagentMessages.subagentId, subagentId),
            eq(subagentMessages.ownerUserId, ownerUserId),
          ),
        )
        .orderBy(asc(subagentMessages.createdAt));
      return rows.map((row) => ({
        id: row.id,
        subagentId: row.subagentId,
        direction: row.direction,
        text: row.text,
        createdAt: row.createdAt.toISOString(),
      }));
    },
    async countChildren(ownerUserId, parentId) {
      const [row] = await database
        .select({ count: sql<number>`count(*)::int` })
        .from(subagents)
        .where(
          and(
            eq(subagents.ownerUserId, ownerUserId),
            parentId === null
              ? isNull(subagents.parentId)
              : eq(subagents.parentId, parentId),
          ),
        );
      return row?.count ?? 0;
    },
  };
}

/** The work one subagent does: given its title and the parent's first message, answer. */
export type SubagentRunner = (input: {
  ownerUserId: string;
  agentId: string;
  threadId: string;
  title: string;
  instruction: string;
  /** Prior messages in the child's conversation, oldest first. */
  transcript: SubagentRecord["transcript"];
  signal?: AbortSignal;
}) => Promise<{ text: string }>;

export type SubagentServiceDeps = {
  store: SubagentStore;
  auditStore?: AuditStore;
  ledger?: TaskLedger;
  runner?: SubagentRunner;
  /** How many subagents may run at once for one owner. */
  maxConcurrent?: number;
  /** Mint a thread id for a child; defaults to a random id. */
  mintThreadId?: () => string;
};

export function createSubagentService(deps: SubagentServiceDeps) {
  const maxConcurrent = Math.max(deps.maxConcurrent ?? 4, 1);
  const mintThreadId =
    deps.mintThreadId ?? (() => `subagent-thread-${crypto.randomUUID()}`);
  const running = new Map<string, number>();

  async function withSlot<T>(
    ownerUserId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    while ((running.get(ownerUserId) ?? 0) >= maxConcurrent) {
      await Bun.sleep(10);
    }
    running.set(ownerUserId, (running.get(ownerUserId) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const next = (running.get(ownerUserId) ?? 1) - 1;
      if (next <= 0) running.delete(ownerUserId);
      else running.set(ownerUserId, next);
    }
  }

  async function executeSubagent(
    ownerUserId: string,
    subagent: SubagentRecord,
    instruction: string,
  ): Promise<SubagentRecord> {
    const started = await deps.store.update(ownerUserId, subagent.id, {
      status: "running",
    });
    let ledgerRunId: string | null = null;
    if (deps.ledger) {
      try {
        const offered = await deps.ledger.offer({
          key: `subagent:${ownerUserId}:${subagent.id}`,
          producer: { kind: SUBAGENT_PRODUCER_KIND, id: subagent.agentId },
          scheduledFor: new Date(),
        });
        if (offered.task.status === "open") {
          const run = await deps.ledger.startRun(offered.task.id);
          ledgerRunId = run.id;
        }
      } catch {
        // Ledger optional; the subagent row is the record.
      }
    }
    try {
      if (!deps.runner) {
        throw new SubagentRefusedError(
          "Subagent execution is not configured on this deployment.",
          503,
        );
      }
      const reply = await withSlot(ownerUserId, () =>
        (deps.runner as SubagentRunner)({
          ownerUserId,
          agentId: subagent.agentId,
          threadId: subagent.threadId,
          title: subagent.title,
          instruction,
          transcript: subagent.transcript,
        }),
      );
      const _transcript = [
        ...subagent.transcript,
        { role: "user" as const, text: instruction },
        { role: "assistant" as const, text: reply.text },
      ];
      // Read the latest row: a message sent while running may have appended to the transcript.
      const latest =
        (await deps.store.get(ownerUserId, subagent.id)) ?? subagent;
      const mergedTranscript = [
        ...latest.transcript,
        { role: "user" as const, text: instruction },
        { role: "assistant" as const, text: reply.text },
      ];
      const finished =
        (await deps.store.update(ownerUserId, subagent.id, {
          status: "completed",
          transcript: mergedTranscript,
          result: reply.text,
        })) ?? (started as SubagentRecord);
      if (ledgerRunId) {
        await deps.ledger
          ?.finishRun(ledgerRunId, "succeeded")
          .catch(() => undefined);
        await deps.ledger
          ?.recordReceipt(ledgerRunId, {
            title: `Subagent finished: ${subagent.title}`,
            detail: reply.text.slice(0, 160),
          })
          .catch(() => undefined);
      }
      return finished;
    } catch (error) {
      const message = failure(error);
      const failed =
        (await deps.store.update(ownerUserId, subagent.id, {
          status: "failed",
          error: message,
        })) ?? (started as SubagentRecord);
      if (ledgerRunId) {
        await deps.ledger
          ?.finishRun(ledgerRunId, "failed", message)
          .catch(() => undefined);
      }
      return failed;
    }
  }

  return {
    store: deps.store,

    /** Spawn one or several children under a parent, within its delegation budget. */
    async spawn(
      ownerUserId: string,
      parentId: string | null,
      input: {
        agentId: string;
        title: string;
        instruction?: string;
        channelId?: string | null;
        budget?: number;
      },
    ): Promise<SubagentRecord> {
      let parentBudget: number | null = null;
      if (parentId) {
        const parent = await deps.store.get(ownerUserId, parentId);
        if (!parent)
          throw new SubagentRefusedError(
            "That parent subagent was not found.",
            404,
          );
        parentBudget = parent.budget;
      }
      const siblings = await deps.store.countChildren(ownerUserId, parentId);
      const cap = parentBudget ?? MAX_SUBAGENTS_PER_PARENT;
      if (siblings >= cap) {
        await audit(deps.auditStore, {
          eventType: "agent.handoff_refused",
          targetType: "subagent",
          targetId: parentId ?? ownerUserId,
          actorUserId: ownerUserId,
          payload: {
            reason: "delegation_budget",
            parentId,
            budget: cap,
            attempted: input.agentId,
          },
        });
        throw new SubagentRefusedError(
          `The delegation budget for this parent is ${cap} subagents.`,
          409,
        );
      }
      const created = await deps.store.create({
        ownerUserId,
        parentId,
        agentId: input.agentId,
        channelId: input.channelId ?? null,
        threadId: mintThreadId(),
        title: input.title,
        budget: Math.min(
          Math.max(input.budget ?? DEFAULT_SUBAGENT_BUDGET, 0),
          MAX_SUBAGENT_BUDGET,
        ),
      });
      await audit(deps.auditStore, {
        eventType: "agent.handoff_offered",
        targetType: "subagent",
        targetId: created.id,
        actorUserId: ownerUserId,
        payload: {
          parentId,
          agentId: created.agentId,
          title: created.title,
          budget: created.budget,
        },
      });
      const instruction = input.instruction?.trim();
      if (instruction) {
        await deps.store.message({
          ownerUserId,
          subagentId: created.id,
          direction: "in",
          text: instruction,
        });
        if (deps.runner) {
          void executeSubagent(ownerUserId, created, instruction).catch(
            () => undefined,
          );
        }
      }
      return (await deps.store.get(ownerUserId, created.id)) ?? created;
    },

    /** Run one subagent now, given the latest instruction in its inbox (or one supplied). */
    async run(
      ownerUserId: string,
      id: string,
      instruction?: string,
    ): Promise<SubagentRecord> {
      const subagent = await deps.store.get(ownerUserId, id);
      if (!subagent)
        throw new SubagentRefusedError("That subagent was not found.", 404);
      if (subagent.status === "running")
        throw new SubagentRefusedError(
          "That subagent is already running.",
          409,
        );
      // An explicit instruction, or the newest inbox message not already in the transcript.
      const answered = new Set(
        subagent.transcript
          .filter((entry) => entry.role === "user")
          .map((entry) => entry.text),
      );
      const inbox = instruction?.trim()
        ? instruction.trim()
        : (await deps.store.messages(ownerUserId, id))
            .filter(
              (message) =>
                message.direction === "in" && !answered.has(message.text),
            )
            .at(-1)?.text;
      if (!inbox)
        throw new SubagentRefusedError(
          "Send an instruction before running the subagent.",
          400,
        );
      return executeSubagent(ownerUserId, subagent, inbox);
    },

    /** Send a message to a subagent. A running subagent receives it as an interjection. */
    async send(
      ownerUserId: string,
      id: string,
      text: string,
    ): Promise<{ message: SubagentMessageRecord; subagent: SubagentRecord }> {
      const subagent = await deps.store.get(ownerUserId, id);
      if (!subagent)
        throw new SubagentRefusedError("That subagent was not found.", 404);
      const message = await deps.store.message({
        ownerUserId,
        subagentId: id,
        direction: "in",
        text,
      });
      if (subagent.status === "queued") {
        void executeSubagent(ownerUserId, subagent, text).catch(
          () => undefined,
        );
      } else if (subagent.status === "running") {
        const updated =
          (await deps.store.update(ownerUserId, id, {
            transcript: [
              ...subagent.transcript,
              { role: "user", text: `[interjection] ${text}` },
            ],
          })) ?? subagent;
        return { message, subagent: updated };
      }
      return {
        message,
        subagent: (await deps.store.get(ownerUserId, id)) ?? subagent,
      };
    },

    /** Record the subagent's own message back to its parent. */
    async reply(
      ownerUserId: string,
      id: string,
      text: string,
    ): Promise<SubagentMessageRecord> {
      const subagent = await deps.store.get(ownerUserId, id);
      if (!subagent)
        throw new SubagentRefusedError("That subagent was not found.", 404);
      return deps.store.message({
        ownerUserId,
        subagentId: id,
        direction: "out",
        text,
      });
    },

    async get(ownerUserId: string, id: string) {
      const subagent = await deps.store.get(ownerUserId, id);
      if (!subagent) return null;
      const messages = await deps.store.messages(ownerUserId, id);
      return { subagent, messages };
    },
  };
}

export type SubagentService = ReturnType<typeof createSubagentService>;

const spawnSchema = z.object({
  agentId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  instruction: z.string().trim().max(MAX_SUBAGENT_MESSAGE).optional(),
  channelId: z.string().trim().min(1).max(200).optional(),
  budget: z.number().int().min(0).max(MAX_SUBAGENT_BUDGET).optional(),
  /** Spawn several at once: one per agent id, each getting the same instruction. */
  parallel: z
    .array(
      z.object({
        agentId: z.string().trim().min(1).max(200),
        title: z.string().trim().min(1).max(200),
      }),
    )
    .max(10)
    .optional(),
});

export function createSubagentRoutes(
  service: SubagentService,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const url = new URL(context.req.url);
    const parentId = url.searchParams.get("parentId");
    const list = await service.store.list(context.var.actor.id, {
      ...(url.searchParams.has("parentId")
        ? { parentId: parentId || null }
        : {}),
    });
    return context.json({ subagents: list });
  });

  routes.post("/", requireUser, async (context) => {
    const parsed = spawnSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json(
        { error: "An agentId and a title are required to spawn a subagent." },
        400,
      );
    }
    const body = parsed.data;
    const url = new URL(context.req.url);
    const parentId = url.searchParams.get("parentId") || null;
    const actorId = context.var.actor.id;
    try {
      if (body.parallel && body.parallel.length > 0) {
        const spawned = [];
        for (const item of body.parallel) {
          spawned.push(
            await service.spawn(actorId, parentId, {
              agentId: item.agentId,
              title: item.title,
              ...(body.instruction ? { instruction: body.instruction } : {}),
              ...(body.channelId ? { channelId: body.channelId } : {}),
              ...(body.budget !== undefined ? { budget: body.budget } : {}),
            }),
          );
        }
        return context.json({ subagents: spawned }, 201);
      }
      const subagent = await service.spawn(actorId, parentId, {
        agentId: body.agentId,
        title: body.title,
        ...(body.instruction ? { instruction: body.instruction } : {}),
        ...(body.channelId ? { channelId: body.channelId } : {}),
        ...(body.budget !== undefined ? { budget: body.budget } : {}),
      });
      return context.json({ subagent }, 201);
    } catch (error) {
      if (error instanceof SubagentRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  routes.get("/:id", requireUser, async (context) => {
    const found = await service.get(
      context.var.actor.id,
      context.req.param("id"),
    );
    if (!found)
      return context.json({ error: "That subagent was not found." }, 404);
    return context.json(found);
  });

  routes.post("/:id/run", requireUser, async (context) => {
    const body = await jsonBody(context.req.raw);
    const instruction =
      typeof body?.instruction === "string" ? body.instruction : undefined;
    try {
      const subagent = await service.run(
        context.var.actor.id,
        context.req.param("id"),
        instruction,
      );
      return context.json({ subagent });
    } catch (error) {
      if (error instanceof SubagentRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  routes.post("/:id/messages", requireUser, async (context) => {
    const body = await jsonBody(context.req.raw);
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text || text.length > MAX_SUBAGENT_MESSAGE) {
      return context.json(
        {
          error: `A message of at most ${MAX_SUBAGENT_MESSAGE} characters is required.`,
        },
        400,
      );
    }
    const direction = body?.direction === "out" ? "out" : "in";
    try {
      const id = context.req.param("id");
      if (direction === "out") {
        const message = await service.reply(context.var.actor.id, id, text);
        return context.json({ message }, 201);
      }
      const result = await service.send(context.var.actor.id, id, text);
      return context.json(result, 201);
    } catch (error) {
      if (error instanceof SubagentRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  routes.get("/:id/messages", requireUser, async (context) => {
    const found = await service.get(
      context.var.actor.id,
      context.req.param("id"),
    );
    if (!found)
      return context.json({ error: "That subagent was not found." }, 404);
    return context.json({ messages: found.messages });
  });

  return routes;
}
