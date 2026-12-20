/**
 * G6 — workflows and hooks with timeouts.
 *
 * A workflow is a named, ordered list of steps (prompt instructions, optionally bound to a Bot).
 * A hook is a trigger/action pair that fires around a run (for example, before a tool call or
 * after a run) with a timeout: a hook that does not finish inside its timeout is recorded as timed
 * out rather than left hanging.
 *
 * Definitions are reusable instructions, like skills, so a workflow/hook also installs a backing
 * skill row (`skills`) when the caller has a plugin store — the same store skills already use.
 */
import { and, desc, eq, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { workflows } from "../db/schema/parity";
import { audit, jsonBody, type RequireUser } from "./common";

export const MAX_STEPS = 20;
export const MAX_HOOK_TIMEOUT_MS = 120_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 15_000;

export type WorkflowStep = {
  name: string;
  instruction: string;
  agentId?: string;
};

export type HookDefinition = {
  /** When the hook fires: `before_run`, `after_run`, `before_tool`, `after_tool`. */
  trigger: "before_run" | "after_run" | "before_tool" | "after_tool";
  /** The instruction or check to apply. */
  action: string;
  timeoutMs: number;
};

export type WorkflowDefinition =
  | { kind: "workflow"; steps: WorkflowStep[] }
  | { kind: "hook"; hook: HookDefinition };

export type WorkflowRecord = {
  id: string;
  ownerUserId: string | null;
  slug: string;
  title: string;
  description: string;
  kind: "workflow" | "hook";
  definition: WorkflowDefinition;
  skillSlug: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

type WorkflowRow = typeof workflows.$inferSelect;
function toRecord(row: WorkflowRow): WorkflowRecord {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    slug: row.slug,
    title: row.title,
    description: row.description,
    kind: row.kind,
    definition: row.definition as WorkflowDefinition,
    skillSlug: row.skillSlug,
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class WorkflowRefusedError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "WorkflowRefusedError";
  }
}

/** The backing skill store surface a workflow installs into; optional. */
export type WorkflowSkillStore = {
  installSkill(input: {
    slug: string;
    title: string;
    summary: string;
    instructions: string;
    ownerUserId: string | null;
    by: string;
  }): Promise<void>;
  uninstallSkill(slug: string, by: string): Promise<void>;
};

export type WorkflowStore = {
  get(ownerUserId: string, id: string): Promise<WorkflowRecord | null>;
  bySlug(slug: string): Promise<WorkflowRecord | null>;
  list(
    ownerUserId: string,
    kind?: "workflow" | "hook",
  ): Promise<WorkflowRecord[]>;
  upsert(input: {
    ownerUserId: string | null;
    slug: string;
    title: string;
    description: string;
    kind: "workflow" | "hook";
    definition: WorkflowDefinition;
    skillSlug?: string | null;
  }): Promise<WorkflowRecord>;
  setEnabled(
    ownerUserId: string | null,
    slug: string,
    enabled: boolean,
  ): Promise<WorkflowRecord | null>;
  remove(ownerUserId: string | null, slug: string): Promise<boolean>;
};

export function createWorkflowStore(database: Database): WorkflowStore {
  return {
    async get(ownerUserId, id) {
      const [row] = await database
        .select()
        .from(workflows)
        .where(
          and(
            eq(workflows.id, id),
            or(
              eq(workflows.ownerUserId, ownerUserId),
              isNull(workflows.ownerUserId),
            ),
          ),
        )
        .limit(1);
      return row ? toRecord(row) : null;
    },
    async bySlug(slug) {
      const [row] = await database
        .select()
        .from(workflows)
        .where(eq(workflows.slug, slug))
        .limit(1);
      return row ? toRecord(row) : null;
    },
    async list(ownerUserId, kind) {
      const rows = await database
        .select()
        .from(workflows)
        .where(
          kind
            ? and(
                eq(workflows.kind, kind),
                or(
                  eq(workflows.ownerUserId, ownerUserId),
                  isNull(workflows.ownerUserId),
                ),
              )
            : or(
                eq(workflows.ownerUserId, ownerUserId),
                isNull(workflows.ownerUserId),
              ),
        )
        .orderBy(desc(workflows.updatedAt));
      return rows.map(toRecord);
    },
    async upsert(input) {
      const [existing] = await database
        .select()
        .from(workflows)
        .where(eq(workflows.slug, input.slug))
        .limit(1);
      if (existing) {
        if (
          existing.ownerUserId !== input.ownerUserId &&
          existing.ownerUserId !== null &&
          input.ownerUserId !== null
        ) {
          throw new WorkflowRefusedError(
            "That slug belongs to somebody else's workflow.",
            403,
          );
        }
        const [row] = await database
          .update(workflows)
          .set({
            title: input.title,
            description: input.description,
            kind: input.kind,
            definition: input.definition as unknown as Record<string, unknown>,
            ...(input.skillSlug !== undefined
              ? { skillSlug: input.skillSlug }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(workflows.id, existing.id))
          .returning();
        if (!row) throw new Error("The workflow could not be saved.");
        return toRecord(row);
      }
      const [row] = await database
        .insert(workflows)
        .values({
          id: `workflow_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          slug: input.slug,
          title: input.title,
          description: input.description,
          kind: input.kind,
          definition: input.definition as unknown as Record<string, unknown>,
          skillSlug: input.skillSlug ?? input.slug,
          enabled: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      if (!row) throw new Error("The workflow could not be saved.");
      return toRecord(row);
    },
    async setEnabled(ownerUserId, slug, enabled) {
      const [row] = await database
        .update(workflows)
        .set({ enabled, updatedAt: new Date() })
        .where(
          and(
            eq(workflows.slug, slug),
            ownerUserId === null
              ? isNull(workflows.ownerUserId)
              : eq(workflows.ownerUserId, ownerUserId),
          ),
        )
        .returning();
      return row ? toRecord(row) : null;
    },
    async remove(ownerUserId, slug) {
      const deleted = await database
        .delete(workflows)
        .where(
          and(
            eq(workflows.slug, slug),
            ownerUserId === null
              ? isNull(workflows.ownerUserId)
              : eq(workflows.ownerUserId, ownerUserId),
          ),
        )
        .returning({ id: workflows.id });
      return deleted.length > 0;
    },
  };
}

const stepSchema = z.object({
  name: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(4000),
  agentId: z.string().trim().min(1).max(200).optional(),
});

const hookSchema = z.object({
  trigger: z.enum(["before_run", "after_run", "before_tool", "after_tool"]),
  action: z.string().trim().min(1).max(4000),
  timeoutMs: z.number().int().min(1).max(MAX_HOOK_TIMEOUT_MS).optional(),
});

const upsertSchema = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/)
    .optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1000).optional(),
  kind: z.enum(["workflow", "hook"]),
  steps: z.array(stepSchema).min(1).max(MAX_STEPS).optional(),
  hook: hookSchema.optional(),
  global: z.boolean().optional(),
});

export function slugifyWorkflow(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || `workflow-${crypto.randomUUID().slice(0, 8)}`;
}

/** The instruction text a workflow's backing skill carries. */
export function workflowInstructions(definition: WorkflowDefinition): string {
  if (definition.kind === "hook") {
    return `Hook (${definition.hook.trigger}, timeout ${definition.hook.timeoutMs}ms): ${definition.hook.action}`;
  }
  return definition.steps
    .map((step, index) => `${index + 1}. ${step.name}: ${step.instruction}`)
    .join("\n");
}

/**
 * Run a hook action with its timeout. Resolves `{timedOut: true}` when the action does not settle
 * inside `timeoutMs`, rather than letting a slow hook hold a run open forever.
 */
export async function runHookWithTimeout<T>(
  action: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<
  | { timedOut: false; value: T }
  | { timedOut: true; error: string }
  | { timedOut: false; error: string }
> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true; error: string }>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({
        timedOut: true,
        error: `Hook timed out after ${timeoutMs}ms.`,
      });
    }, timeoutMs);
  });
  try {
    const result = await Promise.race([
      action(controller.signal).then(
        (value) => ({ timedOut: false as const, value }),
        (error: unknown) => ({
          timedOut: false as const,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
      timeout,
    ]);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type WorkflowRoutesDeps = {
  store: WorkflowStore;
  auditStore?: AuditStore;
  /** The skills store definitions are mirrored into, when this deployment has one. */
  skills?: WorkflowSkillStore;
};

export function createWorkflowRoutes(
  deps: WorkflowRoutesDeps,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const url = new URL(context.req.url);
    const kind = url.searchParams.get("kind");
    const list = await deps.store.list(
      context.var.actor.id,
      kind === "workflow" || kind === "hook" ? kind : undefined,
    );
    return context.json({ workflows: list });
  });

  routes.post("/", requireUser, async (context) => {
    const parsed = upsertSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json(
        {
          error:
            "Send a kind of workflow or hook, a title, and either steps or a hook definition.",
        },
        400,
      );
    }
    const body = parsed.data;
    const actor = context.var.actor;
    if (body.global && actor.role !== "admin") {
      return context.json(
        { error: "Only an administrator writes a deployment-wide workflow." },
        403,
      );
    }
    let definition: WorkflowDefinition;
    if (body.kind === "workflow") {
      if (!body.steps || body.steps.length === 0) {
        return context.json(
          { error: "A workflow needs at least one step." },
          400,
        );
      }
      definition = { kind: "workflow", steps: body.steps };
    } else {
      if (!body.hook) {
        return context.json(
          { error: "A hook needs a trigger, an action and a timeout." },
          400,
        );
      }
      definition = {
        kind: "hook",
        hook: {
          ...body.hook,
          timeoutMs: body.hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
        },
      };
    }
    const slug = body.slug ?? slugifyWorkflow(body.title);
    try {
      const existing = await deps.store.bySlug(slug);
      if (
        existing &&
        existing.ownerUserId !== null &&
        existing.ownerUserId !== actor.id
      ) {
        return context.json(
          { error: "That slug belongs to somebody else's workflow." },
          403,
        );
      }
      const saved = await deps.store.upsert({
        ownerUserId: body.global ? null : actor.id,
        slug,
        title: body.title,
        description: body.description ?? "",
        kind: body.kind,
        definition,
        skillSlug: slug,
      });
      if (deps.skills) {
        await deps.skills
          .installSkill({
            slug,
            title: body.title,
            summary: body.description ?? "",
            instructions: workflowInstructions(definition),
            ownerUserId: body.global ? null : actor.id,
            by: actor.id,
          })
          .catch(() => undefined);
      }
      await audit(deps.auditStore, {
        eventType: "configuration.changed",
        targetType: "workflow",
        targetId: saved.id,
        actorUserId: actor.id,
        payload: { slug, kind: saved.kind, enabled: saved.enabled },
      });
      return context.json({ workflow: saved }, 201);
    } catch (error) {
      if (error instanceof WorkflowRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  routes.put("/:slug/enabled", requireUser, async (context) => {
    const body = await jsonBody(context.req.raw);
    if (typeof body?.enabled !== "boolean") {
      return context.json({ error: "enabled must be true or false." }, 400);
    }
    const existing = await deps.store.bySlug(context.req.param("slug"));
    if (
      !existing ||
      (existing.ownerUserId !== null &&
        existing.ownerUserId !== context.var.actor.id)
    ) {
      return context.json({ error: "That workflow was not found." }, 404);
    }
    const workflow = await deps.store.setEnabled(
      existing.ownerUserId,
      existing.slug,
      body.enabled,
    );
    if (!workflow)
      return context.json({ error: "That workflow was not found." }, 404);
    return context.json({ workflow });
  });

  routes.delete("/:slug", requireUser, async (context) => {
    const slug = context.req.param("slug");
    const existing = await deps.store.bySlug(slug);
    if (!existing)
      return context.json({ error: "That workflow was not found." }, 404);
    if (existing.ownerUserId !== context.var.actor.id) {
      return context.json(
        { error: "You can only delete your own workflow." },
        403,
      );
    }
    const removed = await deps.store.remove(context.var.actor.id, slug);
    if (deps.skills) {
      await deps.skills
        .uninstallSkill(slug, context.var.actor.id)
        .catch(() => undefined);
    }
    if (!removed)
      return context.json({ error: "That workflow was not found." }, 404);
    return context.json({ ok: true });
  });

  return routes;
}
