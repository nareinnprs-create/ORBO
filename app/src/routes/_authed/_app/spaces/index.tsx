import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { SpacesList } from "@/components/pages/spaces-list";

export const Route = createFileRoute("/_authed/_app/spaces/")({
  component: SpacesPage,
});

function SpacesPage() {
  return (
    <PageShell
      description="Spaces are the home for working documents: pages, nested subpages, and PDF forms."
      title="Spaces"
    >
      <SpacesList />
    </PageShell>
  );
}
