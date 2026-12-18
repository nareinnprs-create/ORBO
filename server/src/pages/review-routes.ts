/**
 * Review-before-save endpoints (18 §1c, §4; 16 §2.2).
 *
 * State lives in `page_reviews`, not a status column: GET returns the saved page with
 * its `reviewDraft`, `{ deleted: true, ... }` when the page was removed after saving,
 * or `null` when nothing was ever saved. POST is idempotent by `(threadId, toolCallId)`:
 * the same draft returns the same page (201), a different draft or Space is a 409.
 *
 * A thread may only save into a Space its agent can access (`agent_spaces`), and the
 * check runs at decision time, so revoking access between render and approve answers
 * 403 instead of leaking a write. Threads and spaces must belong to the caller; a
 * thread or space that is not theirs is a 404, indistinguishable from absent.
 */
import { and, eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AuditStore } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { agentSpaces, threads } from "../db/schema";
import { PageError } from "./errors";
import { guard, pageRoutesError } from "./routes";
import type { PageStore, ReviewedPage, ReviewReceipt } from "./store";
import {
  pageReviewDraftSchema,
  pageReviewRequest,
  threadIdSchema,
} from "./validation";

export type ReviewStore = PageStore & {
  /** Whether the agent a thread runs as may work in this space. */
  canAccessSpaceForThread: (
    threadId: string,
    spaceId: string,
  ) => Promise<boolean>;
};

/**
 * The production access check: a thread's agent must be a member of the space.
 * The agent id is whatever the threads row recorded; a thread with no agent has no
 * membership and is refused.
 */
export function createReviewAccess(database: Database) {
  return async function canAccessSpaceForThread(
    threadId: string,
    spaceId: string,
  ): Promise<boolean> {
    const [thread] = await database
      .select({ agentId: threads.agentId, ownerUserId: threads.ownerUserId })
      .from(threads)
      .where(eq(threads.threadId, threadId))
      .limit(1);
    if (!thread?.agentId) return false;
    const [membership] = await database
      .select({ agentId: agentSpaces.agentId })
      .from(agentSpaces)
      .where(
        and(
          eq(agentSpaces.agentId, thread.agentId),
          eq(agentSpaces.spaceId, spaceId),
        ),
      )
      .limit(1);
    return Boolean(membership);
  };
}

export type ReviewRoutesDeps = {
  pages: ReviewStore;
  auditStore?: AuditStore;
};

const jsonError = (message: string) => ({ error: message });

const NO_ACCESS = "This agent no longer has access to the selected Space.";

export function createReviewRoutes(
  deps: ReviewRoutesDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const { pages, auditStore } = deps;
  const app = new Hono<{ Variables: AppVariables }>();

  async function threadOwnedBy(ownerUserId: string, threadId: string) {
    const parsed = threadIdSchema.safeParse(threadId);
    if (!parsed.success) throw new PageError("Thread not found.", 404);
    const owner = await pages.threadOwner(parsed.data);
    if (owner !== ownerUserId) throw new PageError("Thread not found.", 404);
    return parsed.data;
  }

  app.get("/:id/reviewed-page/:toolCallId", requireUser, (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const threadId = await threadOwnedBy(actor, context.req.param("id"));
      const toolCallId = context.req.param("toolCallId");
      const receipt: ReviewReceipt | null = await pages.reviewReceipt(
        threadId,
        toolCallId,
      );
      if (!receipt) return context.json(null);
      const allowed = await pages.canAccessSpaceForThread(
        threadId,
        receipt.spaceId,
      );
      const ownedSpace = await pages
        .getSpace(actor, receipt.spaceId)
        .then(() => true)
        .catch(() => false);
      if (!allowed || !ownedSpace)
        return context.json(jsonError(NO_ACCESS), 403);
      const page = await pages.pageById(receipt.spaceId, receipt.pageId);
      if (!page)
        return context.json({
          deleted: true,
          pageId: receipt.pageId,
          spaceId: receipt.spaceId,
          reviewDraft: receipt.draft,
        });
      return context.json({ ...page, reviewDraft: receipt.draft });
    }),
  );

  app.post("/:id/reviewed-page", requireUser, (context) =>
    guard(context, async () => {
      const actor = context.var.actor.id;
      const body = await context.req.json().catch(() => undefined);
      const parsed = pageReviewRequest.safeParse(body);
      if (!parsed.success)
        return context.json(jsonError("Enter a valid page draft."), 400);
      const threadId = await threadOwnedBy(actor, context.req.param("id"));
      const { spaceId, toolCallId, ...draft } = parsed.data;
      const spaceOwned = await pages
        .getSpace(actor, spaceId)
        .then(() => true)
        .catch(() => false);
      if (!spaceOwned) return context.json(jsonError("Space not found."), 404);
      if (!(await pages.canAccessSpaceForThread(threadId, spaceId)))
        return context.json(jsonError(NO_ACCESS), 403);
      const saved: ReviewedPage = await pages.createReviewed(
        actor,
        spaceId,
        draft,
        threadId,
        toolCallId,
      );
      if (auditStore)
        await auditStore.insert({
          eventType: "page.review_saved",
          targetType: "page",
          targetId: saved.id,
          actorUserId: actor,
          payload: { spaceId, threadId, toolCallId },
        });
      return context.json(saved, 201);
    }),
  );

  app.onError((error, context) => pageRoutesError(error, context));
  return app;
}

export { pageReviewDraftSchema };
