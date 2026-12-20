/**
 * G8 — session recording, replay and the trace viewer.
 *
 * A run's structured trace is an ordered stream of events: agent steps, tool calls, handoffs,
 * subagent spawns, model route decisions, compactions and interjections. `run_traces` holds the
 * compact projection; the audit trail and the task ledger (`task_events`) stay the canonical
 * sources, and a replay reads from them when the projection has gaps.
 *
 * `/debug` turns instrumentation on: a run flagged `debug` records its events here and the trace
 * viewer reads them back frame by frame.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AuditReader, AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { runTraces } from "../db/schema/parity";
import type { TaskLedger } from "../work/tasks";
import { audit, jsonBody, type RequireUser } from "./common";

export const MAX_TRACE_EVENTS = 2000;
export const MAX_EVENT_PAYLOAD = 8000;

export type TraceEventInput = {
  kind: string;
  event: Record<string, unknown>;
};

export type TraceEvent = {
  id: string;
  seq: number;
  kind: string;
  event: Record<string, unknown>;
  at: string;
};

export type RunTraceRecord = {
  runId: string;
  threadId: string | null;
  agentId: string | null;
  events: TraceEvent[];
  /** Where the events came from: the projection, or a replay from audit/ledger rows. */
  source: "trace" | "audit" | "ledger";
};

type TraceRow = typeof runTraces.$inferSelect;
const asJson = (value: Record<string, unknown>): Record<string, unknown> =>
  value as unknown as Record<string, unknown>;
function toEvent(row: TraceRow): TraceEvent {
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    event: row.event,
    at: row.at.toISOString(),
  };
}

export type TraceStore = {
  append(input: {
    ownerUserId: string;
    runId: string;
    threadId?: string | null;
    agentId?: string | null;
    events: TraceEventInput[];
  }): Promise<TraceEvent[]>;
  list(ownerUserId: string, runId: string): Promise<RunTraceRecord | null>;
  recent(
    ownerUserId: string,
    limit?: number,
  ): Promise<
    {
      runId: string;
      threadId: string | null;
      agentId: string | null;
      events: number;
      lastAt: string;
    }[]
  >;
};

