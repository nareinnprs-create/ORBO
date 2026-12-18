import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { SpaceDetail } from "@/components/pages/space-detail";
import { spaceQueryOptions } from "@/lib/pages/queries";

export const Route = createFileRoute("/_authed/_app/spaces/$spaceId/")({
  component: SpacePage,
});

function SpacePage() {
  const { spaceId } = Route.useParams();
  const space = useQuery(spaceQueryOptions(spaceId));
  return (
    <PageShell
      backButton={{ linkProps: { to: "/spaces" }, label: "Spaces" }}
      description={
        space.data?.description || "Pages and PDF documents in this space."
      }
      title={space.data?.name ?? "Space"}
    >
      <SpaceDetail spaceId={spaceId} />
    </PageShell>
  );
}
