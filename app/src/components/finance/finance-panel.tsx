import {
  IconCircle,
  IconCircleCheck,
  IconTargetArrow,
  IconUpload,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
} from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { Textarea } from "@/components/ui/textarea";
import {
  importTransactionsMutationOptions,
  setSavingsMilestoneMutationOptions,
} from "@/lib/finance/mutations";
import {
  type FinanceImportResult,
  savingsGoalsQueryOptions,
} from "@/lib/finance/queries";
import { queryClient } from "@/query-client";
import { SavingsGoalSheet } from "./savings-goal-sheet";

/**
 * The delegate sheet's example transactions (F-16): salary in, three spends
 * out. A demo input, and a quick way to see the summary without a bank export.
 */
export const EXAMPLE_TRANSACTIONS = [
  "date,description,amount,category",
  "2026-09-01,Salary,-4200,Income",
  "2026-09-02,Groceries,82.40,Food",
  "2026-09-03,Subscription,12.99,Fun",
  "2026-09-04,Coffee,3.50,Food",
].join("\n");

const SOURCE_LIMIT = 500_000;

/** A fresh import key per submission; a replay under the same key imports nothing twice. */
function newImportKey(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `import-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

/** Money as the source currency prints it: two decimals, grouped, no conversion. */
export function formatAmount(amount: number): string {
  const sign = amount < 0 ? "-" : "";
  const [whole, fraction] = Math.abs(amount).toFixed(2).split(".") as [
    string,
    string,
  ];
  return `${sign}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
}

