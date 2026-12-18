import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { responsibilityKeys } from "@/lib/responsibilities";
import {
  type FinanceImportResult,
  financeKeys,
  type SavingsGoal,
  setSavingsMilestone,
} from "./queries";

/**
 * Import one transaction CSV as Work.
 *
 * The server answers 422 with the same envelope when the CSV fails validation:
 * the run is closed as failed and the receipt carries the row-carrying reason,
 * which the screen shows rather than treating the import as a transport error.
 * So this reads the body either way and only throws when the body is not the
 * import envelope at all.
 */
export async function importTransactions(input: {
  csv: string;
  key: string;
}): Promise<FinanceImportResult> {
  const response = await fetch("/api/finance/imports", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json().catch(() => null)) as
    | (Partial<FinanceImportResult> & { error?: string })
    | null;
  // 422 is the ledger's failed run with the report null: the envelope is still
  // the answer, and the screen reads the receipt rather than a thrown error.
  if (response.ok || response.status === 422) {
    if (body && typeof body.key === "string" && body.task && body.receipt) {
      return {
        key: body.key,
        task: body.task,
        run: body.run as FinanceImportResult["run"],
        receipt: body.receipt,
        report: body.report ?? null,
        offered: body.offered,
      };
    }
  }
  throw new Error(body?.error ?? "That CSV could not be imported.");
}

/** Create the savings goal from a spending summary: two fixed milestones. */
export function createSavingsGoal(input: {
  agentId: string;
  channelId: string;
  source: string;
  title?: string;
}): Promise<SavingsGoal> {
  return client<SavingsGoal>("/api/finance/savings-goals", "goal", {
    method: "POST",
    body: input,
    fallback: "That savings goal could not be saved.",
  });
}

export function importTransactionsMutationOptions() {
  return mutationOptions({ mutationFn: importTransactions });
}

export function createSavingsGoalMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: createSavingsGoal,
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: financeKeys.all }),
        queryClient.invalidateQueries({ queryKey: responsibilityKeys.all }),
      ]),
  });
}

export function setSavingsMilestoneMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: ({
      goalId,
      milestoneId,
      done,
    }: {
      goalId: string;
      milestoneId: string;
      done: boolean;
    }) => setSavingsMilestone(goalId, milestoneId, done),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: financeKeys.all }),
        queryClient.invalidateQueries({ queryKey: responsibilityKeys.all }),
      ]),
  });
}
