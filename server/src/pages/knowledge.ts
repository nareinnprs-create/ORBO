/**
 * Knowledge base / retrieval over a person's Spaces, files and attachments (G21).
 *
 * One searchable store over three sources the person already owns: Space pages, Space
 * PDFs (the original and each filled copy) and the channel attachments they uploaded.
 * The source rows stay the truth; `knowledge_chunks` holds a searchable copy of their
 * text, scoped by owner at every statement so a retrieval never crosses accounts.
 *
 * Retrieval is lexical (token overlap + phrase bonus) rather than an embedding call: this
 * deployment has no embedding provider wired, and a lexical index over the person's own
 * small corpus is deterministic, testable, and needs no network. Every hit names the
 * source it came from (type, id, title, space, page for a PDF, attachment URL) so a
 * citation in a reply can link back to the real row.
 */

import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  attachments,
  knowledgeChunks,
  pages,
  spaceArtifacts,
  spaces,
} from "../db/schema";
import { PageError } from "./errors";

export type KnowledgeSourceType = "page" | "pdf" | "attachment";

export type KnowledgeHit = {
  chunkId: string;
  sourceType: KnowledgeSourceType;
  sourceId: string;
  title: string;
  spaceId: string | null;
  spaceName: string | null;
  /** Where to open the source: a page path, a file path, or an attachment URL. */
  url: string;
  excerpt: string;
  score: number;
};

export type KnowledgeStats = {
  chunks: number;
  byType: Record<KnowledgeSourceType, number>;
  indexedAt: string | null;
};

export type KnowledgeStore = {
  /** Re-chunk and re-index one source's text. Called after a write that changes it. */
  index: (input: {
    ownerUserId: string;
    sourceType: KnowledgeSourceType;
    sourceId: string;
    spaceId: string | null;
    title: string;
    text: string;
  }) => Promise<void>;
  /** Remove a source's chunks (on delete). */
  remove: (sourceType: KnowledgeSourceType, sourceId: string) => Promise<void>;
  /** Re-index everything the person owns; returns how many sources were touched. */
  reindexOwner: (ownerUserId: string) => Promise<number>;
  search: (
    ownerUserId: string,
    query: string,
    options?: { spaceId?: string; limit?: number },
  ) => Promise<KnowledgeHit[]>;
  stats: (ownerUserId: string) => Promise<KnowledgeStats>;
};

const CHUNK_CHARS = 1_200;
const CHUNK_OVERLAP = 150;
const MAX_CHUNKS_PER_SOURCE = 400;
const SEARCH_LIMIT = 10;
const MAX_QUERY_CHARS = 400;

/** Split text into overlapping windows, preferring a paragraph or sentence break. */
export function chunkText(text: string): string[] {
  const cleaned = text.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return [];
  if (cleaned.length <= CHUNK_CHARS) return [cleaned];
  const chunks: string[] = [];
  let start = 0;
  while (start < cleaned.length && chunks.length < MAX_CHUNKS_PER_SOURCE) {
    let end = Math.min(start + CHUNK_CHARS, cleaned.length);
    if (end < cleaned.length) {
      const window = cleaned.slice(start, end);
      const breakAt = Math.max(
        window.lastIndexOf("\n\n"),
        window.lastIndexOf(". "),
        window.lastIndexOf("\n"),
      );
      if (breakAt > CHUNK_CHARS * 0.5) end = start + breakAt + 1;
    }
    chunks.push(cleaned.slice(start, end).trim());
    if (end >= cleaned.length) break;
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

/** Lower-cased words, minus stop words, for the lexical score. */
export function tokenize(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((word) => word.length > 1 && !STOP.has(word));
  return words;
}

const STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "have",
  "has",
  "was",
  "were",
  "are",
  "is",
  "be",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "or",
  "an",
  "as",
  "it",
  "do",
  "does",
  "did",
  "my",
  "me",
  "we",
  "our",
  "i",
  "you",
  "your",
  "what",
  "when",
  "where",
  "which",
  "who",
  "how",
  "why",
  "can",
  "could",
  "should",
  "would",
  "about",
  "into",
  "over",
  "under",
  "not",
  "but",
  "they",
  "them",
  "their",
  "there",
  "here",
  "then",
  "than",
  "also",
  "any",
  "all",
  "its",
  "it's",
]);

/**
 * How well one chunk answers a query. Token coverage dominates (a chunk that has every
 * query word beats one that repeats a single word), a contiguous phrase is a strong
 * bonus, and repeated terms add a small tie-break.
 */
