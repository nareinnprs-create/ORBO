import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import {
  personalContextQueryOptions,
  workspaceContextQueryOptions,
} from "@/lib/memory";
import {
  saveUserPreferencesMutationOptions,
  useUserPreferences,
} from "@/lib/settings/message-list";
import { queryClient } from "@/query-client";

const TONES = [
  { label: "Bot decides", value: null },
  { label: "Concise", value: "concise" },
  { label: "Friendly", value: "friendly" },
  { label: "Detailed", value: "detailed" },
  { label: "Formal", value: "formal" },
] as const;

/**
 * G15: one profile, read by every Bot. The rows show what the Bots see — name, avatar, tone, and
 * how many memories, connected accounts, saved passwords and notifications settings exist — and
 * link to where each of those is managed. Never a password or a token.
 */
export function PersonalContextSection() {
  const context = useQuery(personalContextQueryOptions());
  const preferences = useUserPreferences();
  const workspace = useQuery(workspaceContextQueryOptions());
  const saveTone = useMutation(
    saveUserPreferencesMutationOptions(queryClient, preferences.userId),
  );
  if (context.isPending) return null;
  if (context.error)
    return (
      <PageSection title="Personal context">
        <p role="alert" className="mt-4 text-destructive text-sm">
          {context.error.message}
        </p>
      </PageSection>
    );
  const profile = context.data;
  const tone = preferences.data?.profile?.tone ?? profile.tone ?? null;
  // The tone rides in the user's preferences beside message-list emphasis, on the same route.
  const setTone = (value: (typeof TONES)[number]["value"]) =>
    saveTone.mutate({ profile: { tone: value } });
  return (
    <PageSection
      description="One profile every Bot reads: your name and avatar, how you like to be written to, and what your Bots can reach for you."
      title="Personal context"
    >
      <PageRows>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>{profile.name ?? "Your account"}</ItemTitle>
            <ItemDescription>
              {profile.avatarUrl
                ? "Avatar set on your account."
                : "No avatar set on your account."}{" "}
              Change these in your account settings.
            </ItemDescription>
          </ItemContent>
        </Item>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>How your Bots write to you</ItemTitle>
            <ItemDescription>
              Applied to every Bot beside its own role. Where they conflict, the
              role decides what a Bot does and this decides how it says it.
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <fieldset
              className="flex flex-wrap gap-1 border-0 p-0"
              aria-label="Writing tone"
            >
              {TONES.map((option) => (
                <Button
                  key={option.label}
                  disabled={saveTone.isPending}
                  onClick={() => setTone(option.value)}
                  size="sm"
                  variant={tone === option.value ? "default" : "outline"}
                >
                  {option.label}
                </Button>
              ))}
            </fieldset>
          </ItemActions>
        </Item>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>What your Bots can use</ItemTitle>
            <ItemDescription>
              {profile.memories} memories · {profile.connectedAccounts}{" "}
              connected accounts · {profile.savedPasswords} saved passwords ·{" "}
              {profile.notifications} notifications
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <span className="flex flex-wrap gap-2 text-xs">
              <Link className="underline" to="/settings/memory">
                Memory
              </Link>
              <Link className="underline" to="/settings/connected-accounts">
                Connected accounts
              </Link>
              <Link className="underline" to="/settings/passwords">
                Passwords
              </Link>
            </span>
          </ItemActions>
        </Item>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>Session awareness</ItemTitle>
            <ItemDescription>
              {workspace.data?.active
                ? `Your desktop last reported you in ${workspace.data.active.app}${workspace.data.active.title ? ` — ${workspace.data.active.title}` : ""} at ${new Date(workspace.data.reportedAt).toLocaleString()}.`
                : workspace.data
                  ? `Your desktop reported ${workspace.data.platform} at ${new Date(workspace.data.reportedAt).toLocaleString()}, with no active app shared.`
                  : "No desktop report yet. The ORBO desktop app shares the app and window you are in so your Bots can fit what they say to it."}
            </ItemDescription>
          </ItemContent>
        </Item>
      </PageRows>
      {saveTone.error ? (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {saveTone.error.message}
        </p>
      ) : null}
    </PageSection>
  );
}
