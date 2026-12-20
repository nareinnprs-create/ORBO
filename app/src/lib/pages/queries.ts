import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/**
 * Spaces, Pages and PDFs, as the library and editor see them.
 *
 * The shapes mirror `server/src/pages/store.ts` and `pdf-store.ts`; dates arrive as
 * ISO strings over JSON. Owner scoping and revision checks are the server's job;
 * nothing here filters or merges by hand.
 */

export type SpaceRecord = {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
};

export type PageRecord = {
  id: string;
  spaceId: string;
  parentId: string | null;
  title: string;
  content: string;
  format: string;
  revision: number;
  sourceThreadId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PdfFieldValue = {
  name: string;
  value: string;
  type: "text" | "checkbox" | "unsupported";
};

export type ArtifactRecord = {
  id: string;
  spaceId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  pageCount: number;
  fields: PdfFieldValue[];
  source: string;
  parentId: string | null;
  /** G19: the channel attachment an emailed PDF arrived in on, when it did. */
  sourceAttachmentId?: string | null;
  createdAt: string;
};

export type PdfReceipt = {
  artifactId: string;
  parentId: string | null;
  name: string;
  source: string;
  pageCount: number;
  filledFields: string[];
  createdAt: string;
};

export type KnowledgeHit = {
  chunkId: string;
  sourceType: "page" | "pdf" | "attachment";
  sourceId: string;
  title: string;
  spaceId: string | null;
  spaceName: string | null;
  url: string;
  excerpt: string;
  score: number;
};

export type KnowledgeStats = {
  chunks: number;
  byType: Record<"page" | "pdf" | "attachment", number>;
  indexedAt: string | null;
};

export const pagesKeys = {
  all: ["pages"] as const,
  spaces: () => [...pagesKeys.all, "spaces"] as const,
  space: (spaceId: string) => [...pagesKeys.all, "space", spaceId] as const,
  pages: (spaceId: string) => [...pagesKeys.all, "pages", spaceId] as const,
  page: (spaceId: string, pageId: string) =>
    [...pagesKeys.all, "page", spaceId, pageId] as const,
  files: (spaceId: string) => [...pagesKeys.all, "files", spaceId] as const,
  file: (spaceId: string, fileId: string) =>
    [...pagesKeys.all, "file", spaceId, fileId] as const,
  knowledge: (query: string, spaceId?: string) =>
    [...pagesKeys.all, "knowledge", spaceId ?? "", query] as const,
};

export function spacesQueryOptions() {
  return queryOptions({
    queryKey: pagesKeys.spaces(),
    queryFn: async (): Promise<SpaceRecord[]> =>
      client("/api/spaces", "spaces", {
        fallback: "Could not load your spaces",
      }),
  });
}

export function spaceQueryOptions(spaceId: string) {
  return queryOptions({
    queryKey: pagesKeys.space(spaceId),
    queryFn: async (): Promise<SpaceRecord> =>
      client(`/api/spaces/${encodeURIComponent(spaceId)}`, "space", {
        fallback: "Could not load this space",
      }),
  });
}

export function pagesQueryOptions(spaceId: string) {
  return queryOptions({
    queryKey: pagesKeys.pages(spaceId),
    queryFn: async (): Promise<PageRecord[]> =>
      client(`/api/spaces/${encodeURIComponent(spaceId)}/pages`, "pages", {
        fallback: "Could not load pages",
      }),
  });
}

export function pageQueryOptions(spaceId: string, pageId: string) {
  return queryOptions({
    queryKey: pagesKeys.page(spaceId, pageId),
    queryFn: async (): Promise<PageRecord> =>
      client(
        `/api/spaces/${encodeURIComponent(spaceId)}/pages/${encodeURIComponent(pageId)}`,
        "page",
        { fallback: "Could not load this page" },
      ),
  });
}

export function filesQueryOptions(spaceId: string) {
  return queryOptions({
    queryKey: pagesKeys.files(spaceId),
    queryFn: async (): Promise<ArtifactRecord[]> =>
      client(`/api/spaces/${encodeURIComponent(spaceId)}/files`, "files", {
        fallback: "Could not load documents",
      }),
  });
}

/** G21: lexical retrieval over pages, PDFs and attachments, with citations. */
export function knowledgeSearchQueryOptions(query: string, spaceId?: string) {
  const params = new URLSearchParams({ q: query });
  if (spaceId) params.set("spaceId", spaceId);
  return queryOptions({
    queryKey: pagesKeys.knowledge(query, spaceId),
    queryFn: async (): Promise<KnowledgeHit[]> =>
      client(`/api/knowledge/search?${params.toString()}`, "hits", {
        fallback: "Could not search this space",
      }),
  });
}

/** The URL a PDF viewer opens: same-origin, authenticated by the session cookie. */
export function pdfContentUrl(
  spaceId: string,
  fileId: string,
  download = false,
) {
  const suffix = download ? "?disposition=attachment" : "";
  return `/api/spaces/${encodeURIComponent(spaceId)}/files/${encodeURIComponent(fileId)}/content${suffix}`;
}

export type PageTreeNode = {
  page: PageRecord;
  children: PageTreeNode[];
};

/** Recursive `parentId` tree in creation order; orphans are lifted to the root. */
export function pageTree(pages: PageRecord[]): PageTreeNode[] {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const children = new Map<string | null, PageRecord[]>();
  for (const page of pages) {
    const key = page.parentId && byId.has(page.parentId) ? page.parentId : null;
    const list = children.get(key) ?? [];
    list.push(page);
    children.set(key, list);
  }
  const build = (parentId: string | null): PageTreeNode[] =>
    (children.get(parentId) ?? []).map((page) => ({
      page,
      children: build(page.id),
    }));
  return build(null);
}
