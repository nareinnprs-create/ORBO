/**
 * G3 — cloud/background coding runs isolated in a fresh git worktree.
 *
 * A coding run gets its own branch and worktree so parallel runs never share a checkout. The
 * worktree record keeps the repository, base ref, branch, path, host (local / remote / cloud) and
 * a session id. A run can be resumed by session id: the same worktree, the same branch, the next
 * instruction.
 *
 * The git operations are injected (`git`) so route tests run without a repository; the default
 * binds to the local `git` binary.
 */
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { agentWorktrees } from "../db/schema/parity";
import type { TaskLedger } from "../work/tasks";
import { audit, failure, jsonBody, type RequireUser } from "./common";

export const WORKTREE_PRODUCER_KIND = "worktree";
export const MAX_REPOSITORY = 500;
export const MAX_TITLE = 200;

export type WorktreeHost = "local" | "remote" | "cloud";
export type WorktreeStatus = "active" | "completed" | "failed" | "removed";

export type WorktreeRecord = {
  id: string;
  repository: string;
  baseRef: string;
  branch: string;
  worktreePath: string;
  host: WorktreeHost;
  hostUrl: string | null;
  status: WorktreeStatus;
  sessionId: string;
  threadId: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

type WorktreeRow = typeof agentWorktrees.$inferSelect;
function toRecord(row: WorktreeRow): WorktreeRecord {
  return {
    id: row.id,
    repository: row.repository,
    baseRef: row.baseRef,
    branch: row.branch,
    worktreePath: row.worktreePath,
    host: row.host,
    hostUrl: row.hostUrl,
    status: row.status,
    sessionId: row.sessionId,
    threadId: row.threadId,
    result: (row.result as Record<string, unknown> | null) ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class WorktreeRefusedError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 503 = 400,
  ) {
    super(message);
    this.name = "WorktreeRefusedError";
  }
}

/** Git operations the worktree service needs; injected for tests. */
export type WorktreeGit = {
  addWorktree(input: {
    repository: string;
    worktreePath: string;
    branch: string;
    baseRef: string;
  }): Promise<void>;
  removeWorktree(input: {
    repository: string;
    worktreePath: string;
  }): Promise<void>;
  /** Resolve the repository root for a path, or null when it is not a git checkout. */
  rootOf(path: string): Promise<string | null>;
};

export type WorktreeRunner = (input: {
  ownerUserId: string;
  sessionId: string;
  worktreePath: string;
  branch: string;
  repository: string;
  instruction: string;
}) => Promise<{ text: string; details?: Record<string, unknown> }>;

export type WorktreeStore = {
  create(input: {
    ownerUserId: string;
    repository: string;
    baseRef: string;
    branch: string;
    worktreePath: string;
    host: WorktreeHost;
    hostUrl?: string | null;
    sessionId: string;
    threadId?: string | null;
  }): Promise<WorktreeRecord>;
  get(ownerUserId: string, id: string): Promise<WorktreeRecord | null>;
  bySession(
    ownerUserId: string,
    sessionId: string,
  ): Promise<WorktreeRecord | null>;
  list(ownerUserId: string, limit?: number): Promise<WorktreeRecord[]>;
  update(
    ownerUserId: string,
    id: string,
    patch: {
      status?: WorktreeStatus;
      result?: Record<string, unknown> | null;
      error?: string | null;
      threadId?: string | null;
      hostUrl?: string | null;
    },
  ): Promise<WorktreeRecord | null>;
};

export function createWorktreeStore(database: Database): WorktreeStore {
  return {
    async create(input) {
      const now = new Date();
      const [row] = await database
        .insert(agentWorktrees)
        .values({
          id: `wt_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          repository: input.repository,
          baseRef: input.baseRef,
          branch: input.branch,
          worktreePath: input.worktreePath,
          host: input.host,
          hostUrl: input.hostUrl ?? null,
          status: "active",
          sessionId: input.sessionId,
          threadId: input.threadId ?? null,
          result: null,
          error: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!row) throw new Error("The worktree could not be recorded.");
      return toRecord(row);
    },
    async get(ownerUserId, id) {
      const [row] = await database
        .select()
        .from(agentWorktrees)
        .where(
          and(
            eq(agentWorktrees.id, id),
            eq(agentWorktrees.ownerUserId, ownerUserId),
          ),
        )
        .limit(1);
      return row ? toRecord(row) : null;
    },
    async bySession(ownerUserId, sessionId) {
      const [row] = await database
        .select()
        .from(agentWorktrees)
        .where(
          and(
            eq(agentWorktrees.sessionId, sessionId),
            eq(agentWorktrees.ownerUserId, ownerUserId),
          ),
        )
        .limit(1);
      return row ? toRecord(row) : null;
    },
    async list(ownerUserId, limit = 50) {
      const rows = await database
        .select()
        .from(agentWorktrees)
        .where(eq(agentWorktrees.ownerUserId, ownerUserId))
        .orderBy(desc(agentWorktrees.createdAt))
        .limit(Math.min(Math.max(limit, 1), 200));
      return rows.map(toRecord);
    },
    async update(ownerUserId, id, patch) {
      const [row] = await database
        .update(agentWorktrees)
        .set({
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.result !== undefined ? { result: patch.result } : {}),
          ...(patch.error !== undefined ? { error: patch.error } : {}),
          ...(patch.threadId !== undefined ? { threadId: patch.threadId } : {}),
          ...(patch.hostUrl !== undefined ? { hostUrl: patch.hostUrl } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(agentWorktrees.id, id),
            eq(agentWorktrees.ownerUserId, ownerUserId),
          ),
        )
        .returning();
      return row ? toRecord(row) : null;
    },
  };
}

/** Local git, shelled out with argument arrays (never a shell string). */
export function localGit(root: string): WorktreeGit {
  const run = async (args: string[]) => {
    const proc = Bun.spawn(["git", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    if (code !== 0)
      throw new Error(stderr.trim() || `git ${args[0]} exited ${code}`);
  };
  return {
    async addWorktree({ repository, worktreePath, branch, baseRef }) {
      await run([
        "-C",
        repository,
        "worktree",
        "add",
        "-b",
        branch,
        worktreePath,
        baseRef,
      ]);
    },
    async removeWorktree({ repository, worktreePath }) {
      await run([
        "-C",
        repository,
        "worktree",
        "remove",
        "--force",
        worktreePath,
      ]);
    },
    async rootOf(path) {
      const proc = Bun.spawn(
        ["git", "-C", path, "rev-parse", "--show-toplevel"],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      if ((await proc.exited) !== 0) return null;
      const out = (await new Response(proc.stdout).text()).trim();
      return out || null;
    },
  };
}

function slugBranch(prefix: string): string {
  return `${prefix}/${crypto.randomUUID().slice(0, 8)}`;
}

export type WorktreeServiceDeps = {
  store: WorktreeStore;
  auditStore?: AuditStore;
  ledger?: TaskLedger;
  git?: WorktreeGit;
  runner?: WorktreeRunner;
  /** Directory under which fresh worktrees are created. Defaults to `<repo>/.orbo-worktrees`. */
  worktreeRoot?: (repository: string) => string;
  /** Host selector default; a request may override per run. */
  defaultHost?: WorktreeHost;
};

export function createWorktreeService(deps: WorktreeServiceDeps) {
  const git = deps.git ?? localGit(process.cwd());
  const worktreeRoot =
    deps.worktreeRoot ?? ((repository) => `${repository}/.orbo-worktrees`);

  async function execute(
    ownerUserId: string,
    record: WorktreeRecord,
    instruction: string,
  ): Promise<WorktreeRecord> {
    let ledgerRunId: string | null = null;
    if (deps.ledger) {
      try {
        const offered = await deps.ledger.offer({
          key: `worktree:${ownerUserId}:${record.id}`,
          producer: { kind: WORKTREE_PRODUCER_KIND, id: record.sessionId },
          scheduledFor: new Date(),
        });
        if (offered.task.status === "open") {
          const run = await deps.ledger.startRun(offered.task.id);
          ledgerRunId = run.id;
        }
      } catch {
        // Ledger optional.
      }
    }
    try {
      if (!deps.runner)
        throw new WorktreeRefusedError(
          "Coding runs are not configured on this deployment.",
          503,
        );
      const outcome = await deps.runner({
        ownerUserId,
        sessionId: record.sessionId,
        worktreePath: record.worktreePath,
        branch: record.branch,
        repository: record.repository,
        instruction,
      });
      const finished =
        (await deps.store.update(ownerUserId, record.id, {
          status: "completed",
          result: { text: outcome.text, ...(outcome.details ?? {}) },
          error: null,
        })) ?? record;
      if (ledgerRunId) {
        await deps.ledger
          ?.finishRun(ledgerRunId, "succeeded")
          .catch(() => undefined);
        await deps.ledger
          ?.recordReceipt(ledgerRunId, {
            title: `Coding run finished: ${record.branch}`,
            detail: outcome.text.slice(0, 160),
          })
          .catch(() => undefined);
      }
      return finished;
    } catch (error) {
      const message = failure(error);
      const failed =
        (await deps.store.update(ownerUserId, record.id, {
          status: "failed",
          error: message,
        })) ?? record;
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

    async create(
      ownerUserId: string,
      input: {
        repository: string;
        baseRef?: string;
        host?: WorktreeHost;
        hostUrl?: string | null;
        threadId?: string | null;
        branchPrefix?: string;
      },
    ): Promise<WorktreeRecord> {
      const repository = input.repository.trim();
      if (!repository)
        throw new WorktreeRefusedError("A repository is required.");
      const root = await git.rootOf(repository);
      if (!root)
        throw new WorktreeRefusedError(
          "That path is not a git repository this deployment can reach.",
          400,
        );
      const host = input.host ?? deps.defaultHost ?? "local";
      const baseRef = (input.baseRef ?? "HEAD").trim();
      const branch = slugBranch(input.branchPrefix ?? "orbo/run");
      const worktreePath = `${worktreeRoot(root)}/${crypto.randomUUID().slice(0, 8)}`;
      try {
        await git.addWorktree({
          repository: root,
          worktreePath,
          branch,
          baseRef,
        });
      } catch (error) {
        throw new WorktreeRefusedError(
          `The worktree could not be created: ${failure(error)}`,
          409,
        );
      }
      const record = await deps.store.create({
        ownerUserId,
        repository: root,
        baseRef,
        branch,
        worktreePath,
        host,
        hostUrl: input.hostUrl ?? null,
        sessionId: `sess_${crypto.randomUUID()}`,
        threadId: input.threadId ?? null,
      });
      await audit(deps.auditStore, {
        eventType: "configuration.changed",
        targetType: "agent_worktree",
        targetId: record.id,
        actorUserId: ownerUserId,
        payload: {
          host: record.host,
          branch: record.branch,
          sessionId: record.sessionId,
        },
      });
      return record;
    },

    async run(
      ownerUserId: string,
      id: string,
      instruction: string,
    ): Promise<WorktreeRecord> {
      const record = await deps.store.get(ownerUserId, id);
      if (!record)
        throw new WorktreeRefusedError("That worktree was not found.", 404);
      if (record.status === "removed")
        throw new WorktreeRefusedError(
          "That worktree has been removed and cannot run.",
          409,
        );
      return execute(ownerUserId, record, instruction);
    },

    /** Resume a coding run by its session id: the same worktree, the next instruction. */
    async resume(
      ownerUserId: string,
      sessionId: string,
      instruction: string,
    ): Promise<WorktreeRecord> {
      const record = await deps.store.bySession(ownerUserId, sessionId);
      if (!record)
        throw new WorktreeRefusedError(
          "No coding run with that session id was found.",
          404,
        );
      if (record.status === "removed")
        throw new WorktreeRefusedError(
          "That worktree has been removed and cannot resume.",
          409,
        );
      return execute(ownerUserId, record, instruction);
    },

    async remove(ownerUserId: string, id: string): Promise<WorktreeRecord> {
      const record = await deps.store.get(ownerUserId, id);
      if (!record)
        throw new WorktreeRefusedError("That worktree was not found.", 404);
      if (record.status !== "removed") {
        await git
          .removeWorktree({
            repository: record.repository,
            worktreePath: record.worktreePath,
          })
          .catch(() => undefined);
        await deps.store.update(ownerUserId, id, { status: "removed" });
      }
      return (await deps.store.get(ownerUserId, id)) ?? record;
    },

    async get(ownerUserId: string, id: string) {
      return deps.store.get(ownerUserId, id);
    },
    async list(ownerUserId: string) {
      return deps.store.list(ownerUserId);
    },
  };
}

export type WorktreeService = ReturnType<typeof createWorktreeService>;

const createSchema = z.object({
  repository: z.string().trim().min(1).max(MAX_REPOSITORY),
  baseRef: z.string().trim().min(1).max(200).optional(),
  host: z.enum(["local", "remote", "cloud"]).optional(),
  hostUrl: z.string().trim().url().max(500).optional(),
  threadId: z.string().trim().min(1).max(200).optional(),
  instruction: z.string().trim().min(1).max(8000).optional(),
  /** Run now, waiting for the result, instead of creating the worktree only. */
  run: z.boolean().optional(),
});

const runSchema = z.object({
  instruction: z.string().trim().min(1).max(8000),
});

export function createWorktreeRoutes(
  service: WorktreeService,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const worktrees = await service.list(context.var.actor.id);
    return context.json({ worktrees });
  });

  routes.post("/", requireUser, async (context) => {
    const parsed = createSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json(
        { error: "A repository path is required to create a worktree." },
        400,
      );
    }
    const body = parsed.data;
    const actorId = context.var.actor.id;
    try {
      let record = await service.create(actorId, {
        repository: body.repository,
        ...(body.baseRef ? { baseRef: body.baseRef } : {}),
        ...(body.host ? { host: body.host } : {}),
        ...(body.hostUrl ? { hostUrl: body.hostUrl } : {}),
        ...(body.threadId ? { threadId: body.threadId } : {}),
      });
      if (body.run && body.instruction) {
        record = await service.run(actorId, record.id, body.instruction);
      }
      return context.json({ worktree: record }, 201);
    } catch (error) {
      if (error instanceof WorktreeRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  routes.get("/:id", requireUser, async (context) => {
    const worktree = await service.get(
      context.var.actor.id,
      context.req.param("id"),
    );
    if (!worktree)
      return context.json({ error: "That worktree was not found." }, 404);
    return context.json({ worktree });
  });

  routes.post("/:id/run", requireUser, async (context) => {
    const parsed = runSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json({ error: "An instruction is required." }, 400);
    }
    try {
      const worktree = await service.run(
        context.var.actor.id,
        context.req.param("id"),
        parsed.data.instruction,
      );
      return context.json({ worktree });
    } catch (error) {
      if (error instanceof WorktreeRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  routes.delete("/:id", requireUser, async (context) => {
    try {
      const worktree = await service.remove(
        context.var.actor.id,
        context.req.param("id"),
      );
      return context.json({ worktree });
    } catch (error) {
      if (error instanceof WorktreeRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  /** Resume by session id — a separate path so a session id is never confused with a worktree id. */
  routes.post("/sessions/:sessionId/resume", requireUser, async (context) => {
    const parsed = runSchema.safeParse(await jsonBody(context.req.raw));
    if (!parsed.success) {
      return context.json({ error: "An instruction is required." }, 400);
    }
    try {
      const worktree = await service.resume(
        context.var.actor.id,
        context.req.param("sessionId"),
        parsed.data.instruction,
      );
      return context.json({ worktree });
    } catch (error) {
      if (error instanceof WorktreeRefusedError)
        return context.json({ error: error.message }, error.status);
      throw error;
    }
  });

  return routes;
}
