import { IconCheck, IconPlayerPlay, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
} from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import {
  createPlanRunMutationOptions,
  deletePlanRunMutationOptions,
} from "@/lib/parity/mutations";
import { planRunsQueryOptions } from "@/lib/parity/queries";
import { relativeTime } from "@/lib/relative-time";
import { queryClient } from "@/query-client";

/** G1 — `/plan` mode flag and `/goal` condition loop. */
export function PlanPanel() {
  const runs = useQuery(planRunsQueryOptions());
  const [condition, setCondition] = useState("");
  const plan = useMutation(createPlanRunMutationOptions(queryClient));
  const goal = useMutation(createPlanRunMutationOptions(queryClient));
  const remove = useMutation(deletePlanRunMutationOptions(queryClient));

  return (
    <PageSection
      description="Plan before acting, or state a condition and let a judge loop until it is met."
      title="Plan mode and goal loops"
    >
      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <Input
          aria-label="Goal condition"
          onChange={(event) => setCondition(event.target.value)}
          placeholder="e.g. The release notes are published and linked"
          value={condition}
        />
        <div className="flex gap-2">
          <Button
            disabled={plan.isPending}
            onClick={() => plan.mutate({ mode: "plan" })}
            size="sm"
            variant="outline"
          >
            Start plan mode
          </Button>
          <Button
            disabled={goal.isPending || !condition.trim()}
            onClick={() =>
              goal.mutate({ mode: "goal", condition: condition.trim() })
            }
            size="sm"
          >
            <IconPlayerPlay />
            Start goal loop
          </Button>
        </div>
      </div>
      {plan.error ? <ErrorState>{plan.error.message}</ErrorState> : null}
      {goal.error ? <ErrorState>{goal.error.message}</ErrorState> : null}
      {runs.isPending ? <LoadingState /> : null}
      {runs.data === undefined && !runs.isPending ? (
        <ErrorState>Could not load plan runs.</ErrorState>
      ) : null}
      {runs.data && runs.data.length === 0 ? (
        <PageEmpty>No plan or goal runs yet.</PageEmpty>
      ) : null}
      {runs.data && runs.data.length > 0 ? (
        <PageRows>
          {runs.data.map((run, index) => (
            <Fragment key={run.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemMedia>
                  <IconCheck
                    aria-hidden="true"
                    className={
                      run.status === "satisfied"
                        ? "size-4 text-emerald-500"
                        : run.status === "failed" ||
                            run.status === "unsatisfied"
                          ? "size-4 text-destructive"
                          : "size-4 text-muted-foreground"
                    }
                  />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>
                    {run.mode === "goal" ? "Goal loop" : "Plan mode"} ·{" "}
                    {run.status}
                  </ItemTitle>
                  <ItemDescription>
                    {run.condition ?? "Plan before acting"} — {run.iterations}{" "}
                    iteration{run.iterations === 1 ? "" : "s"}
                    {run.verdict ? ` · ${run.verdict.reason}` : ""} ·{" "}
                    {relativeTime(run.createdAt)}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    aria-label="Delete plan run"
                    onClick={() => remove.mutate(run.id)}
                    size="icon-sm"
                    variant="ghost"
                  >
                    <IconTrash />
                  </Button>
                </ItemActions>
              </Item>
            </Fragment>
          ))}
        </PageRows>
      ) : null}
    </PageSection>
  );
}
