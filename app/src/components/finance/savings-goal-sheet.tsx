import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { conversationLabel } from "@/lib/channels/label";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { createSavingsGoalMutationOptions } from "@/lib/finance/mutations";
import { queryClient } from "@/query-client";

/**
 * The savings-goal delegate sheet (F-08/F-09): the one action a spending
 * summary offers. It files a goal in the goals model — a `responsibilities`
 * row with the two fixed milestones — in the conversation the person picks,
 * because a goal is worked on by a Bot and needs somewhere to live.
 *
 * Drawn as a plain right-side overlay rather than `ui/sheet`: the sheet's
 * dialog primitive only draws through its portal, which drops it from the
 * panel's tree (and from the app's render tests). The panel renders this only
 * while open and unmounts it on close, so Escape is the one thing to wire.
 */
export function SavingsGoalSheet({
  onClose,
  onSaved,
  source,
}: {
  onClose: () => void;
  /** Called once the goal exists, so the screen can say where it went. */
  onSaved: () => void;
  /** The summary line the goal is inspired by — never the CSV. */
  source: string;
}) {
  const formId = useId();
  const bots = useQuery(agentListQueryOptions());
  const channels = useInfiniteQuery(channelListQueryOptions());
  const [channelId, setChannelId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [title, setTitle] = useState("");
  const selectedChannel = channels.data?.find(
    (channel) => channel.id === channelId,
  );
  const availableBots =
    bots.data?.filter((bot) => selectedChannel?.agentIds.includes(bot.id)) ??
    [];
  const offered = channels.data?.filter((channel) => channel.active) ?? [];
  const create = useMutation(createSavingsGoalMutationOptions(queryClient));
  return (
    <div className="fixed inset-0 z-50">
      <button
        aria-label="Close savings goal sheet"
        className="absolute inset-0 bg-black/10 supports-backdrop-filter:backdrop-blur-xs"
        onClick={onClose}
        type="button"
      />
      <section
        aria-labelledby={`${formId}-heading`}
        aria-modal="true"
        className="absolute inset-y-0 right-0 flex h-full w-full flex-col gap-4 border-l bg-popover bg-clip-padding text-popover-foreground text-sm shadow-lg sm:max-w-md"
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
        role="dialog"
      >
        <div className="flex flex-col gap-0.5 p-4">
          <h2
            className="font-heading text-base font-medium"
            id={`${formId}-heading`}
          >
            Save a savings goal
          </h2>
          <p className="text-muted-foreground text-sm">
            Adds a goal to the Finances category with two milestones: choose a
            savings target, and review spending each week. It is worked on in
            the conversation you pick.
          </p>
        </div>
        <form
          className="flex-1 overflow-y-auto px-4"
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate(
              { agentId, channelId, source, title },
              { onSuccess: onSaved },
            );
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={`${formId}-conversation`}>
                Conversation
              </FieldLabel>
              {/* Native selects: the sheet is an overlay and a native picker needs no portal. */}
              <select
                className="h-9 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm"
                id={`${formId}-conversation`}
                onChange={(event) => {
                  setChannelId(event.target.value);
                  setAgentId("");
                }}
                required
                value={channelId}
              >
                <option disabled value="">
                  Choose a conversation
                </option>
                {offered.map((channel) => (
                  <option key={channel.id} value={channel.id}>
                    {conversationLabel(channel)}
                  </option>
                ))}
              </select>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${formId}-bot`}>Bot</FieldLabel>
              <select
                className="h-9 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm"
                id={`${formId}-bot`}
                onChange={(event) => setAgentId(event.target.value)}
                required
                value={agentId}
              >
                <option disabled value="">
                  Choose a Bot
                </option>
                {availableBots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.name}
                  </option>
                ))}
              </select>
            </Field>
            {channels.hasNextPage && (
              <Button
                className="w-fit"
                onClick={() => channels.fetchNextPage()}
                size="sm"
                type="button"
                variant="outline"
              >
                Load more conversations
              </Button>
            )}
            {channels.error || bots.error ? (
              <p className="text-destructive text-sm" role="alert">
                {channels.error?.message ?? bots.error?.message}
              </p>
            ) : null}
            <Field>
              <FieldLabel htmlFor={`${formId}-title`}>Title</FieldLabel>
              <Input
                id={`${formId}-title`}
                maxLength={160}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Savings goal"
                value={title}
              />
            </Field>
            {create.error ? (
              <p className="text-destructive text-sm" role="alert">
                {create.error.message}
              </p>
            ) : null}
          </FieldGroup>
        </form>
        <div className="mt-auto flex flex-col gap-2 p-4">
          <Button onClick={onClose} size="sm" type="button" variant="outline">
            Cancel
          </Button>
          <Button
            disabled={create.isPending || !agentId || !channelId}
            form={formId}
            size="sm"
            type="submit"
          >
            {create.isPending ? "Saving…" : "Save savings goal"}
          </Button>
        </div>
      </section>
    </div>
  );
}
