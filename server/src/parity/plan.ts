/**
 * G1 — plan mode (`/plan`) and goal-condition loops (`/goal`).
 *
 * `/plan` is a mode flag a person switches on for a task: the Bot plans before it acts. `/goal` is
 * a loop: a stated condition, an LLM judge that evaluates the transcript against it, and repeat
 * until satisfied or the iteration cap is reached. Goal-condition runs persist on the unified task
 * ledger (`tasks` / `task_runs` / `task_events`) through the producer kind `goal`, so a run is a
 * Work item like every other producer.
 *
 * The judge is injected (`complete`) so tests drive the loop without a model. It is told the
 * condition and the transcript and must answer `{satisfied: boolean, reason: string}`.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { planRuns } from "../db/schema/parity";
import type { TaskLedger } from "../work/tasks";
import { audit, failure, jsonBody, type RequireUser } from "./common";

export const GOAL_PRODUCER_KIND = "goal";
export const MAX_GOAL_ITERATIONS = 10;
export const MAX_GOAL_CONDITION = 2000;
export const MAX_TRANSCRIPT_MESSAGES = 40;
export const MAX_TRANSCRIPT_MESSAGE_CHARS = 6000;

export type PlanMode = "plan" | "goal";
export type PlanRunSource = "chat" | "routine" | "api";
export type PlanStatus =
  | "open"
  | "running"
  | "satisfied"
  | "unsatisfied"
  | "failed";

export type GoalVerdict = { satisfied: boolean; reason: string };
export type GoalTranscriptMessage = {
  role: "user" | "assistant";
  text: string;
};

export type GoalJudge = (
  prompt: string,
  signal?: AbortSignal,
) => Promise<string>;

export type GoalAgent = (input: {
  condition: string;
  transcript: GoalTranscriptMessage[];
  iteration: number;
}) => Promise<string>;

/** Pull the first JSON object out of a model answer; null when there is none. */
export function parseJudgeVerdict(raw: string): GoalVerdict | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as {
      satisfied?: unknown;
      reason?: unknown;
    };
    if (typeof parsed.satisfied !== "boolean") return null;
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim().slice(0, 500)
        : parsed.satisfied
          ? "The condition is satisfied."
          : "The condition is not satisfied yet.";
    return { satisfied: parsed.satisfied, reason };
  } catch {
    return null;
  }
}

export function goalJudgePrompt(
  condition: string,
  transcript: readonly GoalTranscriptMessage[],
): string {
  const lines = transcript
    .slice(-MAX_TRANSCRIPT_MESSAGES)
    .map(
      (message) =>
        `${message.role === "assistant" ? "Assistant" : "Person"}: ${message.text.slice(0, MAX_TRANSCRIPT_MESSAGE_CHARS)}`,
    )
    .join("\n\n");
  return [
    "You judge whether a conversation has satisfied a stated goal condition.",
    `Condition: ${condition}`,
    "",
    "Transcript:",
    lines || "(empty)",
    "",
    'Reply with only JSON: {"satisfied": <true|false>, "reason": "<one short sentence>"}.',
    "Be strict: satisfied is true only when the transcript itself shows the condition is met.",
  ].join("\n");
}

/** True when the transcript already contains an assistant turn that answers the condition. */
function defaultJudge(raw: string): GoalVerdict | null {
  return parseJudgeVerdict(raw);
}

export type PlanRunRecord = {
  id: string;
  taskId: string | null;
  mode: PlanMode;
  /** G30: how the run was started — typed as `/goal` or `/plan` in chat, the routines page, or the API. */
  source: PlanRunSource;
  /** G1: the chat thread plan mode applies to, for a chat-started `/plan`. */
  threadId: string | null;
  condition: string | null;
  status: PlanStatus;
  iterations: number;
  transcript: GoalTranscriptMessage[];
  verdict: GoalVerdict | null;
  createdAt: string;
  updatedAt: string;
};

