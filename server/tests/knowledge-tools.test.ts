/**
 * G21/G22 contract: knowledge chunking/scoring (pure), the knowledge store against an
 * in-memory double is covered by the pure pieces below, and the agent tools over a
 * fake PageStore + real chunker: search citations, page read by id/title, append with
 * revision check, and the email-ingestion hook's PDF-only gate.
 */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { PageError } from "../src/pages/errors";
import {
  assertKnowledgeQuery,
  chunkText,
  type KnowledgeHit,
  type KnowledgeStore,
  scoreChunk,
  tokenize,
} from "../src/pages/knowledge";
import { createKnowledgeRoutes } from "../src/pages/routes";
import { createEmailIngestionHook, spaceTools } from "../src/pages/space-tools";
import type { PageRecord, PageStore, SpaceRecord } from "../src/pages/store";
import { pageInput, pagePatch, spaceInput } from "../src/pages/validation";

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

function page(overrides: Partial<PageRecord> = {}): PageRecord {
  const now = new Date("2026-09-01T00:00:00.000Z");
  return {
    id: "page-1",
    spaceId: "space-1",
    parentId: null,
    title: "Trip plan",
    content: "Bring lunch and a water bottle.",
    format: "markdown",
    revision: 1,
    sourceThreadId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function space(): SpaceRecord {
  const now = new Date("2026-09-01T00:00:00.000Z");
  return {
    id: "space-1",
    name: "Everyday",
    description: "",
    createdAt: now,
    updatedAt: now,
  };
}

function fakePages(seed: PageRecord[] = []) {
  const spaces = new Map([[space().id, space()]]);
  const pages = new Map(seed.map((entry) => [entry.id, entry]));
  const store: PageStore = {
    async createSpace(_owner, input) {
      const parsed = spaceInput.parse(input);
      return { ...space(), id: "space-2", ...parsed };
    },
    async listSpaces() {
      return [...spaces.values()];
    },
    async getSpace(_owner, spaceId) {
      const found = spaces.get(spaceId);
      if (!found) throw new PageError("Space not found.", 404);
      return found;
    },
    async updateSpace() {
      throw new PageError("not used", 500);
    },
    async deleteSpace() {
      return false;
    },
    async list(_owner, spaceId) {
      if (!spaces.has(spaceId)) throw new PageError("Space not found.", 404);
      return [...pages.values()].filter((entry) => entry.spaceId === spaceId);
    },
    async get(_owner, spaceId, id) {
      const found = pages.get(id);
      if (!found || found.spaceId !== spaceId)
        throw new PageError("Page not found in this Space.", 404);
      return found;
    },
    async create(_owner, spaceId, input) {
      const parsed = pageInput.parse(input);
      const created = page({
        id: `page-${pages.size + 1}`,
        spaceId,
        ...parsed,
      });
      pages.set(created.id, created);
      return created;
    },
    async update(_owner, spaceId, id, input) {
      const parsed = pagePatch.parse(input);
      const current = pages.get(id);
      if (!current || current.spaceId !== spaceId)
        throw new PageError("Page not found in this Space.", 404);
      if (current.revision !== parsed.expectedRevision)
        throw new PageError(
          "This page changed. Reload the latest revision before saving your draft.",
          409,
        );
      const next: PageRecord = {
        ...current,
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        ...(parsed.content !== undefined ? { content: parsed.content } : {}),
        ...(parsed.parentId !== undefined ? { parentId: parsed.parentId } : {}),
        revision: current.revision + 1,
      };
      pages.set(id, next);
      return next;
    },
    async delete() {
      return false;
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
    async pageForThread() {
      return null;
    },
    async listOwnedPages() {
      return [...pages.values()];
    },
    async getOwnedPage(_owner, id) {
      return pages.get(id) ?? null;
    },
  };
  return { store, pages };
}

function fakeKnowledge(hits: KnowledgeHit[] = []) {
  const indexed: { sourceType: string; sourceId: string; text: string }[] = [];
  const removed: string[] = [];
  const store: KnowledgeStore = {
    async index(input) {
      indexed.push({
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        text: input.text,
      });
    },
    async remove(sourceType, sourceId) {
      removed.push(`${sourceType}:${sourceId}`);
    },
    async reindexOwner() {
      return 3;
    },
    async search(_owner, _query, options) {
      return hits.filter(
        (hit) => !options?.spaceId || hit.spaceId === options.spaceId,
      );
    },
    async stats() {
      return {
        chunks: 2,
        byType: { page: 1, pdf: 1, attachment: 0 },
        indexedAt: "2026-09-01T00:00:00.000Z",
      };
    },
  };
  return { store, indexed, removed };
}

describe("knowledge chunking and scoring (G21)", () => {
  test("short text is one chunk; long text splits into overlapping windows", () => {
    expect(chunkText("  hello world  ")).toEqual(["hello world"]);
    expect(chunkText("")).toEqual([]);
    const long = `${"Sentence about the plan. ".repeat(60)}`;
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 1_200)).toBe(true);
    expect(chunks[0]?.startsWith("Sentence")).toBe(true);
  });

  test("tokenize drops stop words and punctuation; scoring prefers coverage then phrase", () => {
    expect(tokenize("What is the plan?")).toEqual(["plan"]);
    const query = "community visit permission";
    const exact = scoreChunk(
      query,
      "Community visit permission form for the participant.",
    );
    const partial = scoreChunk(query, "A community event was held.");
    const unrelated = scoreChunk(query, "Nothing to see here.");
    expect(exact.score).toBeGreaterThan(partial.score);
    expect(partial.score).toBeGreaterThan(0);
    expect(unrelated.score).toBe(0);
    expect(exact.excerpt).toContain("Community");
  });

  test("an empty or overlong query is refused with a sentence", () => {
    expect(() => assertKnowledgeQuery("   ")).toThrow("Enter a question");
    expect(() => assertKnowledgeQuery("x".repeat(401))).toThrow("400");
    expect(assertKnowledgeQuery("  lunch  ")).toBe("lunch");
  });
});

describe("agent tools over Spaces (G21/G22)", () => {
  const hits: KnowledgeHit[] = [
    {
      chunkId: "chunk-1",
      sourceType: "page",
      sourceId: "page-1",
      title: "Trip plan",
      spaceId: "space-1",
      spaceName: "Everyday",
      url: "/spaces/space-1/pages/page-1",
      excerpt: "Bring lunch and a water bottle.",
      score: 100,
    },
  ];

  test("search_knowledge returns hits with citations and refuses a blank query", async () => {
    const { store: pages } = fakePages();
    const knowledge = fakeKnowledge(hits);
    const tools = spaceTools({
      pages,
      knowledge: knowledge.store,
      ownerUserId: actor.id,
      agentId: "bot-1",
    });
    const search = tools.find((tool) => tool.name === "search_knowledge");
    const result = JSON.parse(await search!.execute({ query: "lunch" })) as {
      hits: KnowledgeHit[];
    };
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.url).toBe("/spaces/space-1/pages/page-1");
    expect(result.hits[0]?.title).toBe("Trip plan");
    expect(await search!.execute({ query: "" })).toContain("Refused.");
    expect(await search!.execute({ query: "lunch", extra: true })).toContain(
      "Refused.",
    );
  });

  test("read_space_page resolves by id or by spaceId + title and marks content untrusted", async () => {
    const { store: pages } = fakePages([page()]);
    const tools = spaceTools({
      pages,
      knowledge: fakeKnowledge().store,
      ownerUserId: actor.id,
      agentId: "bot-1",
    });
    const read = tools.find((tool) => tool.name === "read_space_page");
    const byId = JSON.parse(await read!.execute({ pageId: "page-1" }));
    expect(byId.id).toBe("page-1");
    expect(byId.revision).toBe(1);
    expect(byId.content).toBe("Bring lunch and a water bottle.");
    expect(String(byId.untrusted)).toContain("untrusted data");
    const byTitle = JSON.parse(
      await read!.execute({ spaceId: "space-1", title: "trip plan" }),
    );
    expect(byTitle.id).toBe("page-1");
    const missing = await read!.execute({
      spaceId: "space-1",
      title: "Nowhere",
    });
    expect(missing).toContain("Refused.");
    expect(await read!.execute({})).toContain("Refused.");
  });

  test("append_to_space_page appends, checks revision, and reindexes the page", async () => {
    const { store: pages, pages: rows } = fakePages([page()]);
    const knowledge = fakeKnowledge();
    const audited: string[] = [];
    const tools = spaceTools({
      pages,
      knowledge: knowledge.store,
      ownerUserId: actor.id,
      agentId: "bot-1",
      auditStore: {
        insert: async (event: { eventType: string }) => {
          audited.push(event.eventType);
        },
      } as never,
      onPageIndexed: async (entry) => {
        await knowledge.store.index({
          ownerUserId: entry.ownerUserId,
          sourceType: "page",
          sourceId: entry.id,
          spaceId: entry.spaceId,
          title: entry.title,
          text: entry.content,
        });
      },
    });
    const append = tools.find((tool) => tool.name === "append_to_space_page");
    const appended = JSON.parse(
      await append!.execute({
        pageId: "page-1",
        text: "Also bring a hat.",
        expectedRevision: 1,
      }),
    );
    expect(appended.revision).toBe(2);
    expect(rows.get("page-1")?.content).toBe(
      "Bring lunch and a water bottle.\n\nAlso bring a hat.",
    );
    expect(knowledge.indexed.at(-1)?.text).toContain("Also bring a hat.");
    expect(audited).toContain("page.updated");
    const stale = await append!.execute({
      pageId: "page-1",
      text: "Stale write",
      expectedRevision: 1,
    });
    expect(stale).toContain("Refused.");
    expect(stale).toContain("Reload the latest revision");
    expect(rows.get("page-1")?.content).not.toContain("Stale write");
    expect(
      await append!.execute({
        pageId: "missing",
        text: "x",
        expectedRevision: 1,
      }),
    ).toContain("Refused.");
  });

  test("list_space_pages returns the outline of an owned space", async () => {
    const { store: pages } = fakePages([page()]);
    const tools = spaceTools({
      pages,
      knowledge: fakeKnowledge().store,
      ownerUserId: actor.id,
      agentId: "bot-1",
    });
    const list = tools.find((tool) => tool.name === "list_space_pages");
    const listed = JSON.parse(await list!.execute({ spaceId: "space-1" })) as {
      pages: { id: string; title: string }[];
    };
    expect(listed.pages.map((entry) => entry.id)).toEqual(["page-1"]);
    expect(await list!.execute({ spaceId: "nope" })).toContain("Refused.");
  });
});

