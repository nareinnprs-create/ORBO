import { IconSearch } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/states";
import { knowledgeSearchQueryOptions } from "@/lib/pages/queries";

/**
 * G21: ask this space's knowledge base a question and read the answer as citations.
 * Search hits name their source (page, PDF, attachment), title, space and a short
 * excerpt; each links back to the page or file it came from. The same retrieval the
 * agent's `search_knowledge` tool uses, so a citation in chat and a hit here agree.
 */
export function SpaceKnowledgeSearch({ spaceId }: { spaceId: string }) {
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const search = useQuery({
    ...knowledgeSearchQueryOptions(query, spaceId),
    enabled: query.trim().length > 0,
  });

  function submitSearch() {
    const next = draft.trim();
    if (next) setQuery(next);
  }

  return (
    <section aria-label="Search this space" className="mt-8">
      <h2 className="font-bold text-lg">Search this space</h2>
      <form
        className="mt-3 flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          submitSearch();
        }}
      >
        <input
          aria-label="Ask a question about this space"
          className="h-9 w-72 rounded-lg border border-input bg-transparent px-2.5 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm"
          maxLength={400}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Ask a question about this space"
        />
        <Button type="submit" disabled={!draft.trim() || search.isFetching}>
          <IconSearch />
          Search
        </Button>
      </form>
      {search.isError ? (
        <ErrorState className="mt-2">
          {search.error instanceof Error
            ? search.error.message
            : "Could not search this space."}
        </ErrorState>
      ) : search.isFetching && query ? (
        <p className="mt-3 text-muted-foreground text-sm">Searching…</p>
      ) : search.data && query ? (
        search.data.length === 0 ? (
          <p className="mt-3 text-muted-foreground text-sm">
            Nothing in this space matches “{query}”.
          </p>
        ) : (
          <ul className="mt-3 flex flex-col gap-2">
            {search.data.map((hit) => (
              <li
                key={hit.chunkId}
                className="rounded-lg border border-border bg-card p-3 text-sm dark:border-transparent"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <a className="font-medium hover:underline" href={hit.url}>
                    {hit.title}
                  </a>
                  <span className="rounded-full border border-border px-2 py-0.5 text-xs">
                    {hit.sourceType}
                  </span>
                  {hit.spaceName ? (
                    <span className="text-muted-foreground text-xs">
                      {hit.spaceName}
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-muted-foreground text-xs">
                  {hit.excerpt}
                </p>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </section>
  );
}
