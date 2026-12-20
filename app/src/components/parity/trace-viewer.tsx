import { IconPlayerPlay } from "@tabler/icons-react";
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
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { replayTraceMutationOptions } from "@/lib/parity/mutations";
import {
  type TraceRun,
  traceQueryOptions,
  tracesQueryOptions,
} from "@/lib/parity/queries";
import { relativeTime } from "@/lib/relative-time";

/** G8 — the trace viewer: structured run events, replay and `/debug` instrumentation. */
export function TraceViewer() {
  const runs = useQuery(tracesQueryOptions());
  const [selected, setSelected] = useState<string | null>(null);
  const [runId, setRunId] = useState("");
  const [replayed, setReplayed] = useState<TraceRun | null>(null);
  const trace = useQuery({
    ...traceQueryOptions(selected ?? runId),
    enabled: Boolean(selected ?? runId),
  });
  const replay = useMutation({
    ...replayTraceMutationOptions(),
    onSuccess: (data) => setReplayed(data),
  });
  const shown = replayed ?? trace.data ?? null;

  return (
    <>
      <PageSection
        description="Recorded runs. Open one to see each structured event in order, or replay it from the audit trail and task ledger."
        title="Run traces"
      >
        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
          <Input
            aria-label="Run id"
            onChange={(event) => setRunId(event.target.value)}
            placeholder="Run id"
            value={runId}
          />
          <Button
            disabled={!runId.trim()}
            onClick={() => {
              setReplayed(null);
              setSelected(runId.trim());
              replay.mutate(runId.trim());
            }}
            size="sm"
          >
            <IconPlayerPlay />
            Replay run
          </Button>
        </div>
        {replay.error ? <ErrorState>{replay.error.message}</ErrorState> : null}
        {runs.isPending ? <LoadingState /> : null}
        {runs.data && runs.data.length === 0 ? (
          <PageEmpty>No recorded runs yet.</PageEmpty>
        ) : null}
        {runs.data && runs.data.length > 0 ? (
          <PageRows>
            {runs.data.map((run, index) => (
              <Fragment key={run.runId}>
                {index > 0 ? <Separator /> : null}
                <Item
                  render={
                    <button
                      className="w-full text-left"
                      onClick={() => {
                        setReplayed(null);
                        setSelected(run.runId);
                        setRunId(run.runId);
                      }}
                      type="button"
                    />
                  }
                  size="sm"
                >
                  <ItemContent>
                    <ItemTitle>{run.runId}</ItemTitle>
                    <ItemDescription>
                      {run.events} event{run.events === 1 ? "" : "s"}
                      {run.agentId ? ` · ${run.agentId}` : ""} ·{" "}
                      {relativeTime(run.lastAt)}
                    </ItemDescription>
                  </ItemContent>
                </Item>
              </Fragment>
            ))}
          </PageRows>
        ) : null}
      </PageSection>
      <PageSection
        description={
          shown
            ? `Source: ${shown.source} · ${shown.events.length} events`
            : "Pick a run above to inspect its events."
        }
        title="Timeline"
      >
        {trace.isFetching ? <LoadingState label="Loading trace…" /> : null}
        {trace.error && !replayed ? (
          <ErrorState>{trace.error.message}</ErrorState>
        ) : null}
        {shown && shown.events.length > 0 ? (
          <PageRows>
            {shown.events.map((event, index) => (
              <Fragment key={event.id}>
                {index > 0 ? <Separator /> : null}
                <Item size="sm">
                  <ItemContent>
                    <ItemTitle>
                      #{event.seq} {event.kind}
                    </ItemTitle>
                    <ItemDescription>
                      {relativeTime(event.at)} ·{" "}
                      {JSON.stringify(event.event).slice(0, 200)}
                    </ItemDescription>
                  </ItemContent>
                </Item>
              </Fragment>
            ))}
          </PageRows>
        ) : (
          <PageEmpty>No events to show.</PageEmpty>
        )}
      </PageSection>
    </>
  );
}