export function createTraceStore(database: Database): TraceStore {
  return {
    async append(input) {
      if (input.events.length === 0) return [];
      const capped = input.events.slice(0, MAX_TRACE_EVENTS);
      return database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`run_traces:${input.runId}`}))`,
        );
        const [maxRow] = await tx
          .select({ max: sql<number>`coalesce(max(${runTraces.seq}), 0)::int` })
          .from(runTraces)
          .where(eq(runTraces.runId, input.runId));
        let seq = maxRow?.max ?? 0;
        const now = new Date();
        const rows = await tx
          .insert(runTraces)
          .values(
            capped.map((item) => ({
              id: `trace_${crypto.randomUUID()}`,
              ownerUserId: input.ownerUserId,
              runId: input.runId,
              threadId: input.threadId ?? null,
              agentId: input.agentId ?? null,
              kind: item.kind.slice(0, 120),
              seq: ++seq,
              event: asJson(item.event),
              at: now,
            })),
          )
          .returning();
        return rows.map(toEvent);
      });
    },
    async list(ownerUserId, runId) {
      const rows = await database
        .select()
        .from(runTraces)
        .where(
          and(
            eq(runTraces.ownerUserId, ownerUserId),
            eq(runTraces.runId, runId),
          ),
        )
        .orderBy(asc(runTraces.seq))
        .limit(MAX_TRACE_EVENTS);
      if (rows.length === 0) return null;
      const first = rows[0] as TraceRow;
      return {
        runId,
        threadId: first.threadId,
        agentId: first.agentId,
        events: rows.map(toEvent),
        source: "trace",
      };
    },
    async recent(ownerUserId, limit = 25) {
      const rows = await database
        .select({
          runId: runTraces.runId,
          threadId: sql<string | null>`max(${runTraces.threadId})`,
          agentId: sql<string | null>`max(${runTraces.agentId})`,
          events: sql<number>`count(*)::int`,
          lastAt: sql<string>`max(${runTraces.at})::text`,
        })
        .from(runTraces)
        .where(eq(runTraces.ownerUserId, ownerUserId))
        .groupBy(runTraces.runId)
        .orderBy(desc(sql`max(${runTraces.at})`))
        .limit(Math.min(Math.max(limit, 1), 100));
      return rows.map((row) => ({
        runId: row.runId,
        threadId: row.threadId,
        agentId: row.agentId,
        events: row.events,
        lastAt: new Date(row.lastAt).toISOString(),
      }));
    },
  };
}

const appendSchema = z.object({
  runId: z.string().trim().min(1).max(200),
  threadId: z.string().trim().min(1).max(200).optional(),
  agentId: z.string().trim().min(1).max(200).optional(),
  events: z
    .array(
      z.object({
        kind: z.string().trim().min(1).max(120),
        event: z.record(z.string(), z.unknown()).default({}),
      }),
    )
    .min(1)
    .max(500),
});

/**
 * Replay a run from the audit trail and task ledger when no trace projection exists: the same
 * ordered view the trace viewer shows, rebuilt from the canonical rows.
 */
export async function replayFromSources(input: {
  runId: string;
  ownerUserId: string;
  auditReader?: AuditReader;
  ledger?: TaskLedger;
}): Promise<{ events: TraceEvent[]; source: "audit" | "ledger" | "trace" }> {
  const events: TraceEvent[] = [];
  if (input.ledger) {
    try {
      const task = await input.ledger.findByKey(input.runId);
      if (task) {
        const run = await input.ledger.runForTask(task.id);
        events.push({
          id: `replay-task-${task.id}`,
          seq: events.length + 1,
          kind: "ledger.task",
          event: {
            key: task.key,
            producer: task.producer,
            status: task.status,
            scheduledFor: task.scheduledFor.toISOString(),
          },
          at: task.createdAt.toISOString(),
        });
        if (run) {
          events.push({
            id: `replay-run-${run.id}`,
            seq: events.length + 1,
            kind: "ledger.run",
            event: {
              status: run.status,
              startedAt: run.startedAt.toISOString(),
              finishedAt: run.finishedAt?.toISOString() ?? null,
              error: run.error,
            },
            at: run.startedAt.toISOString(),
          });
          const receipt = await input.ledger.receiptForRun(run.id);
          if (receipt) {
            events.push({
              id: `replay-receipt-${receipt.id}`,
              seq: events.length + 1,
              kind: "ledger.receipt",
              event: { title: receipt.title, detail: receipt.detail },
              at: receipt.at.toISOString(),
            });
          }
        }
      }
    } catch {
      // Ledger optional in replay.
    }
  }
  if (input.auditReader) {
    try {
      const page = await input.auditReader.list({
        targetId: input.runId,
        limit: 200,
      });
      const rows = [...page.events].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      );
      for (const row of rows) {
        events.push({
          id: `replay-audit-${row.id}`,
          seq: events.length + 1,
          kind: `audit.${row.eventType}`,
          event: {
            actorUserId: row.actorUserId,
            targetType: row.targetType,
            targetId: row.targetId,
            payload: row.payload,
          },
          at: row.createdAt,
        });
      }
    } catch {
      // Audit reader optional in replay.
    }
  }
  return { events, source: events.length > 0 ? "audit" : "trace" };
}

export type TraceRoutesDeps = {
  store: TraceStore;
  auditStore?: AuditStore;
  auditReader?: AuditReader;
  ledger?: TaskLedger;
};

export function createTraceRoutes(
  deps: TraceRoutesDeps,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const runs = await deps.store.recent(context.var.actor.id);
    return context.json({ runs });
  });

  routes.post("/", requireUser, async (context) => {
    const parsed = appendSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json(
        { error: "Send a runId and at least one trace event." },
        400,
      );
    }
    const body = parsed.data;
    const events = await deps.store.append({
      ownerUserId: context.var.actor.id,
      runId: body.runId,
      ...(body.threadId ? { threadId: body.threadId } : {}),
      ...(body.agentId ? { agentId: body.agentId } : {}),
      events: body.events.map((item) => ({
        kind: item.kind,
        event:
          JSON.stringify(item.event).length > MAX_EVENT_PAYLOAD
            ? { truncated: true }
            : item.event,
      })),
    });
    return context.json({ events }, 201);
  });

  routes.get("/:runId", requireUser, async (context) => {
    const owner = context.var.actor.id;
    const runId = context.req.param("runId");
    const recorded = await deps.store.list(owner, runId);
    if (recorded) return context.json({ trace: recorded });
    const replayed = await replayFromSources({
      runId,
      ownerUserId: owner,
      ...(deps.auditReader ? { auditReader: deps.auditReader } : {}),
      ...(deps.ledger ? { ledger: deps.ledger } : {}),
    });
    if (replayed.events.length === 0) {
      return context.json(
        { error: "No trace or replay was found for that run." },
        404,
      );
    }
    return context.json({
      trace: {
        runId,
        threadId: null,
        agentId: null,
        events: replayed.events,
        source: replayed.source,
      },
    });
  });

  /** Replay explicitly from audit/ledger rows, even when a trace projection exists. */
  routes.get("/:runId/replay", requireUser, async (context) => {
    const owner = context.var.actor.id;
    const runId = context.req.param("runId");
    const replayed = await replayFromSources({
      runId,
      ownerUserId: owner,
      ...(deps.auditReader ? { auditReader: deps.auditReader } : {}),
      ...(deps.ledger ? { ledger: deps.ledger } : {}),
    });
    if (replayed.events.length === 0) {
      return context.json({ error: "Nothing to replay for that run." }, 404);
    }
    return context.json({
      trace: {
        runId,
        threadId: null,
        agentId: null,
        events: replayed.events,
        source: replayed.source,
      },
    });
  });

  /**
   * `/debug` instrumentation: flag a run as debug-instrumented. The route records the flag on the
   * audit trail so a debug run is visible in the trail the viewer reads.
   */
  routes.post("/:runId/debug", requireUser, async (context) => {
    const body = await jsonBody(context.req.raw);
    const enabled = body?.enabled !== false;
    await audit(deps.auditStore, {
      eventType: "configuration.changed",
      targetType: "run_debug",
      targetId: context.req.param("runId"),
      actorUserId: context.var.actor.id,
      payload: { enabled },
    });
    return context.json({ runId: context.req.param("runId"), debug: enabled });
  });

  return routes;
}
