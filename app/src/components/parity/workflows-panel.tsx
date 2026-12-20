import { IconListCheck, IconTrash } from "@tabler/icons-react";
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
import { Switch } from "@/components/ui/switch";
import {
  deleteWorkflowMutationOptions,
  saveWorkflowMutationOptions,
  toggleWorkflowMutationOptions,
} from "@/lib/parity/mutations";
import { workflowsQueryOptions } from "@/lib/parity/queries";
import { queryClient } from "@/query-client";

/** G6 — workflows and hooks with timeouts, backed by the skills store. */
export function WorkflowsPanel() {
  const workflows = useQuery(workflowsQueryOptions());
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"workflow" | "hook">("workflow");
  const [body, setBody] = useState("");
  const save = useMutation(saveWorkflowMutationOptions(queryClient));
  const toggle = useMutation(toggleWorkflowMutationOptions(queryClient));
  const remove = useMutation(deleteWorkflowMutationOptions(queryClient));

  return (
    <PageSection
      description="Named workflows (ordered steps) and hooks (trigger, action, timeout). Each is also a skill."
      title="Workflows and hooks"
    >
      <div className="mt-4 grid gap-2 sm:grid-cols-3">
        <Input
          aria-label="Workflow title"
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Title"
          value={title}
        />
        <select
          aria-label="Workflow kind"
          className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm"
          onChange={(event) =>
            setKind(event.target.value as "workflow" | "hook")
          }
          value={kind}
        >
          <option value="workflow">Workflow</option>
          <option value="hook">Hook</option>
        </select>
        <Input
          aria-label="Workflow definition"
          onChange={(event) => setBody(event.target.value)}
          placeholder={
            kind === "workflow"
              ? "Step instructions (one per line)"
              : "Hook action, e.g. before_run: Check the change log"
          }
          value={body}
        />
      </div>
      <Button
        className="mt-2"
        disabled={save.isPending || !title.trim() || !body.trim()}
        onClick={() => {
          if (kind === "workflow") {
            const steps = body
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
              .map((line, index) => ({
                name: `Step ${index + 1}`,
                instruction: line,
              }));
            save.mutate({ title: title.trim(), kind, steps });
          } else {
            save.mutate({
              title: title.trim(),
              kind,
              hook: { trigger: "before_run", action: body.trim() },
            });
          }
        }}
        size="sm"
      >
        <IconListCheck />
        Save {kind}
      </Button>
      {save.error ? <ErrorState>{save.error.message}</ErrorState> : null}
      {workflows.isPending ? <LoadingState /> : null}
      {workflows.data && workflows.data.length === 0 ? (
        <PageEmpty>No workflows or hooks yet.</PageEmpty>
      ) : null}
      {workflows.data && workflows.data.length > 0 ? (
        <PageRows>
          {workflows.data.map((workflow, index) => (
            <Fragment key={workflow.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemContent>
                  <ItemTitle>
                    {workflow.title} · {workflow.kind}
                  </ItemTitle>
                  <ItemDescription>
                    /{workflow.slug}
                    {workflow.description ? ` — ${workflow.description}` : ""}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Switch
                    aria-label={`Enable ${workflow.title}`}
                    checked={workflow.enabled}
                    onCheckedChange={(checked) =>
                      toggle.mutate({ slug: workflow.slug, enabled: checked })
                    }
                  />
                  <Button
                    aria-label="Delete workflow"
                    onClick={() => remove.mutate(workflow.slug)}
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
      {remove.error ? <ErrorState>{remove.error.message}</ErrorState> : null}
    </PageSection>
  );
}