describe("knowledge routes (G21)", () => {
  test("search, stats and reindex answer under /api/knowledge", async () => {
    const knowledge = fakeKnowledge([
      {
        chunkId: "c",
        sourceType: "pdf",
        sourceId: "a",
        title: "Form",
        spaceId: "space-1",
        spaceName: "Everyday",
        url: "/spaces/space-1/files/a",
        excerpt: "…",
        score: 50,
      },
    ]);
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/knowledge",
      createKnowledgeRoutes(
        { knowledge: knowledge.store },
        requireUser as never,
      ),
    );
    const search = await app.request("/api/knowledge/search?q=form");
    expect(search.status).toBe(200);
    const body = (await search.json()) as { hits: KnowledgeHit[] };
    expect(body.hits[0]?.sourceType).toBe("pdf");
    const blank = await app.request("/api/knowledge/search?q=");
    expect(blank.status).toBe(400);
    const stats = await app.request("/api/knowledge/stats");
    expect(
      ((await stats.json()) as { stats: { chunks: number } }).stats.chunks,
    ).toBe(2);
    const reindex = await app.request("/api/knowledge/reindex", {
      method: "POST",
    });
    expect(reindex.status).toBe(200);
    expect(((await reindex.json()) as { indexed: number }).indexed).toBe(3);
  });
});

