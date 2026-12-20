import { IconSend, IconUsersGroup } from "@tabler/icons-react";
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
  messageSubagentMutationOptions,
  spawnSubagentMutationOptions,
} from "@/lib/parity/mutations";
import { subagentsQueryOptions } from "@/lib/parity/queries";
import { relativeTime } from "@/lib/relative-time";
import { queryClient } from "@/query-client";

/** G2 — parallel subagents with messaging and a delegation budget. */
export function SubagentsPanel() {
  const subagents = useQuery(subagentsQueryOptions());
  const [agentId, setAgentId] = useState("");
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [messageFor, setMessageFor] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const spawn = useMutation(spawnSubagentMutationOptions(queryClient));
  const send = useMutation(messageSubagentMutationOptions(queryClient));

  return (
    <PageSection
      description="Delegate work to child agents running in parallel, each with its own transcript and budget."
      title="Subagents"
    >
      <div className="mt-4 grid gap-2 sm:grid-cols-3">
        <Input
          aria-label="Subagent agent id"
          onChange={(event) => setAgentId(event.target.value)}
          placeholder="Agent id"
          value={agentId}
        />
        <Input
          aria-label="Subagent title"
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Title"
          value={title}
        />
        <Input
          aria-label="Subagent instruction"
          onChange={(event) => setInstruction(event.target.value)}
          placeholder="Instruction (optional)"
          value={instruction}
        />
      </div>
      <Button
        className="mt-2"
        disabled={spawn.isPending || !agentId.trim() || !title.trim()}
        onClick={() =>
          spawn.mutate({
            agentId: agentId.trim(),
            title: title.trim(),
            ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
          })
        }
        size="sm"
      >
        <IconUsersGroup />
        Spawn subagent
      </Button>
      {spawn.error ? <ErrorState>{spawn.error.message}</ErrorState> : null}
      {subagents.isPending ? <LoadingState /> : null}
      {subagents.data && subagents.data.length === 0 ? (
        <PageEmpty>No subagents yet.</PageEmpty>
      ) : null}
      {subagents.data && subagents.data.length > 0 ? (
        <PageRows>
          {subagents.data.map((subagent, index) => (
            <Fragment key={subagent.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemMedia>
                  <span
                    aria-hidden="true"
                    className={
                      subagent.status === "running"
                        ? "size-1.5 animate-pulse rounded-full bg-diya-rich-teal"
                        : "size-1.5 rounded-full bg-muted-foreground/40"
                    }
                  />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{subagent.title}</ItemTitle>
                  <ItemDescription>
                    {subagent.agentId} · {subagent.status} · budget{" "}
                    {subagent.budget}
                    {subagent.result
                      ? ` · ${subagent.result.slice(0, 80)}`
                      : ""}{" "}
                    · {relativeTime(subagent.createdAt)}
                  </ItemDescription>
                  {messageFor === subagent.id ? (
                    <div className="mt-2 flex gap-2">
                      <Input
                        aria-label="Message subagent"
                        onChange={(event) => setMessage(event.target.value)}
                        placeholder="Message this subagent"
                        value={message}
                      />
                      <Button
                        disabled={send.isPending || !message.trim()}
                        onClick={() =>
                          send.mutate(
                            { id: subagent.id, text: message.trim() },
                            {
                              onSuccess: () => {
                                setMessage("");
                                setMessageFor(null);
                              },
                            },
                          )
                        }
                        size="sm"
                      >
                        <IconSend />
                        Send
                      </Button>
                    </div>
                  ) : null}
                </ItemContent>
                <ItemActions>
                  <Button
                    onClick={() => {
                      setMessageFor(subagent.id);
                      setMessage("");
                    }}
                    size="sm"
                    variant="ghost"
                  >
                    Message
                  </Button>
                </ItemActions>
              </Item>
            </Fragment>
          ))}
        </PageRows>
      ) : null}
      {send.error ? <ErrorState>{send.error.message}</ErrorState> : null}
    </PageSection>
  );
}
