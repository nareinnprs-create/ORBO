import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { TraceViewer } from "@/components/parity/trace-viewer";
import { WorkflowsPanel } from "@/components/parity/workflows-panel";

/** Workflows, hooks and the run trace viewer. Owner-scoped under `_authed/_app`. */
export const Route = createFileRoute("/_authed/_app/workflows")({
  component: WorkflowsPage,
});

function WorkflowsPage() {
  return (
    <PageShell
      description="Reusable workflows and hooks with timeouts, plus the trace viewer for recorded and replayed runs."
      title="Workflows and traces"
      width="wide"
    >
      <WorkflowsPanel />
      <TraceViewer />
    </PageShell>
  );
}
