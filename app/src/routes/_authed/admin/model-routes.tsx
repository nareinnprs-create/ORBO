import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { ModelRoutesPanel } from "@/components/parity/model-routes-panel";

/** G5 — model routing (admin): per-task classes, fallback chains and cost limits. */
export const Route = createFileRoute("/_authed/admin/model-routes")({
  component: ModelRoutesPage,
});

function ModelRoutesPage() {
  return (
    <PageShell
      description="Per-task model classes, fallback chains and per-run cost limits."
      title="Model routing"
      width="wide"
    >
      <ModelRoutesPanel />
    </PageShell>
  );
}
