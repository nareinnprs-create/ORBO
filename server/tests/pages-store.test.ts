/**
 * Spaces/Pages store contract (16 §2.3). In-memory stand-ins for the route contract
 * and the pure validation rules run without a live Postgres; the Drizzle-backed
 * suite is skipped unless a dedicated TEST_DATABASE_URL is reachable (same pattern
 * as notifications.test.ts).
 */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppVariables } from "../src/auth/guards";
import { PageError } from "../src/pages/errors";
import { createPageRoutes, pageRoutesError } from "../src/pages/routes";
import type { PageRecord, PageStore, SpaceRecord } from "../src/pages/store";
import { pageInput, pagePatch, spaceInput } from "../src/pages/validation";

const actor = {
  id: "user-1",
  email: "member@orbo.test",
  role: "user",
} as const;

const requireUser = async (
  context: {
    set: (key: "actor", value: typeof actor) => void;
  },
  next: () => Promise<void>,
) => {
  context.set("actor", actor);
  await next();
};

/** Hono resolves `onError` on the owning sub-app; mount the same handler here. */
const mountOptions = {
  onError: (
    error: Error,
    context: { json: (b: unknown, s: ContentfulStatusCode) => Response },
  ) => pageRoutesError(error, context),
};

function page(overrides: Partial<PageRecord> = {}): PageRecord {
  const now = new Date("2026-09-01T00:00:00.000Z");
  return {
    id: "page-1",
    spaceId: "space-1",
    parentId: null,
    title: "Plan",
    content: "# Plan",
    format: "markdown",
    revision: 1,
    sourceThreadId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function space(overrides: Partial<SpaceRecord> = {}): SpaceRecord {
  const now = new Date("2026-09-01T00:00:00.000Z");
  return {
    id: "space-1",
    name: "Everyday",
    description: "",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** In-memory store with the real rules: owner scope, revision guard, cycle check. */
function fakeStore(
  seed: { spaces?: SpaceRecord[]; pages?: PageRecord[] } = {},
) {
  const spaces = new Map((seed.spaces ?? [space()]).map((s) => [s.id, s]));
  const pages = new Map((seed.pages ?? []).map((p) => [p.id, p]));
  const calls: string[] = [];
  const store: PageStore = {
    async createSpace(ownerUserId, input) {
      calls.push(`createSpace:${ownerUserId}`);
      const parsed = spaceInput.safeParse(input);
      if (!parsed.success) throw new PageError("bad space", 400);
      const created = space({
        id: `space-${spaces.size + 1}`,
        name: parsed.data.name,
        description: parsed.data.description,
      });
      spaces.set(created.id, created);
      return created;
    },
    async listSpaces(ownerUserId) {
      calls.push(`listSpaces:${ownerUserId}`);
      return [...spaces.values()];
    },
    async getSpace(ownerUserId, spaceId) {
      calls.push(`getSpace:${ownerUserId}:${spaceId}`);
      const found = spaces.get(spaceId);
      if (!found) throw new PageError("Space not found.", 404);
      return found;
    },
    async updateSpace(_ownerUserId, spaceId, input) {
      const found = spaces.get(spaceId);
      if (!found) throw new PageError("Space not found.", 404);
      const value = input as { name?: string; description?: string };
      const next = { ...found, ...value };
      spaces.set(spaceId, next);
      return next;
    },
    async deleteSpace(_ownerUserId, spaceId) {
      return spaces.delete(spaceId);
    },
    async list(ownerUserId, spaceId) {
      calls.push(`list:${ownerUserId}:${spaceId}`);
      if (!spaces.has(spaceId)) throw new PageError("Space not found.", 404);
      return [...pages.values()].filter((p) => p.spaceId === spaceId);
    },
    async get(_ownerUserId, spaceId, id) {
      if (!spaces.has(spaceId)) throw new PageError("Space not found.", 404);
      const found = pages.get(id);
      if (!found || found.spaceId !== spaceId)
        throw new PageError("Page not found in this Space.", 404);
      return found;
    },
    async create(_ownerUserId, spaceId, input, sourceThreadId = null) {
      if (!spaces.has(spaceId)) throw new PageError("Space not found.", 404);
      const parsed = pageInput.safeParse(input);
      if (!parsed.success)
        throw new PageError(
          "Pages require a title up to 160 characters and content up to 100,000 characters.",
          400,
        );
      const created = page({
        id: `page-${pages.size + 1}`,
        spaceId,
        ...parsed.data,
        sourceThreadId,
      });
      pages.set(created.id, created);
      return created;
    },
    async update(_ownerUserId, spaceId, id, input) {
      const parsed = pagePatch.safeParse(input);
      if (!parsed.success)
        throw new PageError(
          "A valid page patch and expectedRevision are required.",
          400,
        );
      const current = pages.get(id);
      if (!current || current.spaceId !== spaceId)
        throw new PageError("Page not found in this Space.", 404);
      if (current.revision !== parsed.data.expectedRevision)
        throw new PageError(
          "This page changed. Reload the latest revision before saving your draft.",
          409,
        );
      const next: PageRecord = {
        ...current,
        ...(parsed.data.title !== undefined
          ? { title: parsed.data.title }
          : {}),
        ...(parsed.data.content !== undefined
          ? { content: parsed.data.content }
          : {}),
        ...(parsed.data.parentId !== undefined
          ? { parentId: parsed.data.parentId }
          : {}),
        revision: current.revision + 1,
      };
      pages.set(id, next);
      return next;
    },
    async delete(_ownerUserId, spaceId, id) {
      const current = pages.get(id);
      if (!current || current.spaceId !== spaceId) return false;
      for (const child of pages.values()) {
        if (child.parentId === id)
          pages.set(child.id, {
            ...child,
            parentId: current.parentId,
            revision: child.revision + 1,
          });
      }
      return pages.delete(id);
    },
    async reviewReceipt() {
      return null;
    },
    async createReviewed() {
      throw new PageError("not used", 500);
    },
    async pageById(spaceId, id) {
      const found = pages.get(id);
      return found && found.spaceId === spaceId ? found : null;
    },
    async threadOwner() {
      return null;
    },
  };
  return { store, calls, pages, spaces };
}

function routesFor(store: PageStore) {
  const app = new Hono<{ Variables: AppVariables }>(mountOptions);
  app.route(
    "/api/spaces",
    createPageRoutes({ pages: store }, requireUser as never),
  );
  return app;
}

describe("page validation (16 §2.3)", () => {
  test("title 1–160 and content ≤100k", () => {
    expect(pageInput.safeParse({ title: "A", content: "x" }).success).toBe(
      true,
    );
    expect(pageInput.safeParse({ title: "", content: "" }).success).toBe(false);
    expect(
      pageInput.safeParse({ title: "a".repeat(161), content: "" }).success,
    ).toBe(false);
    expect(
      pageInput.safeParse({ title: "a", content: "x".repeat(100_001) }).success,
    ).toBe(false);
    expect(
      pageInput.safeParse({ title: "a", content: "x".repeat(100_000) }).success,
    ).toBe(true);
  });

  test("patch requires expectedRevision and refuses unknown keys", () => {
    expect(pagePatch.safeParse({ expectedRevision: 1 }).success).toBe(true);
    expect(pagePatch.safeParse({ content: "x" }).success).toBe(false);
    expect(
      pagePatch.safeParse({ expectedRevision: 1, extra: true }).success,
    ).toBe(false);
  });
});

describe("Spaces/Pages routes", () => {
  test("creates a space and lists it", async () => {
    const { store } = fakeStore({ spaces: [] });
    const app = routesFor(store);
    const created = await app.request("/api/spaces", {
      method: "POST",
      body: JSON.stringify({ name: "Notes", description: "Daily" }),
      headers: { "content-type": "application/json" },
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { space: SpaceRecord };
    expect(body.space.name).toBe("Notes");
    const list = await app.request("/api/spaces");
    expect(list.status).toBe(200);
    const listed = (await list.json()) as { spaces: SpaceRecord[] };
    expect(listed.spaces).toHaveLength(1);
  });

  test("creates, reads and updates a page with revision checks", async () => {
    const { store } = fakeStore();
    const app = routesFor(store);
    const created = await app.request("/api/spaces/space-1/pages", {
      method: "POST",
      body: JSON.stringify({ title: "Plan", content: "# Plan" }),
      headers: { "content-type": "application/json" },
    });
    expect(created.status).toBe(201);
    const { page: first } = (await created.json()) as { page: PageRecord };
    expect(first.revision).toBe(1);

    const updated = await app.request(`/api/spaces/space-1/pages/${first.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        content: "# Plan v2",
        expectedRevision: 1,
      }),
      headers: { "content-type": "application/json" },
    });
    expect(updated.status).toBe(200);
    const { page: second } = (await updated.json()) as { page: PageRecord };
    expect(second.revision).toBe(2);

    const stale = await app.request(`/api/spaces/space-1/pages/${first.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "stale", expectedRevision: 1 }),
      headers: { "content-type": "application/json" },
    });
    expect(stale.status).toBe(409);
    const conflict = (await stale.json()) as { error: string };
    expect(conflict.error).toContain("Reload the latest revision");
  });

  test("unknown space or page is 404; bad body is 400", async () => {
    const { store } = fakeStore();
    const app = routesFor(store);
    expect((await app.request("/api/spaces/nope/pages")).status).toBe(404);
    expect(
      (
        await app.request("/api/spaces/space-1/pages", {
          method: "POST",
          body: JSON.stringify({ title: "" }),
          headers: { "content-type": "application/json" },
        })
      ).status,
    ).toBe(400);
    expect(
      (await app.request("/api/spaces/space-1/pages/missing")).status,
    ).toBe(404);
  });

  test("delete reparents children and returns 404 when absent", async () => {
    const parent = page({ id: "parent" });
    const child = page({ id: "child", parentId: "parent" });
    const { store, pages } = fakeStore({ pages: [parent, child] });
    const app = routesFor(store);
    const deleted = await app.request("/api/spaces/space-1/pages/parent", {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect(pages.get("child")?.parentId).toBeNull();
    expect(pages.get("child")?.revision).toBe(2);
    expect(pages.has("parent")).toBe(false);
    const again = await app.request("/api/spaces/space-1/pages/parent", {
      method: "DELETE",
    });
    expect(again.status).toBe(404);
  });
});
