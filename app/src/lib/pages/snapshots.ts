import type { PageRecord } from "./queries";

/**
 * Reconciles a page list from the server with the one already on screen (16 §1,
 * `mergePageSnapshot`). A missing row in an older poll never removes a page — a
 * newly created document must not unmount — so deletions are explicit: ids in
 * `removed` (tombstones kept by the caller) are ignored when a stale list still
 * names them.
 */
export function mergePageSnapshot(
  known: PageRecord[],
  incoming: PageRecord[],
  removed: ReadonlySet<string> = new Set(),
): PageRecord[] {
  const pages = new Map(known.map((page) => [page.id, page]));
  for (const page of incoming) {
    if (removed.has(page.id)) continue;
    const previous = pages.get(page.id);
    if (!previous || page.revision > previous.revision)
      pages.set(page.id, page);
  }
  return [...pages.values()];
}
