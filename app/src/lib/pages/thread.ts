import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
import type { PageRecord } from "./queries";

/**
 * The page a conversation minted, for the pagetothread drawer.
 *
 * `GET /api/pages/:threadId/page` answers `{ page }` with the reviewed page, the
 * page a plain turn created (`sourceThreadId`), or null when the conversation
 * never saved a page.
 */
export const threadPageKeys = {
  page: (threadId: string) => ["pages", "thread", threadId, "page"] as const,
};

export function threadPageQueryOptions(threadId: string) {
  return queryOptions({
    queryKey: threadPageKeys.page(threadId),
    enabled: threadId.length > 0,
    queryFn: async (): Promise<PageRecord | null> =>
      (await client<PageRecord | null>(
        `/api/pages/${encodeURIComponent(threadId)}/page`,
        "page",
        { fallback: "Could not load this page" },
      )) ?? null,
  });
}

/** The canonical route for a page inside its space. */
export function pagePath(spaceId: string, pageId: string): string {
  return `/spaces/${encodeURIComponent(spaceId)}/pages/${encodeURIComponent(pageId)}`;
}
