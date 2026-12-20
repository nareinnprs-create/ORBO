import { useMutation, useQuery } from "@tanstack/react-query";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Switch } from "@/components/ui/switch";
import {
  type MemoryPreferences,
  memoryPreferencesQueryOptions,
  saveMemoryPreferencesMutationOptions,
} from "@/lib/memory";
import { queryClient } from "@/query-client";

const RETENTION_CHOICES: {
  label: string;
  value: MemoryPreferences["retentionDays"];
}[] = [
  { label: "Keep forever", value: null },
  { label: "30 days", value: 30 },
  { label: "90 days", value: 90 },
  { label: "180 days", value: 180 },
  { label: "1 year", value: 365 },
];

/**
 * G17: what the person controls about memory. Learning off stops mining and Bot-formed memories
 * at the store; the retention choice re-dates every row and the sweep reclaims what falls past it.
 */
export function MemoryControls() {
  const prefs = useQuery(memoryPreferencesQueryOptions());
  const save = useMutation(saveMemoryPreferencesMutationOptions(queryClient));
  if (prefs.isPending) return null;
  if (prefs.error)
    return (
      <PageSection title="Memory controls">
        <p role="alert" className="mt-4 text-destructive text-sm">
          {prefs.error.message}
        </p>
      </PageSection>
    );
  const current = prefs.data;
  return (
    <PageSection
      description="Learning lets your Bots and connected sources add memories for you to review. Retention forgets memories older than the window you choose."
      title="Memory controls"
    >
      <PageRows>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>Let Bots learn new memories</ItemTitle>
            <ItemDescription>
              Off stops conversation mining and memories a Bot forms; facts you
              add yourself still save.
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-label="Let Bots learn new memories"
              checked={current.learningEnabled}
              disabled={save.isPending}
              onCheckedChange={(learningEnabled) =>
                save.mutate({ learningEnabled })
              }
            />
          </ItemActions>
        </Item>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>Keep memories for</ItemTitle>
            <ItemDescription>
              Memories older than this are hidden at once and removed on the
              next sweep.
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <fieldset
              className="flex flex-wrap gap-1 border-0 p-0"
              aria-label="Memory retention"
            >
              {RETENTION_CHOICES.map((choice) => (
                <Button
                  key={choice.label}
                  disabled={save.isPending}
                  onClick={() => save.mutate({ retentionDays: choice.value })}
                  size="sm"
                  variant={
                    current.retentionDays === choice.value
                      ? "default"
                      : "outline"
                  }
                >
                  {choice.label}
                </Button>
              ))}
            </fieldset>
          </ItemActions>
        </Item>
      </PageRows>
      {save.error ? (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {save.error.message}
        </p>
      ) : null}
    </PageSection>
  );
}
