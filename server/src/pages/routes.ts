/**
 * Spaces / Pages / PDFs HTTP surface (16 §2.2; 23 §2.2; 08 §7).
 *
 * Mounted additively at `/api/spaces` and `/api/pages`. Every route sits behind
 * `requireUser`; the owner id comes from the session actor, never the body, and the
 * store scopes every statement by it. Mutations emit one audit row naming the page
 * or space — never page content or PDF form values, which are the person's data.
 */
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AuditEventType, AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import { PAGE_LIMITS, PageError } from "./errors";
import type { PdfStore } from "./pdf-store";
import { createReviewRoutes } from "./review-routes";
import type { PageStore } from "./store";

export type PageRoutesDeps = {
  pages: PageStore;
  pdf?: PdfStore;
  auditStore?: AuditStore;
};

/** Review routes additionally need the space-access check. */
export type CanonicalPageRoutesDeps = Omit<PageRoutesDeps, "pages"> & {
  pages: PageStore & import("./review-routes").ReviewStore;
};

const jsonError = (message: string) => ({ error: message });

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

export type ErrorContext = {
  json: (body: unknown, status: ContentfulStatusCode) => Response;
};

/**
 * Handles a refusal inside a handler. Hono resolves `onError` of the sub-app that
 * owns the matched route, so a route mounted on another sub-app must translate its
 * own errors rather than rely on this module's `onError` alone.
 */
export async function guard<T>(
  context: ErrorContext,
  run: () => Promise<T | Response>,
): Promise<Response> {
  try {
    // A handler answers with a HonoResponse or a Response; both are final as-is.
    return (await run()) as Response;
  } catch (error) {
    return pageRoutesError(error as Error, context);
  }
}

function refusal(message: string, status: number): Response {
  return Response.json(jsonError(message), { status });
}

export function pageRoutesError(
  error: Error,
  _context: ErrorContext,
): Response {
  if (error instanceof SyntaxError)
    return refusal("Invalid JSON request.", 400);
  if (error instanceof PageError) return refusal(error.message, error.status);
  // Drizzle wraps driver errors; a refused constraint is still a PageError-shaped answer.
  const wrapped = (error as { cause?: unknown })?.cause;
  if (wrapped instanceof PageError)
    return refusal(wrapped.message, wrapped.status);
  return refusal(
    "Page operation could not complete. Retry; your draft has not been discarded.",
    503,
  );
}

