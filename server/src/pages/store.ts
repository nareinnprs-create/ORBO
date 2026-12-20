/**
 * Spaces + Pages persistence (08 §7; 16 §4 steps 1–2).
 *
 * One person owns their spaces and pages (`owner_user_id`); every read and write is
 * scoped by owner at the statement that touches the row, never by filtering a broader
 * read afterwards. A space belongs to exactly one person, so "space exists" and "the
 * caller owns the space" are the same question and an outsider gets 404, not 403 —
 * the row is not theirs to know about.
 *
 * Revision concurrency is a single `UPDATE ... WHERE revision = ?` statement: two
 * writers sending the same `expectedRevision` cannot both match, the loser gets 0 rows
 * and a 409 naming the reload rule. No transaction or row lock is needed for that
 * half. The two multi-row operations — delete reparenting children and createReviewed
 * writing a page plus its receipt — run in one transaction so a crash between the two
 * statements cannot orphan a child or leave a page with no receipt.
 */
import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { pageReviews, pages, spaces, threads } from "../db/schema";
import { PAGE_LIMITS, PageError } from "./errors";
import {
  type PageInput,
  type PagePatch,
  type PageReviewDraft,
  pageInput,
  pagePatch,
  pageReviewDraftSchema,
  spaceInput,
  spacePatch,
} from "./validation";

