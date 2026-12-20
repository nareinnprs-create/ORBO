/**
 * `/api/cloud-sync` (G27): cloud file export and project notes sync jobs.
 *
 * `POST /api/cloud-sync` body: `{ sink: "s3"|"onedrive"|"google-drive", scope: "pages"|"project",
 * sourceId, pathPrefix? }`. The job runs through the unified task ledger (`work/cloud-sync.ts`);
 * the page list is read from the page store as the signed-in actor, so a person can only export
 * spaces and pages they own.
 *
 * `GET /api/cloud-sync` lists the caller's sync jobs and which sinks this deployment has
 * configured (booleans only — never a token or a key). A sink that is not configured refuses the
 * job with a sentence naming what to set, rather than accepting it and failing in the ledger.
 */
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import type { PageStore } from "../pages/store";
import {
  CLOUD_SYNC_PRODUCER_KIND,
  type CloudSink,
  type CloudSinkKind,
  type CloudSyncPayload,
  type CloudSyncSources,
  listCloudSyncTasks,
  runCloudSyncTask,
} from "./cloud-sync";
import type { TaskLedger } from "./tasks";

export type CloudSyncRouteDeps = {
  ledger: TaskLedger;
  database?: Database;
  /** Which sinks are configured, built lazily per request (tokens come from the vault). */
  sinkFor: (kind: CloudSinkKind) => Promise<CloudSink | null>;
  /** The pages export reads; built from the page store when present. */
  sources: CloudSyncSources | null;
};

/** The `CloudSyncSources` over the page store: the actor's own spaces and pages only. */
export function cloudSyncSourcesFromPages(pages: PageStore): CloudSyncSources {
  return {
    async pages({ scope, sourceId, actorId }) {
      if (scope === "pages") {
        // Owner-scoped lookup: a page the actor does not own reads as absent, never as exported.
        const found = await pages
          .getOwnedPage(actorId, sourceId)
          .catch(() => null);
        if (!found) return [];
        return [
          {
            id: found.id,
            title: found.title,
            slug: found.id,
            body: found.content,
          },
        ];
      }
      const listed = await pages.list(actorId, sourceId).catch(() => null);
      if (!listed) return [];
      return listed.map((page) => ({
        id: page.id,
        title: page.title,
        slug: page.id,
        body: page.content,
      }));
    },
  };
}

export function createCloudSyncRoutes(
  deps: CloudSyncRouteDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);

  routes.get("/", async (context) => {
    const actorId = context.var.actor.id;
    const tasks = deps.database
      ? await listCloudSyncTasks(deps.database, actorId)
      : [];
    return context.json({
      jobs: tasks.map((task) => ({
        id: task.id,
        key: task.key,
        status: task.status,
        scheduledFor: task.scheduledFor,
        createdAt: task.createdAt,
      })),
    });
  });

  routes.post("/", async (context) => {
    const actorId = context.var.actor.id;
    const body = (await context.req.json().catch(() => null)) as {
      sink?: unknown;
      scope?: unknown;
      sourceId?: unknown;
      pathPrefix?: unknown;
    } | null;
    const sinkKind =
      body?.sink === "s3" ||
      body?.sink === "onedrive" ||
      body?.sink === "google-drive"
        ? body.sink
        : null;
    const scope =
      body?.scope === "project"
        ? "project"
        : body?.scope === "pages"
          ? "pages"
          : null;
    const sourceId =
      typeof body?.sourceId === "string" ? body.sourceId.trim() : "";
    if (!sinkKind || !scope || !sourceId) {
      return context.json(
        {
          error:
            "Send sink (s3, onedrive or google-drive), scope (pages or project) and sourceId.",
        },
        400,
      );
    }
    if (!deps.sources) {
      return context.json(
        {
          error:
            "Cloud sync is not available: pages are not enabled on this deployment.",
        },
        503,
      );
    }
    const sink = await deps.sinkFor(sinkKind);
    if (!sink) {
      return context.json(
        {
          error: `${sinkKind} is not configured on this deployment. An administrator connects it under Cloud sync.`,
        },
        409,
      );
    }
    const payload: CloudSyncPayload = {
      sink: sinkKind,
      scope,
      sourceId,
      actorId,
      ...(typeof body?.pathPrefix === "string" && body.pathPrefix.trim()
        ? { pathPrefix: body.pathPrefix.trim() }
        : {}),
    };
    const key = `cloud-sync:${actorId}:${crypto.randomUUID()}`;
    const result = await runCloudSyncTask({
      ledger: deps.ledger,
      key,
      payload,
      sink,
      sources: deps.sources,
    });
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

  return routes;
}

export { CLOUD_SYNC_PRODUCER_KIND };
