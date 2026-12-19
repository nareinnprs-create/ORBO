/**
 * Review-before-save contract (18 §1c, §4): GET returns the saved page with its
 * draft, `{ deleted: true }` after the page is removed, `null` when nothing was
 * saved; POST is idempotent by `(threadId, toolCallId)`; a different draft or a
 * Space the agent lost access to is refused (409 / 403).
 */
import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { PageError } from "../src/pages/errors";
import {
  createReviewRoutes,
  type ReviewStore,
  reviewSpacePageTool,
} from "../src/pages/review-routes";
import { pageRoutesError } from "../src/pages/routes";
import type { PageRecord, ReviewReceipt } from "../src/pages/store";

const actor = {
  id: "user-1",
  email: "member@orbo.test",
  role: "user",
} as const;

const requireUser = async (
  context: { set: (key: "actor", value: typeof actor) => void },
  next: () => Promise<void>,
) => {
  context.set("actor", actor);
  await next();
};

type State = {
  receipts: Map<string, ReviewReceipt>;
  pages: Map<string, PageRecord>;
  access: Set<string>;
  spaces: Set<string>;
};

function reviewStore(state: State): ReviewStore {
  const key = (threadId: string, toolCallId: string) =>
    `${threadId}\u0000${toolCallId}`;
  const base = {
    async createSpace() {
      throw new PageError("not used", 500);
    },
    async listSpaces() {
      return [];
    },
    async getSpace(_owner: string, spaceId: string) {
      if (!state.spaces.has(spaceId))
        throw new PageError("Space not found.", 404);
      return {
        id: spaceId,
        name: "Space",
        description: "",
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    },
    async updateSpace() {
      throw new PageError("not used", 500);
    },
    async deleteSpace() {
      return false;
    },
    async list() {
      return [];
    },
    async get(_owner: string, _spaceId: string, id: string) {
      const page = state.pages.get(id);
      if (!page) throw new PageError("Page not found in this Space.", 404);
      return page;
    },
    async create() {
      throw new PageError("not used", 500);
    },
    async update() {
      throw new PageError("not used", 500);
    },
    async delete() {
      return false;
    },
    async reviewReceipt(threadId: string, toolCallId: string) {
      return state.receipts.get(key(threadId, toolCallId)) ?? null;
    },
    async createReviewed(
      _owner: string,
      spaceId: string,
      draft: { title: string; content: string },
      threadId: string,
      toolCallId: string,
    ) {
      const existing = state.receipts.get(key(threadId, toolCallId));
      if (existing) {
        if (existing.spaceId !== spaceId)
          throw new PageError(
            "This review was already saved to another Space.",
            409,
          );
        if (
          existing.draft &&
          (existing.draft.title !== draft.title ||
            existing.draft.content !== draft.content)
        )
          throw new PageError(
            "This review was already saved with a different draft. Start a new review for the changed draft.",
            409,
          );
        const page = state.pages.get(existing.pageId);
        if (!page) throw new PageError("This reviewed page was deleted.", 409);
        return { ...page, reviewDraft: existing.draft };
      }
      const page: PageRecord = {
        id: `page-${state.pages.size + 1}`,
        spaceId,
        parentId: null,
        title: draft.title,
        content: draft.content,
        format: "markdown",
        revision: 1,
        sourceThreadId: threadId,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      state.pages.set(page.id, page);
      const receipt: ReviewReceipt = {
        pageId: page.id,
        spaceId,
        draft: { ...draft, spaceId },
      };
      state.receipts.set(key(threadId, toolCallId), receipt);
      return { ...page, reviewDraft: receipt.draft };
    },
    async pageById(spaceId: string, id: string) {
      const page = state.pages.get(id);
      return page && page.spaceId === spaceId ? page : null;
    },
    async threadOwner(threadId: string) {
      return threadId === "thread-1" ? actor.id : null;
    },
    async pageForThread(_owner: string, threadId: string) {
      return (
        [...state.pages.values()].find(
          (page) => page.sourceThreadId === threadId,
        ) ?? null
      );
    },
  };
  return {
    ...base,
    async canAccessSpaceForThread(threadId: string, spaceId: string) {
      return state.access.has(`${threadId}:${spaceId}`);
    },
  };
}

function routesFor(store: ReviewStore) {
  const app = new Hono<{ Variables: AppVariables }>({
    onError: (error, context) => pageRoutesError(error, context as never),
  });
  app.route(
    "/api/pages",
    createReviewRoutes({ pages: store }, requireUser as never),
  );
  return app;
}

function initial(): State {
  return {
    receipts: new Map(),
    pages: new Map(),
    access: new Set(["thread-1:space-1"]),
    spaces: new Set(["space-1", "space-2"]),
  };
}

const draft = {
  title: "Trip plan",
  content: "Bring lunch",
  spaceId: "space-1",
};

test("nothing saved is null; approve saves once; retry is idempotent", async () => {
  const state = initial();
  const app = routesFor(reviewStore(state));
  const before = await app.request("/api/pages/thread-1/reviewed-page/call-1");
  expect(before.status).toBe(200);
  expect(await before.json()).toBeNull();

  const saved = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({ ...draft, toolCallId: "call-1" }),
    headers: { "content-type": "application/json" },
  });
  expect(saved.status).toBe(201);
  const page = (await saved.json()) as PageRecord & {
    reviewDraft: { title: string };
  };
  expect(page.title).toBe("Trip plan");
  expect(page.reviewDraft.title).toBe("Trip plan");

  const retry = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({ ...draft, toolCallId: "call-1" }),
    headers: { "content-type": "application/json" },
  });
  expect(retry.status).toBe(201);
  const same = (await retry.json()) as PageRecord;
  expect(same.id).toBe(page.id);
  expect(state.pages.size).toBe(1);
});