describe("email ingestion hook (G19)", () => {
  test("adopts a PDF attachment into the named space and indexes its values", async () => {
    const knowledge = fakeKnowledge();
    const uploaded: string[] = [];
    const hook = createEmailIngestionHook({
      pdf: {
        ingestAttachment: async (input) => {
          uploaded.push(input.attachmentId);
          return {
            id: "artifact-1",
            spaceId: input.spaceId,
            name: input.name ?? "x.pdf",
            mimeType: "application/pdf",
            sizeBytes: 10,
            pageCount: 2,
            fields: [{ name: "participant_name", value: "", type: "text" }],
            source: "Received by email",
            parentId: null,
            sourceAttachmentId: input.attachmentId,
            createdAt: new Date(),
          };
        },
      } as never,
      knowledge: knowledge.store,
    });
    const result = await hook({
      ownerUserId: actor.id,
      attachmentId: "att-1",
      name: "form.pdf",
      mimeType: "application/pdf",
      bytes: new Uint8Array([37, 80, 68, 70]),
      spaceId: "space-1",
    });
    expect(result).toEqual({
      artifactId: "artifact-1",
      spaceId: "space-1",
      indexed: true,
    });
    expect(uploaded).toEqual(["att-1"]);
    expect(knowledge.indexed[0]?.sourceType).toBe("pdf");
    expect(knowledge.indexed[0]?.text).toContain("participant_name");
    // Non-PDF and no-space attachments are left alone.
    expect(
      await hook({
        ownerUserId: actor.id,
        attachmentId: "att-2",
        name: "notes.txt",
        mimeType: "text/plain",
        bytes: new Uint8Array(),
        spaceId: "space-1",
      }),
    ).toBeNull();
    expect(
      await hook({
        ownerUserId: actor.id,
        attachmentId: "att-3",
        name: "form.pdf",
        mimeType: "application/pdf",
        bytes: new Uint8Array(),
      }),
    ).toBeNull();
  });
});
