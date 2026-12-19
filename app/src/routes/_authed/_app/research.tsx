import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { ResearchPanel } from "@/components/research/research-panel";

/**
 * Research (WS-04): ask a Bot for an evidence-only brief from the public web, and read recent
 * runs. Scoped to the signed-in person on every read and write, so it sits under `_authed/_app`
 * like Finance and Routines.
 */
export const Route = createFileRoute("/_authed/_app/research")({
  component: ResearchPage,
});

function ResearchPage() {
  return (
    <PageShell
      description="Ask a Bot a research question and get a brief grounded in the sources it read, with warnings whenever coverage is incomplete."
      title="Research"
    >
      <ResearchPanel />
    </PageShell>
  );
}
