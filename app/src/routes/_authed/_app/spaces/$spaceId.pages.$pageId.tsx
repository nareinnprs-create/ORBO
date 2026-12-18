import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { PageEditor } from "@/components/pages/page-editor";
import { pageQueryOptions, spaceQueryOptions } from "@/lib/pages/queries";

export const Route = createFileRoute(
  "/_authed/_app/spaces/$spaceId/pages/$pageId",
)({
  // `?reviewThreadId=` opens the review-before-save card for a draft from that thread.
  validateSearch: (
    search: Record<string, unknown>,
  ): { reviewThreadId?: string } =>
    typeof search.reviewThreadId === "string" && search.reviewThreadId
      ? { reviewThreadId: search.reviewThreadId }
      : {},
  component: PageEditorRoute,
});

function PageEditorRoute() {
  const { spaceId, pageId } = Route.useParams();
  const search = Route.useSearch();
  const page = useQuery(pageQueryOptions(spaceId, pageId));
  const space = useQuery(spaceQueryOptions(spaceId));
  return (
    <PageShell
      backButton={{
        linkProps: { to: "/spaces/$spaceId", params: { spaceId } },
        label: space.data?.name ?? "Space",
      }}
      description="Markdown source with a visual toolbar, slash commands, undo/redo, and autosave."
      title={page.data?.title ?? "Page"}
      width="wide"
      className="min-h-0"
    >
      <PageEditor
        spaceId={spaceId}
        pageId={pageId}
        reviewThreadId={search.reviewThreadId}
      />
    </PageShell>
  );
}
