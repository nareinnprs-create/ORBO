import { IconFileSearch, IconWorld } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
} from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { Textarea } from "@/components/ui/textarea";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { startResearchMutationOptions } from "@/lib/research/mutations";
import {
  type ResearchMode,
  type ResearchRunSummary,
  researchRunsQueryOptions,
} from "@/lib/research/queries";
import { queryClient } from "@/query-client";

/**
 * Research (WS-04): ask a question, get an evidence-only brief from the chosen Bot. Sample mode
 * makes no network call; Live mode reads the web through the Bot's Parallel connector or the
 * deployment's read-only browser worker. Recent runs list below with their brief and sources.
 */
export function ResearchPanel() {
  const formId = useId();
  const [objective, setObjective] = useState("");
  const [botId, setBotId] = useState("");
  const [mode, setMode] = useState<ResearchMode>("sample");
  const [urls, setUrls] = useState("");
  const [latest, setLatest] = useState<ResearchRunSummary | null>(null);
  const agents = useQuery(agentListQueryOptions());
  const runs = useQuery(researchRunsQueryOptions());
  const start = useMutation(startResearchMutationOptions(queryClient));
  const bots = agents.data ?? [];
  const chosenBot = botId || bots[0]?.id || "";
  const runRows = runs.data ?? [];
  const shown = latest ?? runRows[0] ?? null;

  const submit = () => {
    if (!objective.trim() || !chosenBot) return;
    const requestedUrls =
      mode === "live"
        ? urls
            .split(/\s+/)
            .map((url) => url.trim())
            .filter(Boolean)
        : undefined;
    start.mutate(
      {
        objective: objective.trim(),
        botId: chosenBot,
        mode,
        ...(requestedUrls?.length ? { requestedUrls } : {}),
      },
      {
        onSuccess: (result) => {
          setLatest({
            task: result.task as ResearchRunSummary["task"],
            run: result.run as ResearchRunSummary["run"],
            receipt: result.receipt,
            ...(result.result ? { brief: result.result } : {}),
            ...(result.run.error ? { error: result.run.error } : {}),
          });
        },
      },
    );
  };

  return (
    <>
      <PageSection
        description="Ask a question and get a brief grounded in the sources read. Sample mode uses a fictional example and contacts nothing; Live mode reads real pages through the Bot's granted research connector or the deployment's read-only browser worker."
        title="Start research"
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
            <Field>
              <FieldLabel htmlFor={`${formId}-objective`}>Objective</FieldLabel>
              <Textarea
                id={`${formId}-objective`}
                onChange={(event) => setObjective(event.target.value)}
                placeholder="What do you want to find out?"
                value={objective}
              />
              <FieldDescription>
                At most 4,000 characters. In Live mode include the page URL to
                read when using the browser worker.
              </FieldDescription>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor={`${formId}-bot`}>Bot</FieldLabel>
                <Select
                  value={chosenBot || null}
                  disabled={bots.length === 0}
                  onValueChange={(value) => {
                    if (typeof value === "string") setBotId(value);
                  }}
                >
                  <SelectTrigger
                    aria-label="Bot to research as"
                    id={`${formId}-bot`}
                  >
                    <SelectValue>
                      {bots.find((bot) => bot.id === chosenBot)?.name ??
                        (agents.isPending ? "Loading…" : "No Bots available")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {bots.map((bot) => (
                      <SelectItem key={bot.id} value={bot.id}>
                        {bot.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor={`${formId}-mode`}>Mode</FieldLabel>
                <Select
                  value={mode}
                  onValueChange={(value) => {
                    if (value === "sample" || value === "live") setMode(value);
                  }}
                >
                  <SelectTrigger
                    aria-label="Research mode"
                    id={`${formId}-mode`}
                  >
                    <SelectValue>
                      {mode === "live" ? "Live sources" : "Sample brief"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sample">Sample brief</SelectItem>
                    <SelectItem value="live">Live sources</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>
            {mode === "live" ? (
              <Field>
                <FieldLabel htmlFor={`${formId}-urls`}>
                  Page URLs (optional)
                </FieldLabel>
                <Input
                  id={`${formId}-urls`}
                  onChange={(event) => setUrls(event.target.value)}
                  placeholder="https://example.com/article"
                  value={urls}
                />
                <FieldDescription>
                  At most five URLs, separated by spaces. Without them the Bot's
                  Parallel connector searches the web.
                </FieldDescription>
              </Field>
            ) : null}
            {start.error ? (
              <ErrorState>{start.error.message}</ErrorState>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={
                  !objective.trim() ||
                  !chosenBot ||
                  start.isPending ||
                  objective.length > 4000
                }
                size="sm"
                type="submit"
              >
                <IconFileSearch />
                {start.isPending ? "Researching…" : "Start research"}
              </Button>
            </div>
          </FieldGroup>
        </form>
        {shown ? <BriefCard run={shown} /> : null}
      </PageSection>

      <PageSection
        description="Your recent research requests, newest first."
        title="Recent research"
      >
        {runs.isPending ? (
          <LoadingState className="mt-4" label="Loading research runs…" />
        ) : runs.error ? (
          <ErrorState className="mt-4">{runs.error.message}</ErrorState>
        ) : runRows.length === 0 ? (
          <PageEmpty>
            No research yet. Ask a question above to get your first brief.
          </PageEmpty>
        ) : (
          <PageRows>
            {runRows.map((entry, index) => (
              <div key={entry.task.id}>
                {index > 0 ? <Separator /> : null}
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconWorld />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>
                      {entry.brief?.sample ? "Sample brief" : "Research brief"}
                    </ItemTitle>
                    <ItemDescription>
                      {entry.receipt?.title ?? "Queued"}
                      {entry.error ? ` — ${entry.error}` : ""}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="text-muted-foreground text-xs">
                    {entry.run?.status ?? entry.task.status}
                  </ItemActions>
                  {entry.brief ? (
                    <div className="basis-full pl-10">
                      <BriefDetails brief={entry.brief} />
                    </div>
                  ) : null}
                </Item>
              </div>
            ))}
          </PageRows>
        )}
      </PageSection>
    </>
  );
}

function BriefCard({ run }: { run: ResearchRunSummary }) {
  const brief = run.brief;
  return (
    <div className="mt-4 rounded-lg border border-border bg-card p-4">
      <h3 className="font-bold text-base">
        {run.receipt?.title ?? "Research"}
      </h3>
      {brief ? (
        <BriefDetails brief={brief} />
      ) : (
        <p className="mt-2 text-muted-foreground text-sm">
          {run.error ??
            run.receipt?.detail ??
            "This run has not finished yet. It will appear in Recent research once a worker completes it."}
        </p>
      )}
    </div>
  );
}

/** The brief text, its sources and its limitations — untrusted text rendered as text only. */
export function BriefDetails({
  brief,
}: {
  brief: NonNullable<ResearchRunSummary["brief"]>;
}) {
  return (
    <div className="mt-2 flex flex-col gap-3">
      {brief.sample ? (
        <p className="text-muted-foreground text-xs">
          Fictional sample — no websites or model providers were contacted.
        </p>
      ) : null}
      <p className="whitespace-pre-wrap text-sm leading-relaxed">
        {brief.text}
      </p>
      {brief.sources.length > 0 ? (
        <div>
          <h4 className="font-medium text-sm">Sources</h4>
          <ul className="mt-1 flex flex-col gap-2 text-sm">
            {brief.sources.map((source) => (
              <li key={source.url}>
                <a
                  className="font-medium underline underline-offset-2"
                  href={source.url}
                  rel="noopener noreferrer nofollow"
                  target="_blank"
                >
                  {source.title}
                </a>
                <p className="text-muted-foreground text-xs break-all">
                  {source.url}
                </p>
                <p className="text-muted-foreground text-xs">
                  {source.excerpt}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {brief.limitations.length > 0 ? (
        <div>
          <h4 className="font-medium text-sm">Warnings</h4>
          <ul className="mt-1 list-disc pl-5 text-muted-foreground text-xs">
            {brief.limitations.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
