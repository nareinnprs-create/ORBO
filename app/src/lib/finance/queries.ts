import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { responsibilityKeys } from "@/lib/responsibilities";

/** The categorized summary the server derives from an imported CSV (24 §2a). */
export type SpendingReport = {
  income: number;
  spending: number;
  saved: number;
  count: number;
  categories: { name: string; amount: number }[];
  transactions: {
    id: string;
    date: string;
    description: string;
    amount: number;
    category: string;
  }[];
  period: { from: string; to: string };
  amountConvention: string;
};

/** One finance import: the ledger triple and the report, or null when the CSV failed. */
export type FinanceImportResult = {
  key: string;
  task: { id: string; key: string; status: string };
  run: { id: string; status: string; error: string | null };
  receipt: { id: string; title: string; detail: string };
  report: SpendingReport | null;
  offered?: boolean;
};

export type SavingsGoal = {
  id: string;
  agentId: string;
  channelId: string;
  title: string;
  instruction: string;
  status: "active" | "paused" | "completed";
  milestones: { id: string; title: string; done: boolean }[];
  updatedAt: string;
};

export const financeKeys = {
  all: ["finance"] as const,
  savingsGoals: ["finance", "savings-goals"] as const,
};

/** The person's own savings goals, newest first. */
export function savingsGoalsQueryOptions() {
  return queryOptions({
    queryKey: financeKeys.savingsGoals,
    queryFn: (): Promise<SavingsGoal[]> =>
      client("/api/finance/savings-goals", "goals", {
        fallback: "Your savings goals could not be loaded.",
      }),
  });
}

/** Check or uncheck one milestone on a savings goal. */
export function setSavingsMilestone(
  goalId: string,
  milestoneId: string,
  done: boolean,
): Promise<SavingsGoal> {
  return client<SavingsGoal>(
    `/api/responsibilities/${encodeURIComponent(goalId)}/milestones/${encodeURIComponent(milestoneId)}`,
    "responsibility",
    {
      method: "PUT",
      body: { done },
      fallback: "That milestone could not be changed.",
    },
  );
}

/** The query key the goals list lives under, for invalidation after a milestone toggle. */
export const savingsGoalKeys = responsibilityKeys;
