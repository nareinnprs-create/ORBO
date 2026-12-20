/**
 * G5 — model routing: per-task model classes, fallback chains and cost limits.
 *
 * A route maps one task class (default, cua, automation, fast, local) to an ordered chain of
 * `provider/model` candidates and an optional per-run cost ceiling in micro-dollars. Resolution
 * walks the chain and returns the first candidate; a run that exceeds its cost ceiling is refused
 * rather than allowed to keep spending.
 *
 * The deployment defaults come from the environment; a person's own row overrides them. Usage is
 * accumulated per owner and task class so a ceiling can be checked against actual spend.
 */
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { modelRoutes, modelRouteUsage } from "../db/schema/parity";
import {
  audit,
  intParam,
  jsonBody,
  microsToUsd,
  type RequireUser,
} from "./common";

export const TASK_CLASSES = [
  "default",
  "cua",
  "automation",
  "fast",
  "local",
] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];
export const MAX_CHAIN = 8;
export const MAX_COST_LIMIT_MICROS = 1_000_000_000; // $1000 per run

export type ModelRouteRecord = {
  id: string;
  ownerUserId: string | null;
  taskClass: TaskClass;
  chain: string[];
  costLimitMicros: number | null;
  updatedAt: string;
};

type ModelRouteRow = typeof modelRoutes.$inferSelect;
function toRecord(row: ModelRouteRow): ModelRouteRecord {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    taskClass: row.taskClass,
    chain: Array.isArray(row.chain) ? (row.chain as string[]) : [],
    costLimitMicros: row.costLimitMicros,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class ModelRouteRefusedError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "ModelRouteRefusedError";
  }
}

/** Parse the `ORBO_MODEL_ROUTE_<CLASS>` environment defaults into routes. */
export function routesFromEnvironment(
  environment: Record<string, string | undefined> = process.env,
): { taskClass: TaskClass; chain: string[]; costLimitMicros: number | null }[] {
  const out: {
    taskClass: TaskClass;
    chain: string[];
    costLimitMicros: number | null;
  }[] = [];
  for (const taskClass of TASK_CLASSES) {
    const chainRaw =
      environment[`ORBO_MODEL_ROUTE_${taskClass.toUpperCase()}`]?.trim();
    const limitRaw =
      environment[`ORBO_MODEL_COST_LIMIT_${taskClass.toUpperCase()}`]?.trim();
    if (!chainRaw && !limitRaw) continue;
    const chain = chainRaw
      ? chainRaw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, MAX_CHAIN)
      : [];
    const limit = limitRaw ? Number(limitRaw) : null;
    out.push({
      taskClass,
      chain,
      costLimitMicros:
        limit !== null && Number.isFinite(limit) && limit >= 0
          ? Math.min(Math.floor(limit), MAX_COST_LIMIT_MICROS)
          : null,
    });
  }
  return out;
}

export type ModelRouteStore = {
  /** Effective routes for an owner: their own rows over the deployment defaults. */
  list(ownerUserId: string): Promise<ModelRouteRecord[]>;
  /** Upsert one route (ownerUserId null = deployment default). */
  upsert(input: {
    ownerUserId: string | null;
    taskClass: TaskClass;
    chain: string[];
    costLimitMicros: number | null;
  }): Promise<ModelRouteRecord>;
  remove(ownerUserId: string | null, taskClass: TaskClass): Promise<boolean>;
  recordUsage(input: {
    ownerUserId: string;
    taskClass: TaskClass;
    runId?: string | null;
    model: string;
    costMicros: number;
    inputTokens: number;
    outputTokens: number;
  }): Promise<void>;
  /** Cost already spent by an owner in the current UTC day. */
  spentToday(ownerUserId: string): Promise<number>;
};