export function scoreChunk(
  query: string,
  chunk: string,
): { score: number; excerpt: string } {
  const queryTokens = [...new Set(tokenize(query))];
  if (queryTokens.length === 0) return { score: 0, excerpt: "" };
  const lower = chunk.toLowerCase();
  const chunkTokens = tokenize(chunk);
  const counts = new Map<string, number>();
  for (const token of chunkTokens)
    counts.set(token, (counts.get(token) ?? 0) + 1);
  let matched = 0;
  let repeats = 0;
  for (const token of queryTokens) {
    const count = counts.get(token) ?? 0;
    if (count > 0) {
      matched += 1;
      repeats += Math.min(count, 3) - 1;
    }
  }
  const coverage = matched / queryTokens.length;
  const phrase =
    query.trim().length > 2 && lower.includes(query.trim().toLowerCase());
  const score = coverage * 100 + (phrase ? 25 : 0) + Math.min(repeats, 6);
  if (score === 0) return { score: 0, excerpt: "" };
  return { score, excerpt: excerptAround(chunk, queryTokens[0] ?? "") };
}

function excerptAround(chunk: string, needle: string): string {
  const index = needle ? chunk.toLowerCase().indexOf(needle) : -1;
  if (index < 0) return chunk.slice(0, 240);
  const start = Math.max(0, index - 80);
  const end = Math.min(chunk.length, start + 260);
  return `${start > 0 ? "…" : ""}${chunk.slice(start, end)}${end < chunk.length ? "…" : ""}`;
}

function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function pagePath(spaceId: string, pageId: string): string {
  return `/spaces/${encodeURIComponent(spaceId)}/pages/${encodeURIComponent(pageId)}`;
}

function artifactPath(spaceId: string, artifactId: string): string {
  return `/spaces/${encodeURIComponent(spaceId)}/files/${encodeURIComponent(artifactId)}`;
}

