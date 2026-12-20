/**
 * `/api/research`: research requests as Work (WS-04; 08 §2).
 *
 * The route never dials a vendor itself: it validates the request, offers the task on the unified
 * ledger + queue (same key), and runs it in-process through `runResearchTask`, whose transport is
 * the governed plugin store. Results are read back by task id from the ledger.
 *
 * `POST /api/research` body: `{ objective, botId, mode?: "sample" | "live", sessionId?,
 * requestedUrls?, run?: boolean }`. `run` defaults true (the first slice: one request answers with
 * its brief); `run: false` only enqueues for a worker sweep. A live run needs the caller to be
 * allowed to act as the bot (`canUseBot`), the same check the computer routes use.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

import type { EnterpriseSettingsStore } from "../admin/enterprise-store";
import type { BotAccessCheck } from "../agents/profile-policy";
import type { AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import { allowServiceAccount } from "../auth/service-account";
import type { Database } from "../db/client";
import { tasks } from "../db/schema/work";
import type { WorkQueue } from "./queue";
import {
  RESEARCH_PRODUCER_KIND,
  type ResearchConfig,
  type ResearchRequest,
  type ResearchResult,
  type ResearchTransport,
  runResearchTask,
} from "./research";
import { offerResearch, type ResearchPayload } from "./research-runner";
import type { Task, TaskLedger, TaskReceipt, TaskRun } from "./tasks";

export type ResearchRoutesDeps = {
  ledger: TaskLedger;
  queue: WorkQueue;
  /** Reads the task rows for `GET /api/research`; absent, the list endpoint answers empty. */
  database?: Database;
  /**
   * Test seam for the list: when present, answers the task rows directly instead of reading the
   * database, so the route's scoping and brief/error shaping can be driven without Postgres.
   */
  taskSource?: ResearchTaskSource;
  canUseBot: BotAccessCheck;
  transport: ResearchTransport;
  /** Live research is only offered when the deployment configured a connector or the browser. */
  live?: { browserUrl?: string; browserSecret?: string; enabled?: boolean };
};

export class ResearchRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404,
  ) {
    super(message);
    this.name = "ResearchRequestError";
  }
}

function parseBody(input: unknown): {
  objective: string;
  botId: string;
  mode: "sample" | "live";
  sessionId?: string;
  requestedUrls?: string[];
  run: boolean;
} {
  const body = input as Record<string, unknown> | null;
  const objective = body?.objective;
  const botId = body?.botId;
  if (
    typeof objective !== "string" ||
    !objective.trim() ||
    objective.length > 4000
  )
    throw new ResearchRequestError("A research objective is required.", 400);
  if (typeof botId !== "string" || !botId.trim())
    throw new ResearchRequestError("Choose a Bot to research as.", 400);
  const mode = body?.mode === "live" ? "live" : "sample";
  const urls = Array.isArray(body?.requestedUrls)
    ? body.requestedUrls.filter(
        (item): item is string => typeof item === "string",
      )
    : undefined;
  if (urls && urls.length > 5)
    throw new ResearchRequestError("At most five URLs can be requested.", 400);
  return {
    objective: objective.trim(),
    botId: botId.trim(),
    mode,
    ...(typeof body?.sessionId === "string" && body.sessionId
      ? { sessionId: body.sessionId }
      : {}),
    ...(urls ? { requestedUrls: urls } : {}),
    run: body?.run !== false,
  };
}

export type ResearchRunSummary = {
  task: Task;
  run: TaskRun | null;
  receipt: TaskReceipt | null;
  /** The brief as the run recorded it; the ledger stores the title, the brief and the sources. */
  brief?: {
    text: string;
    sources: ResearchResult["sources"];
    limitations: string[];
    sample: boolean;
  };
  error?: string;
};

export type ResearchListPage = { runs: ResearchRunSummary[] };

/**
 * A task row as the list reads it. Narrowed so a test can drive the route with an in-memory array
 * instead of a database: the route only ever calls `select().from(tasks).where(...)`.
 */
export type ResearchTaskRow = {
  id: string;
  key: string;
  producerKind: Task["producer"]["kind"];
  producerId: string;
  scheduledFor: Date;
  status: Task["status"];
  createdAt: Date;
};

export type ResearchTaskSource = {
  listResearchTasks(input: { actorId: string }): Promise<ResearchTaskRow[]>;
};

/**
 * The production source: every research task whose key names this actor, newest first, at most 25.
 *
 * The actor is matched on `research:<actorId>:` with `substr` rather than `LIKE`: a person id
 * holding `%` or `_` is a literal here, and the scope cannot be widened by a wildcard.
 */
export function databaseResearchTaskSource(
  database: NonNullable<ResearchRoutesDeps["database"]>,
): ResearchTaskSource {
  return {
    async listResearchTasks({ actorId }) {
      const prefix = `research:${actorId}:`;
      return database
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.producerKind, RESEARCH_PRODUCER_KIND),
            sql`substr(${tasks.key}, 1, ${prefix.length}) = ${prefix}`,
          ),
        )
        .orderBy(desc(tasks.createdAt))
        .limit(25);
    },
  };
}

/** What `runResearchTask` writes into the receipt detail for a research run: one JSON line. */
export function receiptDetail(result: ResearchResult): string {
  return JSON.stringify({
    text: result.text,
    sources: result.sources,
    limitations: result.limitations,
    sample: result.sample,
  });
}

function parseReceiptDetail(
  detail: string,
): ResearchRunSummary["brief"] | undefined {
  try {
    const value = JSON.parse(detail) as Partial<ResearchRunSummary["brief"]>;
    if (typeof value?.text === "string" && Array.isArray(value.sources))
      return {
        text: value.text,
        sources: value.sources,
        limitations: Array.isArray(value.limitations) ? value.limitations : [],
        sample: value.sample === true,
      };
  } catch {
    // A plain-text receipt (older rows, or the failure receipt): no brief to read back.
  }
  return undefined;
}