export function createPageRoutes(
  deps: PageRoutesDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const { pages, pdf, auditStore } = deps;
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireUser);

  async function audit(
    actorUserId: string,
    eventType: Extract<
      AuditEventType,
      `page.${string}` | `space.${string}` | `document.${string}`
    >,
    targetType: string,
    targetId: string,
    payload: Record<string, unknown>,
  ) {
    if (!auditStore) return;
    await auditStore.insert({
      eventType,
      targetType,
      targetId,
      actorUserId,
      payload,
    });
  }

  // ---- Spaces -------------------------------------------------------------

  app.get("/", (context) =>
    guard(context, async () => {
      const spaces = await pages.listSpaces(context.var.actor.id);
      return context.json({ spaces });
    }),
  );

  app.post("/", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const space = await pages.createSpace(
        actor,
        await readJson(context.req.raw),
      );
      await audit(actor, "space.created", "space", space.id, {
        name: space.name,
      });
      return context.json({ space }, 201);
    }),
  );

  app.get("/:spaceId", (context) =>
    guard(context, async () => {
      const space = await pages.getSpace(
        context.var.actor.id,
        context.req.param("spaceId"),
      );
      return context.json({ space });
    }),
  );

  app.patch("/:spaceId", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const space = await pages.updateSpace(
        actor,
        context.req.param("spaceId"),
        await readJson(context.req.raw),
      );
      await audit(actor, "space.updated", "space", space.id, {
        name: space.name,
      });
      return context.json({ space });
    }),
  );

  app.delete("/:spaceId", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const spaceId = context.req.param("spaceId");
      const deleted = await pages.deleteSpace(actor, spaceId);
      if (!deleted) return context.json(jsonError("Space not found."), 404);
      await audit(actor, "space.deleted", "space", spaceId, {});
      return context.json({ ok: true });
    }),
  );

  // ---- Pages in a space ---------------------------------------------------

  app.get("/:spaceId/pages", (context) =>
    guard(context, async () => {
      const listed = await pages.list(
        context.var.actor.id,
        context.req.param("spaceId"),
      );
      return context.json({ pages: listed });
    }),
  );

  app.post("/:spaceId/pages", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const page = await pages.create(
        actor,
        context.req.param("spaceId"),
        await readJson(context.req.raw),
      );
      await audit(actor, "page.created", "page", page.id, {
        spaceId: page.spaceId,
        title: page.title,
      });
      return context.json({ page }, 201);
    }),
  );

  app.get("/:spaceId/pages/:id", (context) =>
    guard(context, async () => {
      const page = await pages.get(
        context.var.actor.id,
        context.req.param("spaceId"),
        context.req.param("id"),
      );
      return context.json({ page });
    }),
  );

  app.patch("/:spaceId/pages/:id", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const page = await pages.update(
        actor,
        context.req.param("spaceId"),
        context.req.param("id"),
        await readJson(context.req.raw),
      );
      await audit(actor, "page.updated", "page", page.id, {
        spaceId: page.spaceId,
        revision: page.revision,
      });
      return context.json({ page });
    }),
  );

  app.delete("/:spaceId/pages/:id", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const spaceId = context.req.param("spaceId");
      const id = context.req.param("id");
      const deleted = await pages.delete(actor, spaceId, id);
      if (!deleted)
        return context.json(jsonError("Page not found in this Space."), 404);
      await audit(actor, "page.deleted", "page", id, { spaceId });
      return context.json({ ok: true });
    }),
  );

  // ---- PDFs in a space ----------------------------------------------------

  app.get("/:spaceId/files", (context) =>
    guard(context, async () => {
      if (!pdf)
        return context.json(jsonError("Documents are not available."), 503);
      const files = await pdf.list(
        context.var.actor.id,
        context.req.param("spaceId"),
      );
      return context.json({ files });
    }),
  );

  app.post("/:spaceId/files", (context) =>
    guard(context, async () => {
      if (!pdf)
        return context.json(jsonError("Documents are not available."), 503);
      const actor = context.var.actor.id;
      const spaceId = context.req.param("spaceId");
      const form = await context.req.formData().catch(() => null);
      const file = form?.get("file");
      if (!file || typeof file === "string")
        return context.json(jsonError("Choose a PDF to upload."), 400);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const artifact = await pdf.upload(
        actor,
        spaceId,
        file.name || "document.pdf",
        bytes,
      );
      await audit(actor, "document.uploaded", "document", artifact.id, {
        spaceId,
        pageCount: artifact.pageCount,
      });
      return context.json({ file: artifact }, 201);
    }),
  );

  app.get("/:spaceId/files/:id/content", (context) =>
    guard(context, async () => {
      if (!pdf)
        return context.json(jsonError("Documents are not available."), 503);
      const { artifact, bytes } = await pdf.content(
        context.var.actor.id,
        context.req.param("spaceId"),
        context.req.param("id"),
      );
      const inline = context.req.query("disposition") !== "attachment";
      return new Response(bytes as unknown as BodyInit, {
        headers: {
          "content-type": artifact.mimeType,
          "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(artifact.name)}`,
          "cache-control": "private, no-store",
        },
      });
    }),
  );

  app.post("/:spaceId/files/:id/fill", (context) =>
    guard(context, async () => {
      if (!pdf)
        return context.json(jsonError("Documents are not available."), 503);
      const actor = context.var.actor.id;
      const spaceId = context.req.param("spaceId");
      const id = context.req.param("id");
      const body = (await readJson(context.req.raw)) as {
        fields?: unknown;
        operationKey?: unknown;
      } | null;
      if (
        !body ||
        typeof body.fields !== "object" ||
        body.fields === null ||
        Array.isArray(body.fields)
      )
        return context.json(jsonError("Provide form fields to fill."), 400);
      const result = await pdf.fill(
        actor,
        spaceId,
        id,
        body.fields as Record<string, unknown>,
        typeof body.operationKey === "string" ? body.operationKey : undefined,
      );
      await audit(actor, "document.filled", "document", result.artifact.id, {
        spaceId,
        parentId: id,
        pageCount: result.artifact.pageCount,
      });
      return context.json(
        { file: result.artifact, receipt: result.receipt },
        201,
      );
    }),
  );

  app.get("/:spaceId/files/:id/receipt", (context) =>
    guard(context, async () => {
      if (!pdf)
        return context.json(jsonError("Documents are not available."), 503);
      const receipt = await pdf.receipt(
        context.var.actor.id,
        context.req.param("spaceId"),
        context.req.param("id"),
      );
      return context.json({ receipt });
    }),
  );

  app.onError((error, context) => pageRoutesError(error, context));
  return app;
}

/**
 * Canonical `/api/pages/:id` surface plus the review endpoints (08 §7: canonical
 * `/api/pages`). Pages are addressed directly here; the space-scoped list/create
 * routes live on `/api/spaces`.
 */
export function createCanonicalPageRoutes(
  deps: CanonicalPageRoutesDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const { pages, auditStore } = deps;
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireUser);
  // Review endpoints share this mount: `/api/pages/:threadId/reviewed-page`.
  app.route("/", createReviewRoutes({ pages, auditStore }, requireUser));

  app.get("/:id", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const spaceId = context.req.query("spaceId");
      if (!spaceId) return context.json(jsonError("spaceId is required."), 400);
      const page = await pages.get(actor, spaceId, context.req.param("id"));
      return context.json({ page });
    }),
  );

  app.patch("/:id", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const spaceId = context.req.query("spaceId");
      if (!spaceId) return context.json(jsonError("spaceId is required."), 400);
      const page = await pages.update(
        actor,
        spaceId,
        context.req.param("id"),
        await readJson(context.req.raw),
      );
      if (auditStore)
        await auditStore.insert({
          eventType: "page.updated",
          targetType: "page",
          targetId: page.id,
          actorUserId: actor,
          payload: { spaceId: page.spaceId, revision: page.revision },
        });
      return context.json({ page });
    }),
  );

  app.delete("/:id", (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const spaceId = context.req.query("spaceId");
      if (!spaceId) return context.json(jsonError("spaceId is required."), 400);
      const id = context.req.param("id");
      const deleted = await pages.delete(actor, spaceId, id);
      if (!deleted)
        return context.json(jsonError("Page not found in this Space."), 404);
      if (auditStore)
        await auditStore.insert({
          eventType: "page.deleted",
          targetType: "page",
          targetId: id,
          actorUserId: actor,
          payload: { spaceId },
        });
      return context.json({ ok: true });
    }),
  );

  app.onError((error, context) => pageRoutesError(error, context));
  return app;
}

export { PAGE_LIMITS };
