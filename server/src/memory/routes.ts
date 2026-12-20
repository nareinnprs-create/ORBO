import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppVariables } from "../auth/guards";
import type { PersonalContextReader } from "../personal-context";
import { PluginRefusedError } from "../plugins/store";
import type { WorkspaceContextStore } from "../workspace-context";
import type { MemoryIngestion } from "./ingestion";
import type { MemoryStore } from "./store";
import {
  MemoryNotFoundError,
  MemoryRefusedError,
  parseMemoryPrefs,
} from "./types";

export type MemoryRouteDeps = {
  /** G15: the one profile every Bot reads, served at GET /api/memory/context. */
  personalContext?: PersonalContextReader;
  /** G16: the desktop's latest app/window report, at GET/PUT /api/memory/workspace. */
  workspace?: WorkspaceContextStore;
};

export function createMemoryRoutes(
  store: MemoryStore,
  ingestion: MemoryIngestion,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  deps: MemoryRouteDeps = {},
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser, bodyLimit({ maxSize: 16_384 }));
  routes.onError((error, context) => {
    if (error instanceof MemoryNotFoundError)
      return context.json({ error: error.message }, 404);
    if (error instanceof SyntaxError)
      return context.json({ error: "Supply valid JSON." }, 400);
    // A connector's policy refusing the read is an answer to give the person, as it is on the
    // plugin routes, and the same sentence `sync` saves on the source.
    if (
      error instanceof MemoryRefusedError ||
      error instanceof PluginRefusedError
    )
      return context.json({ error: error.message }, 400);
    console.error(
      JSON.stringify({
        type: "memory-route-error",
        error: error.name,
        context: { route: context.req.path },
        timestamp: new Date().toISOString(),
      }),
    );
    return context.json({ error: "Memory is unavailable. Try again." }, 503);
  });
  routes.get("/", async (context) =>
    context.json({ memories: await store.list(context.var.actor.id) }),
  );
  /*
   * G17: the person's memory controls. `learningEnabled` stops mining and Bot-formed memories at
   * the store; `retentionDays` re-dates every row and the sweep reclaims what falls past it.
   */
  routes.get("/preferences", async (context) =>
    context.json({
      preferences: await store.readPrefs(context.var.actor.id),
    }),
  );
  // One request for the whole memory screen: prefs, rows and sources together.
  routes.get("/overview", async (context) =>
    context.json({
      preferences: await store.readPrefs(context.var.actor.id),
      memories: await store.list(context.var.actor.id),
      sources: await store.sources(context.var.actor.id),
    }),
  );
  routes.patch("/preferences", async (context) => {
    const input = await body(context.req.raw);
    // Validated here as well as in the store so a bad body answers 400 before any query runs.
    parseMemoryPrefs(input);
    return context.json({
      preferences: await store.setPrefs(context.var.actor.id, input),
    });
  });
  /* G15: one personal profile for the settings screen; the same read every Bot gets. */
  routes.get("/context", async (context) => {
    if (!deps.personalContext)
      throw new MemoryRefusedError("Personal context is not available.");
    return context.json({
      context: await deps.personalContext.read(context.var.actor.id),
    });
  });
  /* G16: the desktop reports what app and window the person is in; a run reads the latest. */
  routes.get("/workspace", async (context) => {
    if (!deps.workspace)
      throw new MemoryRefusedError("Workspace context is not available.");
    return context.json({
      workspace: await deps.workspace.read(context.var.actor.id),
    });
  });
  routes.put("/workspace", async (context) => {
    if (!deps.workspace)
      throw new MemoryRefusedError("Workspace context is not available.");
    return context.json({
      workspace: await deps.workspace.report(
        context.var.actor.id,
        await body(context.req.raw),
      ),
    });
  });
  routes.post("/", async (context) =>
    context.json(
      {
        memory: await store.create(
          context.var.actor.id,
          await body(context.req.raw),
        ),
      },
      201,
    ),
  );
  routes.get("/sources", async (context) =>
    context.json({ sources: await store.sources(context.var.actor.id) }),
  );
  routes.get("/sources/available/:botId", async (context) =>
    context.json({
      tools: await ingestion.availableSources(
        context.var.actor.id,
        context.req.param("botId"),
      ),
    }),
  );
  routes.post("/sources", async (context) =>
    context.json(
      await ingestion.createSource(
        context.var.actor.id,
        await body(context.req.raw),
      ),
      201,
    ),
  );
  routes.patch("/sources/:id", async (context) => {
    const input = await body(context.req.raw);
    if (
      !input ||
      typeof input !== "object" ||
      !("enabled" in input) ||
      typeof input.enabled !== "boolean"
    )
      throw new MemoryRefusedError("Choose whether this source is enabled.");
    return context.json({
      source: await store.setSourceEnabled(
        context.var.actor.id,
        context.req.param("id"),
        input.enabled,
      ),
    });
  });
  routes.post("/sources/:id/sync", async (context) =>
    context.json(
      await ingestion.sync(context.var.actor.id, context.req.param("id")),
    ),
  );
  routes.delete("/sources/:id", async (context) => {
    await store.removeSource(context.var.actor.id, context.req.param("id"));
    return context.body(null, 204);
  });
  routes.patch("/:id", async (context) =>
    context.json({
      memory: await store.update(
        context.var.actor.id,
        context.req.param("id"),
        await body(context.req.raw),
      ),
    }),
  );
  routes.delete("/:id", async (context) => {
    await store.remove(context.var.actor.id, context.req.param("id"));
    return context.body(null, 204);
  });
  return routes;
}
async function body(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.includes("application/json"))
    throw new MemoryRefusedError("Supply JSON memory settings.");
  try {
    return await request.json();
  } catch {
    throw new MemoryRefusedError("The memory settings could not be read.");
  }
}