export function createResearchRoutes(
  deps: Omit<ResearchRoutesDeps, "requireUser">,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  /**
   * G38: accept a `research`-scoped service-account token as well as a signed-in person. The
   * service account's actor id is `service-account:<id>`, so its tasks are scoped to it and every
   * request carries its audit row.
   */
  serviceAccounts?: {
    settings: EnterpriseSettingsStore;
    auditStore?: AuditStore;
  },
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use(
    "*",
    serviceAccounts
      ? allowServiceAccount(
          serviceAccounts.settings,
          requireUser,
          "research",
          serviceAccounts.auditStore,
        )
      : requireUser,
    bodyLimit({ maxSize: 16_384 }),
  );
  routes.onError((error, context) => {
    if (error instanceof ResearchRequestError)
      return context.json({ error: error.message }, error.status);
    console.error(
      JSON.stringify({
        type: "research-route-error",
        error: error.name,
        route: context.req.path,
        timestamp: new Date().toISOString(),
      }),
    );
    return context.json({ error: "Research is unavailable. Try again." }, 503);
  });

  routes.post("/", async (context) => {
    const actor = context.var.actor;
    const request = parseBody(await context.req.json().catch(() => null));
    if (!(await deps.canUseBot(actor, request.botId)))
      throw new ResearchRequestError("That Bot is not available to you.", 403);
    const liveEnabled =
      deps.live?.enabled !== false &&
      Boolean(deps.live?.browserUrl || deps.transport);
    const config: ResearchConfig =
      request.mode === "live"
        ? {
            mode: "live" as const,
            ...(deps.live?.browserUrl && deps.live.browserSecret
              ? {
                  provider: "browser" as const,
                  browserUrl: deps.live.browserUrl,
                  browserSecret: deps.live.browserSecret,
                }
              : { provider: "parallel" as const }),
          }
        : { mode: "sample" as const };
    if (request.mode === "live" && !liveEnabled)
      throw new ResearchRequestError(
        "Live research is not configured on this deployment.",
        400,
      );
    // The actor id rides in the key so `GET /api/research` can scope the list without a join.
    const key = `research:${actor.id}:${crypto.randomUUID()}`;
    // The queue payload lands in `work_items.payload`, so the browser secret stays out of it:
    // the sweep reads the deployment's browser config from its own environment instead.
    const queuedConfig: ResearchConfig = {
      mode: config.mode,
      ...(config.provider ? { provider: config.provider } : {}),
    };
    const payload: ResearchPayload = {
      objective: request.objective,
      botId: request.botId,
      actorId: actor.id,
      config: queuedConfig,
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.requestedUrls
        ? { requestedUrls: request.requestedUrls }
        : {}),
    };
    const { queued } = await offerResearch({ queue: deps.queue, key, payload });
    if (!request.run) return context.json({ task: { key }, queued }, 202);
    const input: ResearchRequest & { ledger: TaskLedger } = {
      ledger: deps.ledger,
      key,
      objective: request.objective,
      botId: request.botId,
      actorId: actor.id,
      config,
    };
    if (request.sessionId) input.sessionId = request.sessionId;
    if (request.requestedUrls) input.requestedUrls = request.requestedUrls;
    if (request.mode === "live" && config.provider !== "browser")
      input.transport = deps.transport;
    const result = await runResearchTask(input);
    // Replace the plain-text receipt detail with the brief itself, so the list can show it later.
    if (result.result && result.run.status === "succeeded")
      await deps.ledger
        .setReceiptDetail?.(result.receipt.id, receiptDetail(result.result))
        .catch(() => undefined);
    return context.json(
      {
        task: result.task,
        run: result.run,
        receipt: result.receipt,
        result: result.result,
      },
      result.run.status === "succeeded" ? 200 : 502,
    );
  });

  routes.get("/", async (context) => {
    const actor = context.var.actor;
    const source =
      deps.taskSource ??
      (deps.database ? databaseResearchTaskSource(deps.database) : null);
    if (!source) return context.json({ runs: [] });
    // The scope is enforced here as well as in the query: a source that returned a task another
    // person asked for is filtered out, never shown.
    const rows = (await source.listResearchTasks({ actorId: actor.id })).filter(
      (row) =>
        row.producerKind === RESEARCH_PRODUCER_KIND &&
        row.key.startsWith(`research:${actor.id}:`),
    );
    const runs: ResearchRunSummary[] = [];
    for (const row of rows) {
      const task: Task = {
        id: row.id,
        key: row.key,
        producer: { kind: row.producerKind, id: row.producerId },
        scheduledFor: row.scheduledFor,
        status: row.status,
        createdAt: row.createdAt,
      };
      const run = await deps.ledger.runForTask(row.id);
      const receipt = run ? await deps.ledger.receiptForRun(run.id) : null;
      const brief = receipt ? parseReceiptDetail(receipt.detail) : undefined;
      runs.push({
        task,
        run,
        receipt,
        ...(brief ? { brief } : {}),
        ...(run?.error ? { error: run.error } : {}),
      });
    }
    return context.json({ runs });
  });

  routes.get("/:taskId", async (context) => {
    const taskId = context.req.param("taskId");
    const run = await deps.ledger.runForTask(taskId);
    if (!run)
      throw new ResearchRequestError("That research task was not found.", 404);
    const receipt = await deps.ledger.receiptForRun(run.id);
    return context.json({ taskId, run, receipt });
  });

  return routes;
}
