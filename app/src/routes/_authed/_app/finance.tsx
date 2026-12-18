import { createFileRoute } from "@tanstack/react-router";
import { FinancePanel } from "@/components/finance/finance-panel";
import { PageShell } from "@/components/layout/page-shell";

/**
 * Finance (PLAN §6; 24 §4): import a transaction CSV, read the categorized
 * spending summary, and save it as a savings goal. Scoped to the signed-in
 * person on every read and write, so it sits under `_authed/_app` like
 * Routines rather than under Admin.
 */
export const Route = createFileRoute("/_authed/_app/finance")({
  component: FinancePage,
});

function FinancePage() {
  return (
    <PageShell
      description="Import a transaction CSV for a categorized spending summary, then save the summary as a savings goal. Amounts stay in their source currency."
      title="Finance"
    >
      <FinancePanel />
    </PageShell>
  );
}
