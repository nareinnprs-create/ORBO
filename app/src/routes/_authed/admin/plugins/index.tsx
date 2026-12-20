import {
  IconBrandGmail,
  IconBrandGoogleDrive,
  IconBrandNotion,
  IconCalendar,
  IconChevronRight,
  IconPlug,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as React from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { RowMark } from "@/components/layout/row-mark";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import {
  type JobRole,
  marketplaceQueryOptions,
} from "@/lib/plugins/marketplace";
import {
  type CatalogueItem,
  connectionsQueryOptions,
  type PluginServer,
  personalConnections,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";

/**
 * What this deployment can reach, as one list per state.
 *
 * This screen used to be three tabs: a catalogue of what could be added, a second tab for what had
 * been, and skills. Answering one question about one vendor — is Drive available, and what can it
 * do — meant visiting two of them, and the third was a different kind of thing altogether. Two
 * lists say the same thing in one read: what is connected, and what else there is.
 *
 * Every row goes to that vendor's own page, because what a connector needs configured is not the
 * same from one vendor to the next. A token, an OAuth client, an instance hostname, and a grant per
 * tool per Bot do not fit on a row, and the previous screen's attempt to fit them made a page that
 * scrolled sideways.
 */
export const Route = createFileRoute("/_authed/admin/plugins/")({
  component: RouteComponent,
});

/**
 * A vendor's own mark where there is one, and a plug where there is not.
 *
 * The fallback covers a server an administrator added by URL, which has no catalogue entry and so no
 * mark of its own — and it would cover a catalogue vendor Tabler ships no brand for. Drive, Gmail,
 * Calendar and Notion are the vendors in the catalogue, and Tabler has a mark for each.
 */
const MARKS: Record<string, React.ComponentType<{ className?: string }>> = {
  "google-drive": IconBrandGoogleDrive,
  gmail: IconBrandGmail,
  calendar: IconCalendar,
  notion: IconBrandNotion,
};

const markFor = (key: string) => MARKS[key] ?? IconPlug;

/**
 * What a connected row says on the right.
 *
 * The current answer rather than the field's name, which is what the layout skill asks of a summary:
 * "4 tools · 2 Bots" tells an administrator where this vendor stands, and "Tools" would not.
 *
 * A vendor reached as the person asking is a special case worth its own words. It can be fully
 * configured — client registered, tools listed — and still answer nothing, because the thing that
 * reads anything is a grant belonging to whoever is asking. "Not connected" is about you, not about
 * the deployment.
 */
function summaryFor(
  server: PluginServer,
  /**
   * The vendor's auth kind, from the catalogue rather than the server record.
   *
   * A server row says what this deployment has stored; whose credential reaches it is a fact about
   * the vendor. Undefined for a server added by URL, which has no catalogue entry and is therefore
   * never reached as a person.
   */
  auth: CatalogueItem["auth"] | undefined,
  youConnected: boolean,
): string {
  if (auth === "user-oauth" && !youConnected) return "Not connected";
  if (server.tools.length === 0) return "No tools yet";

  const bots = new Set(server.tools.flatMap((tool) => tool.grantedTo)).size;
  const tools = `${server.tools.length} ${server.tools.length === 1 ? "tool" : "tools"}`;
  if (bots === 0) return `${tools} · no Bots`;
  return `${tools} · ${bots} ${bots === 1 ? "Bot" : "Bots"}`;
}

/** The marketplace shelf (G23): pick a role, see its recommended connectors and starter prompts. */
function RolePacksSection({
  catalogue,
  added,
}: {
  catalogue: CatalogueItem[];
  added: ReadonlySet<string>;
}) {
  const marketplace = useQuery(marketplaceQueryOptions());
  const [role, setRole] = React.useState<JobRole | null>(null);
  const packs = marketplace.data?.roles ?? [];
  const chosen = packs.find((pack) => pack.role === role) ?? null;
  const byKey = new Map(catalogue.map((entry) => [entry.key, entry]));
  if (packs.length === 0) return null;
  return (
    <PageSection
      description="Pick a role to see the connectors recommended for it and starter prompts you can send as-is."
      title="Starter packs by role"
    >
      <div className="flex flex-wrap gap-2">
        {packs.map((pack) => (
          <Button
            aria-pressed={role === pack.role}
            key={pack.role}
            onClick={() => setRole(role === pack.role ? null : pack.role)}
            size="sm"
            type="button"
            variant={role === pack.role ? "default" : "outline"}
          >
            {pack.label}
          </Button>
        ))}
      </div>
      {chosen ? (
        <div className="mt-4 flex flex-col gap-4">
          <p className="text-muted-foreground text-sm">{chosen.summary}</p>
          <div>
            <p className="mb-2 font-medium text-sm">Recommended connectors</p>
            <PageRows>
              {chosen.recommended.map((key) => {
                const entry = byKey.get(key);
                if (!entry) return null;
                const isAdded = added.has(key);
                return (
                  <Item
                    key={key}
                    render={<Link params={{ key }} to="/admin/plugins/$key" />}
                    size="sm"
                  >
                    <RowMark>
                      <IconPlug className="size-4" />
                    </RowMark>
                    <ItemContent>
                      <ItemTitle>{entry.title}</ItemTitle>
                      <ItemDescription>{entry.summary}</ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <span className="text-muted-foreground text-xs">
                        {isAdded ? "Connected" : "Not added"}
                      </span>
                      <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    </ItemActions>
                  </Item>
                );
              })}
            </PageRows>
          </div>
          <div>
            <p className="mb-2 font-medium text-sm">Starter prompts</p>
            <ul className="flex flex-col gap-2">
              {chosen.starterPrompts.map((prompt) => (
                <li
                  className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
                  key={prompt}
                >
                  {prompt}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </PageSection>
  );
}

function RouteComponent() {
  const plugins = useQuery(pluginsPageQueryOptions());
  const connections = useQuery(connectionsQueryOptions());

  /*
   * PERSONAL ONLY: a Shared app's connection is the deployment's standing account, not something
   * the signed-in admin connected themselves. Reading it into this set would mark that row "you
   * connected" on a deployment-wide list where nobody connected anything personally.
   */
  const connected = new Set(
    personalConnections(connections.data?.connections ?? []).map(
      (row) => row.serverId,
    ),
  );
  const added = new Set((plugins.data?.servers ?? []).map((s) => s.id));
  const explore = (plugins.data?.catalogue ?? []).filter(
    (entry) => !added.has(entry.key),
  );
  /** Keyed by catalogue key, which is also the server id, so a row can ask how it is reached. */
  const authByKey = new Map(
    (plugins.data?.catalogue ?? []).map((entry) => [entry.key, entry.auth]),
  );

  return (
    <PageShell
      description="What this deployment can reach, and which Bots may reach it. Adding a plugin is account-wide; which Bots hold its tools is decided on its own page."
      title="Plugins"
    >
      {/* Pending, error, empty, rows — pending first, so no sentence asserts anything mid-fetch. */}
      {plugins.isPending ? null : plugins.error ? (
        <p className="mt-12 text-destructive text-sm" role="alert">
          Plugins could not be loaded.
        </p>
      ) : (
        <>
          <PageSection
            description="Added for the whole deployment. Open one to set what it needs and which Bots hold its tools."
            title="Connected"
          >
            {plugins.data?.servers.length === 0 ? (
              <PageEmpty>
                Nothing connected yet. Everything available is below.
              </PageEmpty>
            ) : (
              <PageRows>
                {plugins.data?.servers.map((server, index) => {
                  const Mark = markFor(server.id);
                  return (
                    <React.Fragment key={server.id}>
                      {/*
                       * A real link with no children. `useRender` merges props, and children passed
                       * here replace the row's own — the media, content and actions all vanish and
                       * the row draws empty. Its accessible name comes from the title inside it.
                       */}
                      <Item
                        data-testid={`plugin-${server.id}`}
                        render={
                          <Link
                            params={{ key: server.id }}
                            to="/admin/plugins/$key"
                          />
                        }
                        size="sm"
                      >
                        <RowMark>
                          <Mark className="size-4" />
                        </RowMark>
                        <ItemContent>
                          <ItemTitle>{server.title}</ItemTitle>
                          {/*
                           * The vendor's last failure takes the description's place when there is
                           * one. A server with no tools and no explanation reads as a server that
                           * offers nothing, which sends somebody looking in the wrong place.
                           */}
                          <ItemDescription
                            className={
                              server.lastError ? "text-destructive" : undefined
                            }
                          >
                            {server.lastError ?? server.summary}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <span className="text-muted-foreground text-xs">
                            {summaryFor(
                              server,
                              authByKey.get(server.id),
                              connected.has(server.id),
                            )}
                          </span>
                          <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
                        </ItemActions>
                      </Item>
                      {index !== (plugins.data?.servers.length ?? 0) - 1 && (
                        <Separator />
                      )}
                    </React.Fragment>
                  );
                })}
              </PageRows>
            )}
          </PageSection>

          <RolePacksSection
            added={added}
            catalogue={plugins.data?.catalogue ?? []}
          />

          <PageSection
            description="Reviewed, first-party servers this build will talk to. Open one to add it."
            title="Explore plugins"
          >
            {explore.length === 0 ? (
              <PageEmpty>Everything in the catalogue is connected.</PageEmpty>
            ) : (
              <PageRows>
                {explore.map((entry: CatalogueItem, index) => {
                  const Mark = markFor(entry.key);
                  return (
                    <React.Fragment key={entry.key}>
                      <Item
                        data-testid={`plugin-${entry.key}`}
                        render={
                          <Link
                            params={{ key: entry.key }}
                            to="/admin/plugins/$key"
                          />
                        }
                        size="sm"
                      >
                        <RowMark>
                          <Mark className="size-4" />
                        </RowMark>
                        <ItemContent>
                          <ItemTitle>{entry.title}</ItemTitle>
                          <ItemDescription>{entry.summary}</ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <span className="text-muted-foreground text-xs">
                            Not added
                          </span>
                          <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
                        </ItemActions>
                      </Item>
                      {index !== explore.length - 1 && <Separator />}
                    </React.Fragment>
                  );
                })}
              </PageRows>
            )}
          </PageSection>

          <PageSection
            description="A directory this deployment has not reviewed, reached through Composio."
            title="More apps"
          >
            <PageRows>
              {/*
               * The row states the setting rather than hiding the feature. A deployment with no
               * Composio key still says that Composio is a thing this build can do and names the
               * variable that turns it on — a section that simply vanished would leave an
               * administrator with nothing to search for, and nothing to tell them the handful of
               * connectors above is not the whole story.
               */}
              {plugins.data?.composioConfigured ? (
                <Item
                  data-testid="plugin-composio"
                  render={<Link to="/admin/plugins/composio" />}
                  size="sm"
                >
                  <RowMark>
                    <IconPlug className="size-4" />
                  </RowMark>
                  <ItemContent>
                    <ItemTitle>Browse Composio</ItemTitle>
                    <ItemDescription>
                      A few hundred apps, reached as whoever is asking. Each
                      person connects their own account.
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
                  </ItemActions>
                </Item>
              ) : (
                /* No chevron and no link: the row goes nowhere, because there is nowhere to go
                   until the key is set. */
                <Item data-testid="plugin-composio" size="sm">
                  <RowMark>
                    <IconPlug className="size-4" />
                  </RowMark>
                  <ItemContent>
                    <ItemTitle>Composio</ItemTitle>
                    <ItemDescription>
                      Add your Composio key to enable a catalogue of tools. Set
                      COMPOSIO_API_KEY on this deployment.
                    </ItemDescription>
                  </ItemContent>
                </Item>
              )}
            </PageRows>
          </PageSection>
        </>
      )}
    </PageShell>
  );
}
