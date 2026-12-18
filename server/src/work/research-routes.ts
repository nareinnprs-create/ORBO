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
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

import type { BotAccessCheck } from "../agents/profile-policy";
import type { AppVariables } from "../auth/guards";
import type { WorkQueue } from "./queue";
import {
  type ResearchConfig,
  type ResearchRequest,
  type ResearchTransport,
  runResearchTask,
} from "./research";
import { offerResearch, type ResearchPayload } from "./research-runner";
import type { TaskLedger } from "./tasks";

export type ResearchRoutesDeps = {
  ledger: TaskLedger;
  queue: WorkQueue;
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

export function createResearchRoutes(
  deps: Omit<ResearchRoutesDeps, "requireUser">,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser, bodyLimit({ maxSize: 16_384 }));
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
    const key = `research:${crypto.randomUUID()}`;
    const payload: ResearchPayload = {
      objective: request.objective,
      botId: request.botId,
      actorId: actor.id,
      config: { ...config },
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