/** The categorized spending summary card (F-07). */
export function SpendingSummaryCard({
  result,
  onSaveGoal,
}: {
  result: FinanceImportResult;
  onSaveGoal: () => void;
}) {
  const report = result.report;
  if (!report) {
    return (
      <ErrorState className="mt-4">
        {result.receipt.detail.replace(
          /^That CSV could not be imported:\s*/,
          "",
        )}
      </ErrorState>
    );
  }
  const shown = report.transactions.slice(0, 100);
  return (
    <div className="mt-4 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-bold text-base">Spending tracker</h3>
          <p className="text-muted-foreground text-xs">
            {report.count} transactions · {report.period.from} to{" "}
            {report.period.to}
          </p>
        </div>
        <Button onClick={onSaveGoal} size="sm" type="button" variant="outline">
          <IconTargetArrow />
          Save as savings goal
        </Button>
      </div>
      <dl className="mt-4 grid grid-cols-3 gap-3">
        {(
          [
            ["Income", report.income],
            ["Spending", report.spending],
            ["Remaining", report.saved],
          ] as const
        ).map(([label, value]) => (
          <div className="rounded-md border border-border/60 p-3" key={label}>
            <dt className="text-muted-foreground text-xs">{label}</dt>
            <dd className="font-semibold text-lg tabular-nums">
              {formatAmount(value)}
            </dd>
          </div>
        ))}
      </dl>
      {report.categories.length > 0 ? (
        <div className="mt-4">
          <h4 className="font-medium text-sm">Spending by category</h4>
          <ul className="mt-2 flex flex-col gap-2">
            {report.categories.map((category) => {
              const share =
                report.spending > 0
                  ? Math.round((category.amount / report.spending) * 100)
                  : 0;
              return (
                <li key={category.name}>
                  <div className="flex items-center justify-between text-sm">
                    <span>{category.name}</span>
                    <span className="tabular-nums">
                      {formatAmount(category.amount)}
                    </span>
                  </div>
                  <div
                    aria-label={`${category.name}: ${share}% of spending`}
                    aria-valuemax={100}
                    aria-valuemin={0}
                    aria-valuenow={share}
                    className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted"
                    role="progressbar"
                  >
                    <div
                      className="h-full rounded-full bg-diya-rich-teal"
                      style={{ width: `${share}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        <p className="mt-4 text-muted-foreground text-sm">
          No expenses in this import.
        </p>
      )}
      <div className="mt-4">
        <h4 className="font-medium text-sm">
          Transactions
          {report.count > shown.length
            ? ` (first ${shown.length} of ${report.count})`
            : ""}
        </h4>
        <ul className="mt-2 divide-y divide-border text-sm">
          {shown.map((transaction) => (
            <li
              className="flex items-center justify-between gap-3 py-1.5"
              key={transaction.id}
            >
              <span className="min-w-0">
                <span className="block truncate">
                  {transaction.description || "Unnamed"}
                </span>
                <span className="block text-muted-foreground text-xs">
                  {transaction.date} · {transaction.category}
                </span>
              </span>
              <span className="tabular-nums">
                {formatAmount(transaction.amount)}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <p className="mt-4 text-muted-foreground text-xs">
        {report.amountConvention}
      </p>
    </div>
  );
}

/** CSV import and the categorized summary, plus the savings goals filed from it. */
export function FinancePanel() {
  const formId = useId();
  const [csv, setCsv] = useState("");
  const [result, setResult] = useState<FinanceImportResult | null>(null);
  const [goalOpen, setGoalOpen] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const importCsv = useMutation(importTransactionsMutationOptions());
  const goals = useQuery(savingsGoalsQueryOptions());
  const toggleMilestone = useMutation(
    setSavingsMilestoneMutationOptions(queryClient),
  );
  const goalRows = goals.data ?? [];
  const overLimit = csv.length > SOURCE_LIMIT;
  const submit = () => {
    if (!csv.trim() || overLimit) return;
    setSavedNotice(false);
    importCsv.mutate(
      { csv, key: newImportKey() },
      { onSuccess: (next) => setResult(next) },
    );
  };
  return (
    <>
      <PageSection
        description="Paste a transaction CSV — date, description, amount and category columns. Positive amounts are expenses; negative amounts are income, in the source currency."
        title="Import transactions"
      >
        <form
          className="mt-4"
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <FieldGroup>
            <Field data-invalid={overLimit}>
              <FieldLabel htmlFor={`${formId}-csv`}>Transaction CSV</FieldLabel>
              <Textarea
                aria-invalid={overLimit}
                className="min-h-40 font-mono text-xs"
                id={`${formId}-csv`}
                onChange={(event) => setCsv(event.target.value)}
                placeholder={EXAMPLE_TRANSACTIONS}
                spellCheck={false}
                value={csv}
              />
              <FieldDescription>
                {overLimit
                  ? "Import at most 500 KB of transaction CSV."
                  : "At most 500 KB and 5,000 transactions."}
              </FieldDescription>
            </Field>
            {importCsv.error ? (
              <ErrorState>{importCsv.error.message}</ErrorState>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={!csv.trim() || overLimit || importCsv.isPending}
                size="sm"
                type="submit"
              >
                <IconUpload />
                {importCsv.isPending ? "Importing…" : "Import CSV"}
              </Button>
              <Button
                onClick={() => setCsv(EXAMPLE_TRANSACTIONS)}
                size="sm"
                type="button"
                variant="ghost"
              >
                Try example transactions
              </Button>
            </div>
          </FieldGroup>
        </form>
        {result ? (
          <SpendingSummaryCard
            onSaveGoal={() => {
              setSavedNotice(false);
              setGoalOpen(true);
            }}
            result={result}
          />
        ) : null}
      </PageSection>

      <PageSection
        description="Goals saved from a spending summary. Each carries two milestones: choose a savings target, and review spending each week."
        title="Savings goals"
      >
        {savedNotice ? (
          <p className="mt-4 text-sm text-muted-foreground" role="status">
            Saved in Goals.
          </p>
        ) : null}
        {toggleMilestone.error ? (
          <ErrorState className="mt-4">
            {toggleMilestone.error.message}
          </ErrorState>
        ) : null}
        {goals.isPending ? (
          <LoadingState className="mt-4" label="Loading savings goals…" />
        ) : goals.error ? (
          <ErrorState className="mt-4">{goals.error.message}</ErrorState>
        ) : goalRows.length === 0 ? (
          <PageEmpty>
            No savings goals yet. Import a CSV and save its summary as a goal.
          </PageEmpty>
        ) : (
          <PageRows>
            {goalRows.map((goal, index) => (
              <div key={goal.id}>
                {index > 0 ? <Separator /> : null}
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconTargetArrow />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{goal.title}</ItemTitle>
                    <ItemDescription>{goal.instruction}</ItemDescription>
                  </ItemContent>
                  <ItemActions className="text-muted-foreground text-xs">
                    {goal.status}
                  </ItemActions>
                  <div className="basis-full pl-10">
                    <ul className="flex flex-col gap-1.5">
                      {goal.milestones.map((milestone) => (
                        <li
                          className="flex items-center gap-2 text-sm"
                          key={milestone.id}
                        >
                          <Checkbox
                            aria-label={milestone.title}
                            checked={milestone.done}
                            disabled={
                              goal.status === "completed" ||
                              toggleMilestone.isPending
                            }
                            onCheckedChange={(checked) =>
                              toggleMilestone.mutate({
                                goalId: goal.id,
                                milestoneId: milestone.id,
                                done: checked === true,
                              })
                            }
                          />
                          {milestone.done ? (
                            <IconCircleCheck
                              aria-hidden="true"
                              className="size-4 text-emerald-600 dark:text-emerald-500"
                            />
                          ) : (
                            <IconCircle
                              aria-hidden="true"
                              className="size-4 text-muted-foreground"
                            />
                          )}
                          <span
                            className={
                              milestone.done
                                ? "text-muted-foreground line-through"
                                : undefined
                            }
                          >
                            {milestone.title}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </Item>
              </div>
            ))}
          </PageRows>
        )}
      </PageSection>

      {goalOpen && result?.report ? (
        <SavingsGoalSheet
          onClose={() => setGoalOpen(false)}
          onSaved={() => {
            setGoalOpen(false);
            setSavedNotice(true);
          }}
          source={result.receipt.detail}
        />
      ) : null}
    </>
  );
}