export function createModelRouteStore(
  database: Database,
  environment?: Record<string, string | undefined>,
): ModelRouteStore {
  const envDefaults = routesFromEnvironment(environment ?? process.env);
  return {
    async list(ownerUserId) {
      const rows = await database
        .select()
        .from(modelRoutes)
        .where(
          or(
            eq(modelRoutes.ownerUserId, ownerUserId),
            isNull(modelRoutes.ownerUserId),
          ),
        )
        .orderBy(desc(modelRoutes.updatedAt));
      const byClass = new Map<TaskClass, ModelRouteRecord>();
      for (const row of rows) {
        const record = toRecord(row);
        // Owner rows win over deployment defaults.
        const existing = byClass.get(record.taskClass);
        if (
          !existing ||
          (record.ownerUserId !== null && existing.ownerUserId === null)
        ) {
          byClass.set(record.taskClass, record);
        }
      }
      for (const fallback of envDefaults) {
        if (byClass.has(fallback.taskClass)) continue;
        byClass.set(fallback.taskClass, {
          id: `env:${fallback.taskClass}`,
          ownerUserId: null,
          taskClass: fallback.taskClass,
          chain: fallback.chain,
          costLimitMicros: fallback.costLimitMicros,
          updatedAt: new Date(0).toISOString(),
        });
      }
      return TASK_CLASSES.flatMap((taskClass) => {
        const record = byClass.get(taskClass);
        return record ? [record] : [];
      });
    },
    async upsert(input) {
      const [existing] = await database
        .select()
        .from(modelRoutes)
        .where(
          and(
            input.ownerUserId === null
              ? isNull(modelRoutes.ownerUserId)
              : eq(modelRoutes.ownerUserId, input.ownerUserId),
            eq(modelRoutes.taskClass, input.taskClass),
          ),
        )
        .limit(1);
      if (existing) {
        const [row] = await database
          .update(modelRoutes)
          .set({
            chain: input.chain,
            costLimitMicros: input.costLimitMicros,
            updatedAt: new Date(),
          })
          .where(eq(modelRoutes.id, existing.id))
          .returning();
        if (!row) throw new Error("The model route could not be saved.");
        return toRecord(row);
      }
      const [row] = await database
        .insert(modelRoutes)
        .values({
          id: `route_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          taskClass: input.taskClass,
          chain: input.chain,
          costLimitMicros: input.costLimitMicros,
          updatedAt: new Date(),
          createdAt: new Date(),
        })
        .returning();
      if (!row) throw new Error("The model route could not be saved.");
      return toRecord(row);
    },
    async remove(ownerUserId, taskClass) {
      const deleted = await database
        .delete(modelRoutes)
        .where(
          and(
            ownerUserId === null
              ? isNull(modelRoutes.ownerUserId)
              : eq(modelRoutes.ownerUserId, ownerUserId),
            eq(modelRoutes.taskClass, taskClass),
          ),
        )
        .returning({ id: modelRoutes.id });
      return deleted.length > 0;
    },
    async recordUsage(input) {
      await database.insert(modelRouteUsage).values({
        id: `usage_${crypto.randomUUID()}`,
        ownerUserId: input.ownerUserId,
        taskClass: input.taskClass,
        runId: input.runId ?? null,
        model: input.model,
        costMicros: Math.max(0, Math.round(input.costMicros)),
        inputTokens: Math.max(0, Math.round(input.inputTokens)),
        outputTokens: Math.max(0, Math.round(input.outputTokens)),
        at: new Date(),
      });
    },
    async spentToday(ownerUserId) {
      const [row] = await database
        .select({
          total: sql<number>`coalesce(sum(${modelRouteUsage.costMicros}), 0)::bigint`,
        })
        .from(modelRouteUsage)
        .where(
          and(
            eq(modelRouteUsage.ownerUserId, ownerUserId),
            sql`${modelRouteUsage.at} >= date_trunc('day', now() at time zone 'utc')`,
          ),
        );
      return Number(row?.total ?? 0);
    },
  };
}

export type ResolvedRoute = {
  taskClass: TaskClass;
  model: string;
  /** Candidates after the chosen one, in fallback order. */
  fallbacks: string[];
  costLimitMicros: number | null;
};

/**
 * Resolve a task class to one model, walking the chain. `available` filters out candidates a
 * deployment cannot currently reach (missing key, refused by the model allowlist); the first
 * candidate it accepts is the answer. Returns null when the class has no usable candidate.
 */
export async function resolveRoute(input: {
  routes: readonly ModelRouteRecord[];
  taskClass: TaskClass;
  available?: (candidate: string) => Promise<boolean> | boolean;
  /** Cost already spent in the current window, for the ceiling check. */
  spentMicros?: number;
}): Promise<ResolvedRoute | null> {
  const route = input.routes.find(
    (candidate) => candidate.taskClass === input.taskClass,
  );
  if (!route || route.chain.length === 0) return null;
  for (let index = 0; index < route.chain.length; index++) {
    const candidate = route.chain[index] as string;
    const ok = input.available ? await input.available(candidate) : true;
    if (!ok) continue;
    return {
      taskClass: input.taskClass,
      model: candidate,
      fallbacks: route.chain.slice(index + 1),
      costLimitMicros: route.costLimitMicros,
    };
  }
  return null;
}

/** Whether a run would exceed its route's cost ceiling given what has been spent. */
export function exceedsCostLimit(
  route: Pick<ResolvedRoute, "costLimitMicros">,
  spentMicros: number,
): boolean {
  return (
    route.costLimitMicros !== null &&
    route.costLimitMicros >= 0 &&
    spentMicros >= route.costLimitMicros
  );
}

const upsertSchema = z.object({
  taskClass: z.enum(TASK_CLASSES),
  chain: z.array(z.string().trim().min(1).max(200)).max(MAX_CHAIN),
  costLimitMicros: z
    .number()
    .int()
    .min(0)
    .max(MAX_COST_LIMIT_MICROS)
    .nullable()
    .optional(),
  /** Admin only: write the deployment default instead of the caller's own route. */
  global: z.boolean().optional(),
});

export type ModelRoutesDeps = {
  store: ModelRouteStore;
  auditStore?: AuditStore;
  /** Whether a candidate is usable; absent accepts every candidate. */
  available?: (candidate: string) => Promise<boolean> | boolean;
};

export function createModelRoutes(
  deps: ModelRoutesDeps,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const owner = context.var.actor.id;
    const [list, spentTodayMicros] = await Promise.all([
      deps.store.list(owner),
      deps.store.spentToday(owner).catch(() => 0),
    ]);
    return context.json({
      routes: list.map((route) => ({
        ...route,
        costLimitUsd:
          route.costLimitMicros === null
            ? null
            : microsToUsd(route.costLimitMicros),
      })),
      spentTodayMicros,
      spentTodayUsd: microsToUsd(spentTodayMicros),
    });
  });

  routes.put("/", requireUser, async (context) => {
    const parsed = upsertSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json(
        {
          error:
            "Send a taskClass, a chain of provider/model candidates, and an optional costLimitMicros.",
        },
        400,
      );
    }
    const body = parsed.data;
    if (body.global && context.var.actor.role !== "admin") {
      return context.json(
        {
          error: "Only an administrator changes deployment-wide model routes.",
        },
        403,
      );
    }
    const route = await deps.store.upsert({
      ownerUserId: body.global ? null : context.var.actor.id,
      taskClass: body.taskClass,
      chain: body.chain,
      costLimitMicros: body.costLimitMicros ?? null,
    });
    await audit(deps.auditStore, {
      eventType: "configuration.changed",
      targetType: "model_route",
      targetId: route.id,
      actorUserId: context.var.actor.id,
      payload: {
        taskClass: route.taskClass,
        chain: route.chain,
        costLimitMicros: route.costLimitMicros,
        global: body.global === true,
      },
    });
    return context.json({ route });
  });

  routes.delete("/:taskClass", requireUser, async (context) => {
    const taskClass = context.req.param("taskClass") as TaskClass;
    if (!TASK_CLASSES.includes(taskClass)) {
      return context.json({ error: "Unknown task class." }, 400);
    }
    const removed = await deps.store.remove(context.var.actor.id, taskClass);
    if (!removed)
      return context.json({ error: "That route does not exist." }, 404);
    return context.json({ ok: true });
  });

  /** Resolve one task class to a model, applying fallback order and the cost ceiling. */
  routes.get("/resolve", requireUser, async (context) => {
    const url = new URL(context.req.url);
    const taskClass = (url.searchParams.get("taskClass") ??
      "default") as TaskClass;
    if (!TASK_CLASSES.includes(taskClass)) {
      return context.json({ error: "Unknown task class." }, 400);
    }
    const limit = intParam(url.searchParams.get("spentMicros"));
    if (Number.isNaN(limit)) {
      return context.json(
        { error: "spentMicros must be a whole number." },
        400,
      );
    }
    const owner = context.var.actor.id;
    const list = await deps.store.list(owner);
    const spent =
      limit !== null
        ? limit
        : await deps.store.spentToday(owner).catch(() => 0);
    const resolved = await resolveRoute({
      routes: list,
      taskClass,
      ...(deps.available ? { available: deps.available } : {}),
      spentMicros: spent,
    });
    if (!resolved) {
      return context.json(
        { error: `No model is available for the ${taskClass} task class.` },
        404,
      );
    }
    return context.json({
      route: resolved,
      spentMicros: spent,
      overCostLimit: exceedsCostLimit(resolved, spent),
    });
  });

  /** Record usage against a route (tokens and cost), for the ceiling and the admin screen. */
  routes.post("/usage", requireUser, async (context) => {
    const body = await jsonBody(context.req.raw);
    const taskClass = body?.taskClass as TaskClass;
    if (!TASK_CLASSES.includes(taskClass)) {
      return context.json({ error: "Unknown task class." }, 400);
    }
    const model =
      typeof body?.model === "string" ? body.model.slice(0, 200) : "";
    if (!model) return context.json({ error: "A model is required." }, 400);
    const costMicros = Number(body?.costMicros ?? 0);
    if (!Number.isFinite(costMicros) || costMicros < 0) {
      return context.json({ error: "costMicros must be zero or more." }, 400);
    }
    await deps.store.recordUsage({
      ownerUserId: context.var.actor.id,
      taskClass,
      ...(typeof body?.runId === "string" ? { runId: body.runId } : {}),
      model,
      costMicros,
      inputTokens: Number(body?.inputTokens ?? 0) || 0,
      outputTokens: Number(body?.outputTokens ?? 0) || 0,
    });
    return context.json({ ok: true }, 201);
  });

  return routes;
}