export function createKnowledgeStore(database: Database): KnowledgeStore {
  async function index(input: {
    ownerUserId: string;
    sourceType: KnowledgeSourceType;
    sourceId: string;
    spaceId: string | null;
    title: string;
    text: string;
  }): Promise<void> {
    const digest = digestOf(input.text);
    const existing = await database
      .select({
        digest: knowledgeChunks.digest,
        title: knowledgeChunks.title,
        spaceId: knowledgeChunks.spaceId,
      })
      .from(knowledgeChunks)
      .where(
        and(
          eq(knowledgeChunks.sourceType, input.sourceType),
          eq(knowledgeChunks.sourceId, input.sourceId),
        ),
      )
      .limit(1);
    if (
      existing[0] &&
      existing[0].digest === digest &&
      existing[0].title === input.title &&
      existing[0].spaceId === input.spaceId
    ) {
      return;
    }
    const chunks = chunkText(input.text);
    await database.transaction(async (tx) => {
      await tx
        .delete(knowledgeChunks)
        .where(
          and(
            eq(knowledgeChunks.sourceType, input.sourceType),
            eq(knowledgeChunks.sourceId, input.sourceId),
          ),
        );
      if (chunks.length === 0) return;
      await tx.insert(knowledgeChunks).values(
        chunks.map((text) => ({
          ownerUserId: input.ownerUserId,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          spaceId: input.spaceId,
          title: input.title,
          text,
          digest,
        })),
      );
    });
  }

  return {
    index,

    async remove(sourceType, sourceId) {
      await database
        .delete(knowledgeChunks)
        .where(
          and(
            eq(knowledgeChunks.sourceType, sourceType),
            eq(knowledgeChunks.sourceId, sourceId),
          ),
        );
    },

    async reindexOwner(ownerUserId) {
      let touched = 0;
      // Pages: the body is Markdown; the title leads so a title match ranks with the body.
      const ownedSpaces = await database
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerUserId, ownerUserId));
      const spaceIds = ownedSpaces.map((space) => space.id);
      if (spaceIds.length > 0) {
        const ownedPages = await database
          .select()
          .from(pages)
          .where(inArray(pages.spaceId, spaceIds));
        for (const page of ownedPages) {
          await index({
            ownerUserId,
            sourceType: "page",
            sourceId: page.id,
            spaceId: page.spaceId,
            title: page.title,
            text: `${page.title}\n\n${page.content}`,
          });
          touched += 1;
        }
        const artifacts = await database
          .select()
          .from(spaceArtifacts)
          .where(inArray(spaceArtifacts.spaceId, spaceIds));
        for (const artifact of artifacts) {
          const stored = artifact.fields as { values?: unknown } | null;
          const values = Array.isArray(stored?.values)
            ? (stored.values as { name?: string; value?: string }[])
                .map((field) => `${field.name ?? ""}: ${field.value ?? ""}`)
                .join("\n")
            : "";
          await index({
            ownerUserId,
            sourceType: "pdf",
            sourceId: artifact.id,
            spaceId: artifact.spaceId,
            title: artifact.name,
            text: `${artifact.name}\n\n${artifact.source}\n${values}`,
          });
          touched += 1;
        }
      }
      // Channel attachments this person uploaded; text-like ones are searchable.
      const ownedAttachments = await database
        .select({
          id: attachments.id,
          name: attachments.name,
          mimeType: attachments.mimeType,
          bytes: attachments.bytes,
        })
        .from(attachments)
        .where(eq(attachments.uploadedBy, ownerUserId));
      for (const attachment of ownedAttachments) {
        if (!isTextMime(attachment.mimeType)) continue;
        const text = Buffer.from(attachment.bytes).toString("utf8");
        await index({
          ownerUserId,
          sourceType: "attachment",
          sourceId: attachment.id,
          spaceId: null,
          title: attachment.name,
          text: `${attachment.name}\n\n${text}`,
        });
        touched += 1;
      }
      return touched;
    },

    async search(ownerUserId, query, options = {}) {
      const trimmed = query.trim().slice(0, MAX_QUERY_CHARS);
      if (!trimmed) return [];
      const limit = Math.min(Math.max(options.limit ?? SEARCH_LIMIT, 1), 50);
      const rows = await database
        .select()
        .from(knowledgeChunks)
        .where(
          and(
            eq(knowledgeChunks.ownerUserId, ownerUserId),
            ...(options.spaceId
              ? [eq(knowledgeChunks.spaceId, options.spaceId)]
              : []),
          ),
        )
        .orderBy(desc(knowledgeChunks.updatedAt))
        .limit(2_000);
      const spaceNames = new Map<string, string>();
      const hitRows: {
        row: (typeof rows)[number];
        score: number;
        excerpt: string;
      }[] = [];
      for (const row of rows) {
        const scored = scoreChunk(trimmed, row.text);
        if (scored.score <= 0) continue;
        hitRows.push({ row, score: scored.score, excerpt: scored.excerpt });
      }
      hitRows.sort((left, right) => right.score - left.score);
      const top = hitRows.slice(0, limit);
      const hits: KnowledgeHit[] = [];
      for (const { row, score, excerpt } of top) {
        let spaceName: string | null = null;
        if (row.spaceId) {
          let name = spaceNames.get(row.spaceId);
          if (name === undefined) {
            const [space] = await database
              .select({ name: spaces.name })
              .from(spaces)
              .where(
                and(
                  eq(spaces.id, row.spaceId),
                  eq(spaces.ownerUserId, ownerUserId),
                ),
              )
              .limit(1);
            name = space?.name ?? "";
            spaceNames.set(row.spaceId, name);
          }
          spaceName = name || null;
        }
        const sourceType = row.sourceType as KnowledgeSourceType;
        hits.push({
          chunkId: row.id,
          sourceType,
          sourceId: row.sourceId,
          title: row.title,
          spaceId: row.spaceId,
          spaceName,
          url:
            sourceType === "page" && row.spaceId
              ? pagePath(row.spaceId, row.sourceId)
              : sourceType === "pdf" && row.spaceId
                ? artifactPath(row.spaceId, row.sourceId)
                : `/api/attachments/${row.sourceId}`,
          excerpt,
          score,
        });
      }
      return hits;
    },

    async stats(ownerUserId) {
      const rows = await database
        .select({
          sourceType: knowledgeChunks.sourceType,
          count: sql<number>`count(*)::int`,
          updatedAt: sql<string>`max(${knowledgeChunks.updatedAt})::text`,
        })
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.ownerUserId, ownerUserId))
        .groupBy(knowledgeChunks.sourceType);
      const byType: Record<KnowledgeSourceType, number> = {
        page: 0,
        pdf: 0,
        attachment: 0,
      };
      let chunks = 0;
      let indexedAt: string | null = null;
      for (const row of rows) {
        const count = Number(row.count) || 0;
        chunks += count;
        if (row.sourceType in byType)
          byType[row.sourceType as KnowledgeSourceType] = count;
        if (row.updatedAt && (!indexedAt || row.updatedAt > indexedAt))
          indexedAt = row.updatedAt;
      }
      return { chunks, byType, indexedAt };
    },
  };
}

/** The attachment MIME types whose bytes are searchable text. */
export function isTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType === "application/csv" ||
    mimeType === "text/csv"
  );
}

export function assertKnowledgeQuery(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) throw new PageError("Enter a question to search for.", 400);
  if (trimmed.length > MAX_QUERY_CHARS)
    throw new PageError("Search questions are up to 400 characters.", 400);
  return trimmed;
}
