import { IconLock, IconShieldCheck, IconUser } from "@tabler/icons-react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { StaggerItem } from "@/components/layout/stagger";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { Switch } from "@/components/ui/switch";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { terminateMemberComputersMutationOptions } from "@/lib/enterprise/mutations";
import {
  erasePersonDataMutationOptions,
  setPersonAccessMutationOptions,
  setPersonRoleMutationOptions,
} from "@/lib/people/mutations";
import { type Person, peopleListQueryOptions } from "@/lib/people/queries";
import { queryClient } from "@/query-client";

export const Route = createFileRoute("/_authed/admin/people")({
  component: PeoplePage,
});

/** What each provider is called, since the id it registers under is not a name. */
const PROVIDER_NAMES: Record<string, string> = {
  google: "Google",
  microsoft: "Microsoft",
  okta: "Okta",
};

/**
 * The second line of a person's row: how they got here, and when they were last here.
 *
 * The address is the title, so this is everything else worth knowing at a glance while deciding
 * whether somebody should still have access.
 */
function describe(person: Person): string {
  const providers = person.providers
    .map((provider) => PROVIDER_NAMES[provider] ?? provider)
    .join(", ");
  const when = person.lastSignedInAt
    ? `last signed in ${new Date(person.lastSignedInAt).toLocaleDateString()}`
    : "never signed in";

  if (person.revoked)
    return `Access removed · ${providers || "no provider"} · ${when}`;
  if (person.configuredAdmin) {
    return `Administrator by configuration · ${when}`;
  }
  return `${providers || "no provider"} · ${when}`;
}

export function PeoplePage() {
  const [search, setSearch] = useState("");
  /*
   * Debounced, so typing a name is one request rather than one per keystroke against an aggregate
   * over every user in the deployment.
   */
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const people = useInfiniteQuery(peopleListQueryOptions(query));
  const rows = people.data?.pages.flatMap((page) => page.people) ?? [];
  const currentUser = useQuery(currentUserQueryOptions());
  const setRole = useMutation(setPersonRoleMutationOptions(queryClient));
  const setAccess = useMutation(setPersonAccessMutationOptions(queryClient));
  // Offboarding: stops this person's Bots' computers, keeping their disks. Access is unchanged.
  const terminate = useMutation(terminateMemberComputersMutationOptions());
  // Data-subject erasure: one dialog per person, confirm-by-email, optional account deletion.
  const erase = useMutation(erasePersonDataMutationOptions());
  const [erasing, setErasing] = useState<Person | null>(null);

  // The server refuses these too. Disabling them here is so the screen does not offer something it
  // knows will be refused, not so the rule is enforced in the browser.
  const failure = setRole.error ?? setAccess.error ?? terminate.error;

  return (
    <PageShell
      description="Everybody who has signed in. Administrators reach these screens; everybody else talks to Bots."
      title="People"
    >
      <PageSection
        description="An address named in INITIAL_ADMIN_EMAILS is an administrator whatever this screen says, so it cannot be changed here."
        title="Who is here"
      >
        {failure ? (
          <ErrorState className="mt-4">{failure.message}</ErrorState>
        ) : null}
        {terminate.data ? (
          <p className="mt-4 text-muted-foreground text-sm" role="status">
            Stopped {terminate.data.stopped.length}{" "}
            {terminate.data.stopped.length === 1 ? "computer" : "computers"}
            {terminate.data.failed.length > 0
              ? `; ${terminate.data.failed.length} could not be stopped`
              : ""}
            . Their disks are kept.
          </p>
        ) : null}
        {/*
          Server-side search. Filtering what already arrived would only search the first page, which
          is the opposite of what somebody looking for a colleague needs.
        */}
        <Input
          aria-label="Search people"
          className="mt-4"
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search by name or address"
          value={search}
        />

        {people.isPending ? (
          <LoadingState className="mt-4" label="Loading people…" />
        ) : people.error ? (
          <ErrorState className="mt-4">Could not load people.</ErrorState>
        ) : rows.length === 0 ? (
          <PageEmpty>
            {query
              ? `Nobody here matches "${query}".`
              : "Nobody has signed in yet. People appear here once they do."}
          </PageEmpty>
        ) : (
          <PageRows>
            {rows.map((person, index) => {
              const isSelf = person.id === currentUser.data?.id;
              const busy = setRole.isPending || setAccess.isPending;

              return (
                <StaggerItem index={index} key={person.id}>
                  <Item size="sm">
                    <ItemMedia variant="icon">
                      {person.revoked ? (
                        <IconLock />
                      ) : person.role === "admin" ? (
                        <IconShieldCheck />
                      ) : (
                        <IconUser />
                      )}
                    </ItemMedia>
                    <ItemContent>
                      <ItemTitle>{person.name ?? person.email}</ItemTitle>
                      <ItemDescription>
                        {person.name ? `${person.email} · ` : ""}
                        {describe(person)}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      {/*
                       * Removing access is the louder decision, so it is a button rather than a
                       * second switch: two switches on one row invites somebody to flip the wrong
                       * one, and these two do very different things.
                       */}
                      <Button
                        disabled={terminate.isPending}
                        onClick={() => terminate.mutate(person.id)}
                        size="sm"
                        variant="outline"
                      >
                        Stop computers
                      </Button>
                      <Button
                        disabled={isSelf || person.configuredAdmin}
                        onClick={() => setErasing(person)}
                        size="sm"
                        variant="outline"
                      >
                        Erase data…
                      </Button>
                      <Button
                        disabled={busy || isSelf || person.configuredAdmin}
                        onClick={() =>
                          setAccess.mutate({
                            userId: person.id,
                            revoked: !person.revoked,
                          })
                        }
                        size="sm"
                        variant={person.revoked ? "outline" : "destructive"}
                      >
                        {person.revoked ? "Restore" : "Remove"}
                      </Button>
                      <Switch
                        aria-label={`Administrator: ${person.email}`}
                        checked={person.role === "admin"}
                        disabled={busy || person.configuredAdmin || isSelf}
                        onCheckedChange={(checked) =>
                          setRole.mutate({
                            userId: person.id,
                            role: checked ? "admin" : "user",
                          })
                        }
                      />
                    </ItemActions>
                  </Item>
                  {index !== rows.length - 1 && <Separator />}
                </StaggerItem>
              );
            })}
          </PageRows>
        )}

        {/*
          Only when there is one. A button that says there is more when there is not is worse than
          no button, and this list ends for most deployments on the first page.
        */}
        {people.hasNextPage ? (
          <Button
            className="mt-4"
            disabled={people.isFetchingNextPage}
            onClick={() => people.fetchNextPage()}
            size="sm"
            variant="outline"
          >
            {people.isFetchingNextPage ? "Loading…" : "Show more"}
          </Button>
        ) : null}
      </PageSection>
      {erasing ? (
        <DsrEraseDialog
          onClose={() => {
            erase.reset();
            setErasing(null);
          }}
          onErase={(includeAccount, confirmEmail) =>
            erase.mutate(
              { userId: erasing.id, confirmEmail, includeAccount },
              { onSuccess: () => setErasing(null) },
            )
          }
          person={erasing}
          pending={erase.isPending}
          error={erase.error?.message}
          result={erase.data}
        />
      ) : null}
    </PageShell>
  );
}