export type PageRecord = {
  id: string;
  spaceId: string;
  parentId: string | null;
  title: string;
  content: string;
  format: string;
  revision: number;
  sourceThreadId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SpaceRecord = {
  id: string;
  name: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
};

export type ReviewedPage = PageRecord & {
  reviewDraft: PageReviewDraft | null;
};

export type ReviewReceipt = {
  pageId: string;
  spaceId: string;
  draft: PageReviewDraft | null;
};

export type PageStore = {
  createSpace: (ownerUserId: string, input: unknown) => Promise<SpaceRecord>;
  listSpaces: (ownerUserId: string) => Promise<SpaceRecord[]>;
  getSpace: (ownerUserId: string, spaceId: string) => Promise<SpaceRecord>;
  updateSpace: (
    ownerUserId: string,
    spaceId: string,
    input: unknown,
  ) => Promise<SpaceRecord>;
  deleteSpace: (ownerUserId: string, spaceId: string) => Promise<boolean>;
  list: (ownerUserId: string, spaceId: string) => Promise<PageRecord[]>;
  get: (
    ownerUserId: string,
    spaceId: string,
    id: string,
  ) => Promise<PageRecord>;
  create: (
    ownerUserId: string,
    spaceId: string,
    input: unknown,
    sourceThreadId?: string | null,
  ) => Promise<PageRecord>;
  update: (
    ownerUserId: string,
    spaceId: string,
    id: string,
    input: unknown,
  ) => Promise<PageRecord>;
  delete: (
    ownerUserId: string,
    spaceId: string,
    id: string,
  ) => Promise<boolean>;
  reviewReceipt: (
    threadId: string,
    toolCallId: string,
  ) => Promise<ReviewReceipt | null>;
  createReviewed: (
    ownerUserId: string,
    spaceId: string,
    draft: Pick<PageReviewDraft, "title" | "content">,
    threadId: string,
    toolCallId: string,
  ) => Promise<ReviewedPage>;
  /** The page row behind a receipt, or null when the page was deleted. */
  pageById: (spaceId: string, id: string) => Promise<PageRecord | null>;
  /** The owner of a thread row, or null when no such thread exists. */
  threadOwner: (threadId: string) => Promise<string | null>;
  /** The page a thread minted (review save or `source_thread_id`), or null. */
  pageForThread: (
    ownerUserId: string,
    threadId: string,
  ) => Promise<PageRecord | null>;
  /**
   * G21/G22: every page the person owns, across their spaces, for knowledge indexing
   * and for the agent's page search. Owner-scoped in the join, not filtered after.
   */
  listOwnedPages: (ownerUserId: string) => Promise<PageRecord[]>;
  /**
   * G21/G22: resolve a page the person owns from its id alone (no space id needed), for
   * agent tools that hold a page id from a search hit or a thread. Null when not theirs.
   */
  getOwnedPage: (ownerUserId: string, id: string) => Promise<PageRecord | null>;
};

function pageRecord(row: typeof pages.$inferSelect): PageRecord {
  return {
    id: row.id,
    spaceId: row.spaceId,
    parentId: row.parentId,
    title: row.title,
    content: row.content,
    format: row.format,
    revision: row.revision,
    sourceThreadId: row.sourceThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function spaceRecord(row: typeof spaces.$inferSelect): SpaceRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const PAGE_ERROR_BAD_INPUT =
  "Pages require a title up to 160 characters and content up to 100,000 characters.";

export function createPageStore(database: Database): PageStore {
  type Executor = Pick<Database, "select" | "insert">;

  async function requireSpace(
    executor: Executor,
    ownerUserId: string,
    spaceId: string,
  ): Promise<SpaceRecord> {
    const [row] = await executor
      .select()
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.ownerUserId, ownerUserId)))
      .limit(1);
    if (!row) throw new PageError("Space not found.", 404);
    return spaceRecord(row);
  }

  async function pageInSpace(
    executor: Executor,
    spaceId: string,
    id: string,
  ): Promise<PageRecord | null> {
    const [row] = await executor
      .select()
      .from(pages)
      .where(and(eq(pages.id, id), eq(pages.spaceId, spaceId)))
      .limit(1);
    return row ? pageRecord(row) : null;
  }

  async function get(
    ownerUserId: string,
    spaceId: string,
    id: string,
  ): Promise<PageRecord> {
    await requireSpace(database, ownerUserId, spaceId);
    const page = await pageInSpace(database, spaceId, id);
    if (!page) throw new PageError("Page not found in this Space.", 404);
    return page;
  }

  /** Walks the parent chain; a cycle is a 400 naming the rule, never a hang. */
  async function assertNoCycle(
    executor: Executor,
    spaceId: string,
    parentId: string | null,
    id?: string,
  ) {
    const seen = new Set<string | undefined>([id]);
    let cursor = parentId;
    while (cursor) {
      if (seen.has(cursor))
        throw new PageError(
          "A page cannot be moved into itself or a descendant.",
          400,
        );
      seen.add(cursor);
      const parent = await pageInSpace(executor, spaceId, cursor);
      if (!parent)
        throw new PageError("Parent page not found in this Space.", 400);
      cursor = parent.parentId;
    }
  }

  async function insertPage(
    executor: Executor,
    ownerUserId: string,
    spaceId: string,
    input: PageInput,
    sourceThreadId: string | null,
  ): Promise<PageRecord> {
    const id = crypto.randomUUID();
    const [row] = await executor
      .insert(pages)
      .values({
        id,
        spaceId,
        parentId: input.parentId,
        ownerUserId,
        title: input.title,
        content: input.content,
        format: "markdown",
        revision: 1,
        sourceThreadId,
      })
      .returning();
    if (!row) throw new PageError("Page could not be created.", 500);
    return pageRecord(row);
  }

  return {
    async createSpace(ownerUserId, input) {
      const parsed = spaceInput.safeParse(input);
      if (!parsed.success)
        throw new PageError(
          "A space needs a name up to 60 characters and a description up to 500 characters.",
          400,
        );
      const [row] = await database
        .insert(spaces)
        .values({
          id: crypto.randomUUID(),
          ownerUserId,
          name: parsed.data.name,
          description: parsed.data.description,
        })
        .returning();
      if (!row) throw new PageError("Space could not be created.", 500);
      return spaceRecord(row);
    },

    async listSpaces(ownerUserId) {
      const rows = await database
        .select()
        .from(spaces)
        .where(eq(spaces.ownerUserId, ownerUserId))
        .orderBy(desc(spaces.updatedAt), desc(spaces.id));
      return rows.map(spaceRecord);
    },

    async getSpace(ownerUserId, spaceId) {
      return requireSpace(database, ownerUserId, spaceId);
    },

    async updateSpace(ownerUserId, spaceId, input) {
      await requireSpace(database, ownerUserId, spaceId);
      const parsed = spacePatch.safeParse(input);
      if (!parsed.success || Object.keys(parsed.data).length === 0)
        throw new PageError(
          "A space needs a name up to 60 characters and a description up to 500 characters.",
          400,
        );
      const [row] = await database
        .update(spaces)
        .set({
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.description !== undefined
            ? { description: parsed.data.description }
            : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(spaces.id, spaceId), eq(spaces.ownerUserId, ownerUserId)))
        .returning();
      if (!row) throw new PageError("Space not found.", 404);
      return spaceRecord(row);
    },

    async deleteSpace(ownerUserId, spaceId) {
      const deleted = await database
        .delete(spaces)
        .where(and(eq(spaces.id, spaceId), eq(spaces.ownerUserId, ownerUserId)))
        .returning({ id: spaces.id });
      return deleted.length > 0;
    },

    async list(ownerUserId, spaceId) {
      await requireSpace(database, ownerUserId, spaceId);
      const rows = await database
        .select()
        .from(pages)
        .where(eq(pages.spaceId, spaceId))
        .orderBy(asc(pages.createdAt), asc(pages.id));
      return rows.map(pageRecord);
    },

    get,

    async create(ownerUserId, spaceId, input, sourceThreadId = null) {
      await requireSpace(database, ownerUserId, spaceId);
      const parsed = pageInput.safeParse(input);
      if (!parsed.success) throw new PageError(PAGE_ERROR_BAD_INPUT, 400);
      await assertNoCycle(database, spaceId, parsed.data.parentId);
      return insertPage(
        database,
        ownerUserId,
        spaceId,
        parsed.data,
        sourceThreadId,
      );
    },

    async update(ownerUserId, spaceId, id, input) {
      await requireSpace(database, ownerUserId, spaceId);
      const parsed = pagePatch.safeParse(input);
      if (!parsed.success)
        throw new PageError(
          "A valid page patch and expectedRevision are required.",
          400,
        );
      const data: PagePatch = parsed.data;
      const current = await pageInSpace(database, spaceId, id);
      if (!current) throw new PageError("Page not found in this Space.", 404);
      if (current.revision !== data.expectedRevision)
        throw new PageError(
          "This page changed. Reload the latest revision before saving your draft.",
          409,
        );
      const parentId =
        data.parentId === undefined ? current.parentId : data.parentId;
      await assertNoCycle(database, spaceId, parentId, id);
      const [row] = await database
        .update(pages)
        .set({
          title: data.title ?? current.title,
          content: data.content ?? current.content,
          parentId,
          revision: sql`${pages.revision} + 1`,
          updatedAt: new Date(),
        })
        // The revision predicate is the concurrency check; the earlier read only
        // decides which sentence the loser gets (404 vs 409).
        .where(
          and(
            eq(pages.id, id),
            eq(pages.spaceId, spaceId),
            eq(pages.revision, data.expectedRevision),
          ),
        )
        .returning();
      if (!row)
        throw new PageError(
          "This page changed. Reload the latest revision before saving your draft.",
          409,
        );
      return pageRecord(row);
    },

    async delete(ownerUserId, spaceId, id) {
      await requireSpace(database, ownerUserId, spaceId);
      return database.transaction(async (tx) => {
        const [page] = await tx
          .select({ parentId: pages.parentId })
          .from(pages)
          .where(and(eq(pages.id, id), eq(pages.spaceId, spaceId)))
          .limit(1);
        if (!page) return false;
        // Children adopt the deleted page's parent and bump revision so a stale
        // editor learns its tree moved. Receipts stay: a retried approval must not
        // recreate this page.
        await tx
          .update(pages)
          .set({
            parentId: page.parentId,
            revision: sql`${pages.revision} + 1`,
            updatedAt: new Date(),
          })
          .where(and(eq(pages.spaceId, spaceId), eq(pages.parentId, id)));
        await tx.delete(pages).where(eq(pages.id, id));
        return true;
      });
    },

    async reviewReceipt(threadId, toolCallId) {
      const [row] = await database
        .select()
        .from(pageReviews)
        .where(
          and(
            eq(pageReviews.threadId, threadId),
            eq(pageReviews.toolCallId, toolCallId),
          ),
        )
        .limit(1);
      if (!row) return null;
      const draft = pageReviewDraftSchema.safeParse(row.draft);
      return {
        pageId: row.pageId,
        spaceId: row.spaceId,
        draft: draft.success ? draft.data : null,
      };
    },

    async createReviewed(ownerUserId, spaceId, input, threadId, toolCallId) {
      const draft = pageReviewDraftSchema.parse({ ...input, spaceId });
      await requireSpace(database, ownerUserId, spaceId);
      return database.transaction(async (tx) => {
        // `tool_call_id` is the key; a live receipt for this thread wins, and a
        // receipt whose thread was deleted (thread_id null) still folds the same call.
        const [previous] = await tx
          .select()
          .from(pageReviews)
          .where(
            and(
              eq(pageReviews.toolCallId, toolCallId),
              or(
                eq(pageReviews.threadId, threadId),
                isNull(pageReviews.threadId),
              ),
            ),
          )
          .orderBy(sql`${pageReviews.threadId} is null`)
          .limit(1);
        if (previous) {
          if (previous.spaceId !== spaceId)
            throw new PageError(
              "This review was already saved to another Space.",
              409,
            );
          const stored = pageReviewDraftSchema.safeParse(previous.draft);
          if (
            stored.success &&
            (stored.data.title !== draft.title ||
              stored.data.content !== draft.content)
          )
            throw new PageError(
              "This review was already saved with a different draft. Start a new review for the changed draft.",
              409,
            );
          const existing = await pageInSpace(tx, spaceId, previous.pageId);
          if (!existing)
            throw new PageError(
              "This reviewed page was deleted. Start a new review to save it again.",
              409,
            );
          return {
            ...existing,
            reviewDraft: stored.success ? stored.data : null,
          };
        }
        const parsed = pageInput.parse({
          title: draft.title,
          content: draft.content,
          parentId: null,
        });
        const created = await insertPage(
          tx,
          ownerUserId,
          spaceId,
          parsed,
          threadId,
        );
        await tx.insert(pageReviews).values({
          threadId,
          toolCallId,
          pageId: created.id,
          spaceId,
          draft,
        });
        return { ...created, reviewDraft: draft };
      });
    },

    async pageById(spaceId, id) {
      return pageInSpace(database, spaceId, id);
    },

    async threadOwner(threadId) {
      const [row] = await database
        .select({ ownerUserId: threads.ownerUserId })
        .from(threads)
        .where(eq(threads.threadId, threadId))
        .limit(1);
      return row?.ownerUserId ?? null;
    },

    async pageForThread(ownerUserId, threadId) {
      // A review receipt names the page the thread saved; `source_thread_id` covers
      // a page minted by a plain thread turn. Owner scope is in both statements.
      const [receipt] = await database
        .select({ pageId: pageReviews.pageId, spaceId: pageReviews.spaceId })
        .from(pageReviews)
        .innerJoin(threads, eq(threads.threadId, pageReviews.threadId))
        .where(
          and(
            eq(pageReviews.threadId, threadId),
            eq(threads.ownerUserId, ownerUserId),
          ),
        )
        .orderBy(desc(pageReviews.createdAt), desc(pageReviews.toolCallId))
        .limit(1);
      if (receipt) {
        const page = await pageInSpace(
          database,
          receipt.spaceId,
          receipt.pageId,
        );
        if (page) return page;
      }
      const [row] = await database
        .select()
        .from(pages)
        .where(
          and(
            eq(pages.sourceThreadId, threadId),
            eq(pages.ownerUserId, ownerUserId),
          ),
        )
        .orderBy(desc(pages.updatedAt), desc(pages.id))
        .limit(1);
      return row ? pageRecord(row) : null;
    },

    async listOwnedPages(ownerUserId) {
      const rows = await database
        .select()
        .from(pages)
        .where(eq(pages.ownerUserId, ownerUserId))
        .orderBy(desc(pages.updatedAt), desc(pages.id));
      return rows.map(pageRecord);
    },

    async getOwnedPage(ownerUserId, id) {
      const [row] = await database
        .select()
        .from(pages)
        .where(and(eq(pages.id, id), eq(pages.ownerUserId, ownerUserId)))
        .limit(1);
      return row ? pageRecord(row) : null;
    },
  };
}

export { PAGE_LIMITS };
