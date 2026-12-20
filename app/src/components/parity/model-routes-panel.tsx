import { IconRoute } from "@tabler/icons-react";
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
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { saveModelRouteMutationOptions } from "@/lib/parity/mutations";
import { modelRoutesQueryOptions } from "@/lib/parity/queries";
import { queryClient } from "@/query-client";

const CLASSES = ["default", "cua", "automation", "fast", "local"] as const;
type TaskClass = (typeof CLASSES)[number];

/** G5 — per-task model classes, fallback chains and cost limits (admin). */
export function ModelRoutesPanel() {
  const routes = useQuery(modelRoutesQueryOptions());
  const [taskClass, setTaskClass] = useState<TaskClass>("default");
  const [chain, setChain] = useState("");
  const [limitUsd, setLimitUsd] = useState("");
  const [global, setGlobal] = useState(false);
  const save = useMutation(saveModelRouteMutationOptions(queryClient));

  return (
    <PageSection
      description="Choose the model chain each task class tries in order, and an optional per-run cost ceiling."
      title="Model routing"
    >
      <div className="mt-4 grid gap-2 sm:grid-cols-4">
        <select
          aria-label="Task class"
          className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm"
          onChange={(event) => setTaskClass(event.target.value as TaskClass)}
          value={taskClass}
        >
          {CLASSES.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
        <Input
          aria-label="Fallback chain"
          onChange={(event) => setChain(event.target.value)}
          placeholder="openai/gpt-5, anthropic/claude-sonnet"
          value={chain}
        />
        <Input
          aria-label="Cost limit USD"
          inputMode="decimal"
          onChange={(event) => setLimitUsd(event.target.value)}
          placeholder="Cost limit USD (optional)"
          value={limitUsd}
        />
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-sm">
            <input
              checked={global}
              onChange={(event) => setGlobal(event.target.checked)}
              type="checkbox"
            />
            Deployment default
          </label>
          <Button
            disabled={save.isPending || !chain.trim()}
            onClick={() => {
              const parsedLimit = limitUsd.trim()
                ? Math.round(Number(limitUsd) * 1_000_000)
                : null;
              save.mutate({
                taskClass,
                chain: chain
                  .split(",")
                  .map((item) => item.trim())
                  .filter(Boolean),
                costLimitMicros:
                  parsedLimit !== null && Number.isFinite(parsedLimit)
                    ? parsedLimit
                    : null,
                ...(global ? { global: true } : {}),
              });
            }}
            size="sm"
          >
            <IconRoute />
            Save route
          </Button>
        </div>
      </div>
      {save.error ? <ErrorState>{save.error.message}</ErrorState> : null}
      {routes.isPending ? <LoadingState /> : null}
      {routes.data && routes.data.routes.length === 0 ? (
        <PageEmpty>No model routes configured.</PageEmpty>
      ) : null}
      {routes.data && routes.data.routes.length > 0 ? (
        <PageRows>
          {routes.data.routes.map((route, index) => (
            <Fragment key={route.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemContent>
                  <ItemTitle>
                    {route.taskClass}
                    {route.ownerUserId === null ? " (deployment)" : ""}
                  </ItemTitle>
                  <ItemDescription>
                    {route.chain.join(" → ")}
                    {route.costLimitMicros !== null
                      ? ` · limit $${(route.costLimitMicros / 1_000_000).toFixed(2)}/run`
                      : ""}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    spent today $
                    {((routes.data?.spentTodayMicros ?? 0) / 1_000_000).toFixed(
                      4,
                    )}
                  </span>
                </ItemActions>
              </Item>
            </Fragment>
          ))}
        </PageRows>
      ) : null}
    </PageSection>
  );
}