type PlanRunRow = typeof planRuns.$inferSelect;
function toRecord(row: PlanRunRow): PlanRunRecord {
  return {
    id: row.id,
    taskId: row.taskId,
    mode: row.mode,
    source: row.source,
    threadId: row.threadId,
    condition: row.condition,
    status: row.status,
    iterations: row.iterations,
    transcript: Array.isArray(row.transcript)
      ? (row.transcript as GoalTranscriptMessage[])
      : [],
    verdict: (row.verdict as GoalVerdict | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type PlanStore = {
  create(input: {
    ownerUserId: string;
    mode: PlanMode;
    condition?: string | null;
    taskId?: string | null;
    status?: PlanStatus;
    transcript?: GoalTranscriptMessage[];
    /** Where the run was started from; defaults to `api`. */
    source?: PlanRunSource;
    /** G1: the chat thread plan mode applies to, for a `/plan` started in chat. */
    threadId?: string | null;
  }): Promise<PlanRunRecord>;
  /** The open plan-mode row for one conversation, if plan mode is on for it. */
  planModeForThread(
    ownerUserId: string,
    threadId: string,
  ): Promise<PlanRunRecord | null>;
  get(ownerUserId: string, id: string): Promise<PlanRunRecord | null>;
  list(ownerUserId: string, limit?: number): Promise<PlanRunRecord[]>;
  update(
    ownerUserId: string,
    id: string,
    patch: {
      status?: PlanStatus;
      iterations?: number;
      transcript?: GoalTranscriptMessage[];
      verdict?: GoalVerdict | null;
      taskId?: string | null;
      source?: PlanRunSource;
      threadId?: string | null;
    },
  ): Promise<PlanRunRecord | null>;
  remove(ownerUserId: string, id: string): Promise<boolean>;
};

export function createPlanStore(database: Database): PlanStore {
  return {
    async create(input) {
      const now = new Date();
      const [row] = await database
        .insert(planRuns)
        .values({
          id: `plan_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          mode: input.mode,
          condition: input.condition ?? null,
          taskId: input.taskId ?? null,
          status: input.status ?? "open",
          iterations: 0,
          transcript: input.transcript ?? [],
          verdict: null,
          source: input.source ?? "api",
          ...(input.threadId ? { threadId: input.threadId } : {}),
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!row) throw new Error("The plan run could not be created.");
      return toRecord(row);
    },
    async planModeForThread(ownerUserId, threadId) {
      const [row] = await database
        .select()
        .from(planRuns)
        .where(
          and(
            eq(planRuns.ownerUserId, ownerUserId),
            eq(planRuns.mode, "plan"),
            eq(planRuns.source, "chat"),
            eq(planRuns.threadId, threadId),
            inArray(planRuns.status, ["open", "running"]),
          ),
        )
        .orderBy(desc(planRuns.createdAt))
        .limit(1);
      return row ? toRecord(row) : null;
    },
    async get(ownerUserId, id) {
      const [row] = await database
        .select()
        .from(planRuns)
        .where(and(eq(planRuns.id, id), eq(planRuns.ownerUserId, ownerUserId)))
        .limit(1);
      return row ? toRecord(row) : null;
    },
    async list(ownerUserId, limit = 25) {
      const rows = await database
        .select()
        .from(planRuns)
        .where(eq(planRuns.ownerUserId, ownerUserId))
        .orderBy(desc(planRuns.createdAt))
        .limit(Math.min(Math.max(limit, 1), 100));
      return rows.map(toRecord);
    },
    async update(ownerUserId, id, patch) {
      const [row] = await database
        .update(planRuns)
        .set({
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.iterations !== undefined
            ? { iterations: patch.iterations }
            : {}),
          ...(patch.transcript !== undefined
            ? { transcript: patch.transcript }
            : {}),
          ...(patch.verdict !== undefined ? { verdict: patch.verdict } : {}),
          ...(patch.taskId !== undefined ? { taskId: patch.taskId } : {}),
          ...(patch.source !== undefined ? { source: patch.source } : {}),
          ...(patch.threadId !== undefined ? { threadId: patch.threadId } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(planRuns.id, id), eq(planRuns.ownerUserId, ownerUserId)))
        .returning();
      return row ? toRecord(row) : null;
    },
    async remove(ownerUserId, id) {
      const deleted = await database
        .delete(planRuns)
        .where(and(eq(planRuns.id, id), eq(planRuns.ownerUserId, ownerUserId)))
        .returning({ id: planRuns.id });
      return deleted.length > 0;
    },
  };
}

export type GoalLoopDeps = {
  store: PlanStore;
  ledger?: TaskLedger;
  judge: GoalJudge;
  agent: GoalAgent;
  maxIterations?: number;
};

export type GoalLoopResult = {
  run: PlanRunRecord;
  satisfied: boolean;
  iterations: number;
  verdict: GoalVerdict | null;
};

/**
 * Run one goal-condition loop to completion.
 *
 * Each iteration: the agent answers the condition given the transcript so far, the judge evaluates
 * the updated transcript, and the loop stops when the judge says satisfied or the cap is reached.
 * Every iteration is recorded on the plan run; the run is also offered on the task ledger so it is
 * visible as Work.
 */
export async function runGoalLoop(
  deps: GoalLoopDeps,
  input: {
    ownerUserId: string;
    condition: string;
    runId: string;
    /** Optional agent identity for the ledger producer id. */
    agentId?: string;
    signal?: AbortSignal;
  },
): Promise<GoalLoopResult> {
  const max = Math.min(
    Math.max(deps.maxIterations ?? MAX_GOAL_ITERATIONS, 1),
    MAX_GOAL_ITERATIONS,
  );
  let taskId: string | null = null;
  let ledgerRunId: string | null = null;
  if (deps.ledger) {
    try {
      const offered = await deps.ledger.offer({
        key: `goal:${input.ownerUserId}:${input.runId}`,
        producer: {
          kind: GOAL_PRODUCER_KIND,
          id: input.agentId ?? input.ownerUserId,
        },
        scheduledFor: new Date(),
      });
      taskId = offered.task.id;
      if (offered.task.status === "open") {
        const run = await deps.ledger.startRun(offered.task.id);
        ledgerRunId = run.id;
      } else {
        const existing = await deps.ledger.runForTask(offered.task.id);
        ledgerRunId = existing?.id ?? null;
      }
    } catch {
      // A ledger that is unavailable must not stop the loop; the plan run still records it.
    }
  }
  const created = await deps.store.create({
    ownerUserId: input.ownerUserId,
    mode: "goal",
    condition: input.condition,
    taskId,
    status: "running",
    transcript: [],
  });
  let transcript: GoalTranscriptMessage[] = [];
  let verdict: GoalVerdict | null = null;
  let iterations = 0;
  try {
    for (let iteration = 1; iteration <= max; iteration++) {
      input.signal?.throwIfAborted();
      iterations = iteration;
      const answer = await deps.agent({
        condition: input.condition,
        transcript,
        iteration,
      });
      transcript = [
        ...transcript,
        { role: "user" as const, text: input.condition },
        { role: "assistant" as const, text: answer },
      ].slice(-MAX_TRANSCRIPT_MESSAGES * 2);
      const raw = await deps.judge(
        goalJudgePrompt(input.condition, transcript),
      );
      verdict = parseJudgeVerdict(raw) ?? {
        satisfied: false,
        reason: "The judge did not return a readable verdict.",
      };
      await deps.store.update(input.ownerUserId, created.id, {
        iterations,
        transcript,
        verdict,
        status: verdict.satisfied ? "satisfied" : "running",
      });
      if (verdict.satisfied) break;
    }
  } catch (error) {
    const updated = await deps.store
      .update(input.ownerUserId, created.id, {
        iterations,
        transcript,
        status: "failed",
        verdict: { satisfied: false, reason: failure(error) },
      })
      .catch(() => null);
    if (ledgerRunId) {
      await deps.ledger
        ?.finishRun(ledgerRunId, "failed", failure(error))
        .catch(() => undefined);
    }
    return {
      run:
        updated ??
        (await deps.store.get(input.ownerUserId, created.id)) ??
        created,
      satisfied: false,
      iterations,
      verdict: { satisfied: false, reason: failure(error) },
    };
  }
  const satisfied = verdict?.satisfied === true;
  const final = await deps.store.update(input.ownerUserId, created.id, {
    status: satisfied ? "satisfied" : "unsatisfied",
    iterations,
    transcript,
    verdict,
  });
  if (ledgerRunId) {
    await deps.ledger
      ?.finishRun(ledgerRunId, satisfied ? "succeeded" : "failed")
      .catch(() => undefined);
    await deps.ledger
      ?.recordReceipt(ledgerRunId, {
        title: satisfied
          ? "Goal condition satisfied"
          : "Goal condition not satisfied",
        detail: `${verdict?.reason ?? ""} (${iterations} iteration${iterations === 1 ? "" : "s"})`,
      })
      .catch(() => undefined);
  }
  return {
    run:
      final ?? (await deps.store.get(input.ownerUserId, created.id)) ?? created,
    satisfied,
    iterations,
    verdict,
  };
}

const createSchema = z.object({
  mode: z.enum(["plan", "goal"]),
  condition: z.string().trim().max(MAX_GOAL_CONDITION).optional(),
  run: z.boolean().optional(),
  agentId: z.string().trim().min(1).max(200).optional(),
});

export type PlanRoutesDeps = {
  store: PlanStore;
  auditStore?: AuditStore;
  ledger?: TaskLedger;
  /** Judge and agent for a goal loop; absent leaves goal loops refused rather than faked. */
  judge?: GoalJudge;
  agent?: GoalAgent;
  maxIterations?: number;
};

export function createPlanRoutes(
  deps: PlanRoutesDeps,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const runs = await deps.store.list(context.var.actor.id);
    return context.json({ runs });
  });

  routes.post("/", requireUser, async (context) => {
    const parsed = createSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json(
        {
          error:
            "Send a mode of plan or goal, and a condition when the mode is goal.",
        },
        400,
      );
    }
    const body = parsed.data;
    if (body.mode === "goal" && !body.condition) {
      return context.json(
        { error: "A goal condition is required for a goal loop." },
        400,
      );
    }
    const actorId = context.var.actor.id;
    if (body.mode === "plan" || body.run === false) {
      const run = await deps.store.create({
        ownerUserId: actorId,
        mode: body.mode,
        condition: body.condition ?? null,
        status: "open",
      });
      await audit(deps.auditStore, {
        eventType: "configuration.changed",
        targetType: "plan_run",
        targetId: run.id,
        actorUserId: actorId,
        payload: { mode: run.mode, status: run.status },
      });
      return context.json({ run }, 201);
    }
    if (!deps.judge || !deps.agent) {
      return context.json(
        {
          error:
            "Goal loops are not available on this deployment: no judge model is configured.",
        },
        503,
      );
    }
    const result = await runGoalLoop(
      {
        store: deps.store,
        ...(deps.ledger ? { ledger: deps.ledger } : {}),
        judge: deps.judge,
        agent: deps.agent,
        ...(deps.maxIterations !== undefined
          ? { maxIterations: deps.maxIterations }
          : {}),
      },
      {
        ownerUserId: actorId,
        condition: body.condition as string,
        runId: crypto.randomUUID(),
        ...(body.agentId ? { agentId: body.agentId } : {}),
      },
    );
    await audit(deps.auditStore, {
      eventType: "configuration.changed",
      targetType: "plan_run",
      targetId: result.run.id,
      actorUserId: actorId,
      payload: {
        mode: "goal",
        status: result.run.status,
        iterations: result.iterations,
        taskId: result.run.taskId,
      },
    });
    return context.json(
      {
        run: result.run,
        satisfied: result.satisfied,
        iterations: result.iterations,
        verdict: result.verdict,
      },
      201,
    );
  });

  routes.get("/:id", requireUser, async (context) => {
    const run = await deps.store.get(
      context.var.actor.id,
      context.req.param("id"),
    );
    if (!run)
      return context.json({ error: "That plan run was not found." }, 404);
    return context.json({ run });
  });

  routes.delete("/:id", requireUser, async (context) => {
    const removed = await deps.store.remove(
      context.var.actor.id,
      context.req.param("id"),
    );
    if (!removed)
      return context.json({ error: "That plan run was not found." }, 404);
    return context.json({ ok: true });
  });

  return routes;
}

export { defaultJudge };