test("a different draft or space for the same tool call is 409", async () => {
  const state = initial();
  const app = routesFor(reviewStore(state));
  await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({ ...draft, toolCallId: "call-1" }),
    headers: { "content-type": "application/json" },
  });
  const changed = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({
      ...draft,
      content: "Bring dinner",
      toolCallId: "call-1",
    }),
    headers: { "content-type": "application/json" },
  });
  expect(changed.status).toBe(409);
  state.access.add("thread-1:space-2");
  const moved = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({
      ...draft,
      spaceId: "space-2",
      toolCallId: "call-1",
    }),
    headers: { "content-type": "application/json" },
  });
  expect(moved.status).toBe(409);
});

test("revoked space access is 403 on both endpoints", async () => {
  const state = initial();
  const app = routesFor(reviewStore(state));
  const saved = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({ ...draft, toolCallId: "call-1" }),
    headers: { "content-type": "application/json" },
  });
  const page = (await saved.json()) as PageRecord;
  state.access.delete("thread-1:space-1");

  const receipt = await app.request("/api/pages/thread-1/reviewed-page/call-1");
  expect(receipt.status).toBe(403);
  const again = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({ ...draft, toolCallId: "call-2" }),
    headers: { "content-type": "application/json" },
  });
  expect(again.status).toBe(403);
  expect(state.pages.get(page.id)?.title).toBe("Trip plan");
});

test("a deleted page still has a receipt reporting deleted:true", async () => {
  const state = initial();
  const app = routesFor(reviewStore(state));
  const saved = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({ ...draft, toolCallId: "call-1" }),
    headers: { "content-type": "application/json" },
  });
  const page = (await saved.json()) as PageRecord;
  state.pages.delete(page.id);
  const receipt = await app.request("/api/pages/thread-1/reviewed-page/call-1");
  expect(receipt.status).toBe(200);
  const body = (await receipt.json()) as {
    deleted: true;
    pageId: string;
    reviewDraft: { title: string };
  };
  expect(body.deleted).toBe(true);
  expect(body.pageId).toBe(page.id);
  expect(body.reviewDraft.title).toBe("Trip plan");
});

test("another person's thread or a bad draft is refused", async () => {
  const state = initial();
  const app = routesFor(reviewStore(state));
  const otherThread = await app.request(
    "/api/pages/thread-2/reviewed-page/call-1",
  );
  expect(otherThread.status).toBe(404);
  const otherPage = await app.request("/api/pages/thread-2/page");
  expect(otherPage.status).toBe(404);
  const badDraft = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({
      title: "",
      content: "x",
      spaceId: "space-1",
      toolCallId: "c",
    }),
    headers: { "content-type": "application/json" },
  });
  expect(badDraft.status).toBe(400);
});

test("GET /:threadId/page returns the page the thread minted, or null", async () => {
  const state = initial();
  const app = routesFor(reviewStore(state));
  const none = await app.request("/api/pages/thread-1/page");
  expect(none.status).toBe(200);
  expect(await none.json()).toEqual({ page: null });

  const saved = await app.request("/api/pages/thread-1/reviewed-page", {
    method: "POST",
    body: JSON.stringify({ ...draft, toolCallId: "call-1" }),
    headers: { "content-type": "application/json" },
  });
  const page = (await saved.json()) as PageRecord;
  const found = await app.request("/api/pages/thread-1/page");
  expect(found.status).toBe(200);
  const body = (await found.json()) as { page: PageRecord | null };
  expect(body.page?.id).toBe(page.id);
});

test("review_space_page tool validates the draft and reports it pending", async () => {
  const tool = reviewSpacePageTool({});
  expect(tool.name).toBe("review_space_page");
  const ok = await tool.execute({ ...draft, extra: true });
  expect(ok.startsWith("Refused.")).toBe(true);
  const accepted = await tool.execute({ ...draft });
  expect(JSON.parse(accepted)).toEqual(draft);
  const refused = await tool.execute({ title: "", content: "x", spaceId: "s" });
  expect(refused.startsWith("Refused.")).toBe(true);
});
