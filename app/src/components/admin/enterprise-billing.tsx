import {
  IconChartBar,
  IconCrown,
  IconKey,
  IconShieldCheck,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { PageSection } from "@/components/layout/page-shell";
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
import { Switch } from "@/components/ui/switch";
import {
  createServiceAccountMutationOptions,
  grantTrialMutationOptions,
  setOrgPolicyMutationOptions,
  setSeatsMutationOptions,
  setServiceAccountEnabledMutationOptions,
  setSpendCapMutationOptions,
} from "@/lib/enterprise/mutations";
import {
  enterpriseBillingQueryOptions,
  orgControlsQueryOptions,
} from "@/lib/enterprise/queries";
import { queryClient } from "@/query-client";

/** Micro-dollars to a short dollars string, for the bars and the cap label. */
function dollars(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

/** A usage bar: spent against the cap, with the percentage as text for screen readers. */
function UsageBar({
  label,
  spentMicros,
  capMicros,
  usedPercent,
}: {
  label: string;
  spentMicros: number;
  capMicros: number | null;
  usedPercent: number | null;
}) {
  const percent = usedPercent ?? 0;
  return (
    <div className="mt-3 space-y-1">
      <div className="flex items-center justify-between text-sm">
        <span>{label}</span>
        <span className="text-muted-foreground tabular-nums">
          {dollars(spentMicros)}
          {capMicros === null ? " (uncapped)" : ` of ${dollars(capMicros)}`}
          {usedPercent !== null ? ` · ${percent}%` : ""}
        </span>
      </div>
      <div
        aria-label={`${label} usage`}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
      >
        <div
          className={
            percent >= 100 ? "h-full bg-destructive" : "h-full bg-primary"
          }
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

/**
 * G37/G38 admin sections: seats, spend caps, usage bars, trial grants, the upgrade surface, and
 * org controls (public-share restriction, team features, repo allowlist summary, service accounts).
 */
export function EnterpriseBillingSection() {
  const billing = useQuery(enterpriseBillingQueryOptions());
  const orgControls = useQuery(orgControlsQueryOptions());
  const setSeats = useMutation(setSeatsMutationOptions(queryClient));
  const setCap = useMutation(setSpendCapMutationOptions(queryClient));
  const grantTrial = useMutation(grantTrialMutationOptions(queryClient));
  const setPolicy = useMutation(setOrgPolicyMutationOptions(queryClient));
  const createAccount = useMutation(
    createServiceAccountMutationOptions(queryClient),
  );
  const toggleAccount = useMutation(
    setServiceAccountEnabledMutationOptions(queryClient),
  );
  const [seats, setSeatsInput] = useState("");
  const [capDollars, setCapDollars] = useState("");
  const [trialSeats, setTrialSeats] = useState("25");
  const [accountName, setAccountName] = useState("");
  const [issuedToken, setIssuedToken] = useState<string | null>(null);

  if (billing.isPending || orgControls.isPending) return null;
  if (billing.error || orgControls.error) {
    return (
      <PageSection title="Seats, spend and org controls">
        <p className="text-destructive text-sm" role="alert">
          Could not load seats and organization controls.
        </p>
      </PageSection>
    );
  }
  const data = billing.data;
  const controls = orgControls.data;
  if (!data || !controls) return null;

  return (
    <>
      <PageSection
        description="Seats cap how many people may use this deployment; spend caps bound model usage. Usage bars read the metering table, priced from model_prices."
        title="Seats and spend"
      >
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconChartBar />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>
              {data.org.seatsUsed} of {data.org.seats || "unlimited"} seats used
            </ItemTitle>
            <ItemDescription>
              {data.org.seatsRemaining > 0
                ? `${data.org.seatsRemaining} seats remaining.`
                : data.org.seats === 0
                  ? "No seat limit is set for the organization."
                  : "Every seat is in use. Upgrade to add more."}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Input
              aria-label="Organization seats"
              className="w-24"
              inputMode="numeric"
              onChange={(event) => setSeatsInput(event.target.value)}
              placeholder={String(data.org.seats)}
              value={seats}
            />
            <Button
              disabled={setSeats.isPending || !/^\d+$/.test(seats)}
              onClick={() =>
                setSeats.mutate(Number(seats), {
                  onSuccess: () => setSeatsInput(""),
                })
              }
              size="sm"
              type="button"
            >
              Set seats
            </Button>
          </ItemActions>
        </Item>
        <Separator />
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconCrown />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>Monthly spend cap</ItemTitle>
            <ItemDescription>
              {data.org.spendCapMicros === null
                ? "No cap: usage is uncapped."
                : `${dollars(data.org.spentMicros)} spent of ${dollars(data.org.spendCapMicros)}.`}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Input
              aria-label="Spend cap in dollars"
              className="w-28"
              inputMode="decimal"
              onChange={(event) => setCapDollars(event.target.value)}
              placeholder="dollars"
              value={capDollars}
            />
            <Button
              disabled={setCap.isPending}
              onClick={() => {
                const parsed = Number(capDollars);
                setCap.mutate(
                  capDollars.trim() === "" || !Number.isFinite(parsed)
                    ? null
                    : Math.max(0, Math.round(parsed * 1_000_000)),
                  { onSuccess: () => setCapDollars("") },
                );
              }}
              size="sm"
              type="button"
            >
              Set cap
            </Button>
          </ItemActions>
        </Item>
        <UsageBar
          capMicros={data.org.spendCapMicros}
          label="Organization usage this period"
          spentMicros={data.org.spentMicros}
          usedPercent={data.org.usedPercent}
        />
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Input
            aria-label="Trial seats"
            className="w-24"
            inputMode="numeric"
            onChange={(event) => setTrialSeats(event.target.value)}
            value={trialSeats}
          />
          <Button
            disabled={grantTrial.isPending || !/^\d+$/.test(trialSeats)}
            onClick={() =>
              grantTrial.mutate({
                seats: Number(trialSeats),
                spendLimitMicros: null,
                days: 14,
              })
            }
            size="sm"
            type="button"
            variant="outline"
          >
            Grant 14-day trial
          </Button>
          {data.org.trial ? (
            <span className="text-muted-foreground text-sm">
              Trial active until{" "}
              {new Date(data.org.trial.expiresAt).toLocaleDateString()}.
            </span>
          ) : null}
        </div>
        {data.upgrade.seatsShort > 0 || data.upgrade.spendExceeded ? (
          <p className="mt-3 text-sm" role="status">
            {data.upgrade.seatsShort > 0
              ? `You are ${data.upgrade.seatsShort} seat${data.upgrade.seatsShort === 1 ? "" : "s"} short of your team. `
              : ""}
            {data.upgrade.spendExceeded ? "The spend cap is reached. " : ""}
            Upgrade to {data.upgrade.nextTier} to raise the limits.
          </p>
        ) : null}
      </PageSection>

      <PageSection
        description="Public sharing, team features, the repository allowlist and service accounts. Every change is on the audit trail."
        title="Organization controls"
      >
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconShieldCheck />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>Restrict public sharing</ItemTitle>
            <ItemDescription>
              {controls.policy.publicShareRestricted
                ? "Public Bots are refused; everything stays private."
                : "People may publish a Bot publicly."}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-label="Restrict public sharing"
              checked={controls.policy.publicShareRestricted}
              disabled={setPolicy.isPending}
              onCheckedChange={(value) =>
                setPolicy.mutate({ key: "publicShareRestricted", value })
              }
            />
          </ItemActions>
        </Item>
        <Separator />
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconShieldCheck />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>Enterprise and team features</ItemTitle>
            <ItemDescription>
              {controls.policy.enterpriseTeamFeatures
                ? "Team Bots, shared apps and groups are available."
                : "Switched off: team and enterprise features are unavailable."}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-label="Enterprise and team features"
              checked={controls.policy.enterpriseTeamFeatures}
              disabled={setPolicy.isPending}
              onCheckedChange={(value) =>
                setPolicy.mutate({ key: "enterpriseTeamFeatures", value })
              }
            />
          </ItemActions>
        </Item>
        <Separator />
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconKey />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>Repository allowlist</ItemTitle>
            <ItemDescription>
              {controls.repoAllowlist.length === 0
                ? "No repositories are allowed. Add them on the SCM screen."
                : `${controls.repoAllowlist.length} allowlisted: ${controls.repoAllowlist
                    .slice(0, 4)
                    .map((row) => `${row.forge}:${row.pattern}`)
                    .join(
                      ", ",
                    )}${controls.repoAllowlist.length > 4 ? "…" : ""}`}
            </ItemDescription>
          </ItemContent>
        </Item>
      </PageSection>

      <PageSection
        description="Service accounts are non-human actors with a scoped bearer token. The token is shown once; only its hash is stored."
        title="Service accounts"
      >
        {controls.serviceAccounts.map((account) => (
          <Item key={account.id} size="sm">
            <ItemContent>
              <ItemTitle>{account.name}</ItemTitle>
              <ItemDescription>
                {account.scopes.join(", ")}
                {account.tokenPrefix ? ` · ${account.tokenPrefix}…` : ""}
                {account.lastUsedAt
                  ? ` · last used ${new Date(account.lastUsedAt).toLocaleDateString()}`
                  : " · never used"}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                aria-label={`Enable ${account.name}`}
                checked={account.enabled}
                disabled={toggleAccount.isPending}
                onCheckedChange={(enabled) =>
                  toggleAccount.mutate({ id: account.id, enabled })
                }
              />
            </ItemActions>
          </Item>
        ))}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input
            aria-label="Service account name"
            onChange={(event) => setAccountName(event.target.value)}
            placeholder="Service account name"
            value={accountName}
          />
          <Button
            disabled={
              createAccount.isPending || accountName.trim().length === 0
            }
            onClick={() =>
              createAccount.mutate(
                { name: accountName.trim(), scopes: ["read"] },
                {
                  onSuccess: (result) => {
                    setIssuedToken(result.token);
                    setAccountName("");
                  },
                },
              )
            }
            size="sm"
            type="button"
          >
            Create service account
          </Button>
        </div>
        {issuedToken ? (
          <p className="mt-2 break-all font-mono text-xs" role="status">
            Copy this token now; it will not be shown again: {issuedToken}
          </p>
        ) : null}
      </PageSection>
    </>
  );
}