/**
 * Data-subject erasure for one person. The address has to be typed exactly, and the
 * `includeAccount` switch is off by default: deleting the user row and everything that cascades
 * from it is the louder decision, so it is opted into explicitly with its own warning.
 */
export function DsrEraseDialog({
  person,
  pending,
  error,
  result,
  onErase,
  onClose,
}: {
  person: Person;
  pending: boolean;
  error?: string;
  result?: { accountRemoved: boolean; erased: Record<string, number> };
  onErase: (includeAccount: boolean, confirmEmail: string) => void;
  onClose: () => void;
}) {
  const [confirmEmail, setConfirmEmail] = useState("");
  const [includeAccount, setIncludeAccount] = useState(false);
  const matches =
    confirmEmail.trim().toLowerCase() === person.email.trim().toLowerCase();
  return (
    <Dialog onOpenChange={(open) => (open ? undefined : onClose())} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Erase {person.email}'s data</DialogTitle>
        </DialogHeader>
        <DialogBody className="mt-4 space-y-4 overflow-y-auto">
          {result ? (
            <p className="text-sm" role="status">
              Erased {person.email}
              {result.accountRemoved
                ? " and deleted their account."
                : ". Their account was kept."}{" "}
              The audit trail was kept.
            </p>
          ) : (
            <>
              <p className="text-muted-foreground text-sm">
                Deletes the rows this person owns (their Bots' data, memories,
                channels and settings). The audit trail is never deleted. This
                cannot be undone.
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="dsr-confirm-email">
                  Type their address to confirm
                </Label>
                <Input
                  autoComplete="off"
                  id="dsr-confirm-email"
                  onChange={(event) => setConfirmEmail(event.target.value)}
                  placeholder={person.email}
                  value={confirmEmail}
                />
              </div>
              <div className="flex items-start justify-between gap-4 rounded-md border border-destructive/40 p-3">
                <div className="space-y-1">
                  <Label htmlFor="dsr-include-account">
                    Also delete their account (includeAccount)
                  </Label>
                  <p className="text-destructive text-xs">
                    Warning: this deletes the user row and everything that
                    cascades from it, including every sign-in, session and
                    remaining owned row. Their address is deny-listed so a live
                    cookie cannot recreate data. Only the audit trail is kept.
                    Leave this off to delete owned rows only and keep the
                    account.
                  </p>
                </div>
                <Switch
                  checked={includeAccount}
                  id="dsr-include-account"
                  onCheckedChange={setIncludeAccount}
                />
              </div>
              {error ? (
                <p className="text-destructive text-sm" role="alert">
                  {error}
                </p>
              ) : null}
            </>
          )}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button onClick={onClose} size="sm" type="button" variant="outline">
            {result ? "Close" : "Cancel"}
          </Button>
          {result ? null : (
            <Button
              disabled={!matches || pending}
              onClick={() => onErase(includeAccount, confirmEmail.trim())}
              size="sm"
              type="button"
              variant="destructive"
            >
              {pending
                ? "Erasing…"
                : includeAccount
                  ? "Erase data and delete account"
                  : "Erase data"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
