import { IconBinary } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { Badge } from "@/components/gallery/frame";
import {
  PageEmpty,
  PageRows,
  PageSection,
} from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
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
import { Switch } from "@/components/ui/switch";
import type { AgentProfile } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  evidenceBundleQueryOptions,
  evidenceBundlesQueryOptions,
} from "@/lib/components/queries";
import { setPluginGrantMutationOptions } from "@/lib/plugins/mutations";
import {
  type PluginTool,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";
import { readToolName } from "@/lib/plugins/tool-name";
import { queryClient } from "@/query-client";

/** The server id REA's catalogue entry is filed under, and the prefix of every tool ref it grants. */
const SERVER_ID = "rea";

/**
 * The families REA's own documentation calls read-safe. Shown so an administrator can see at a
 * glance which groups only look; every tool is still granted and gated as a write.
 */
const READ_SAFE = new Set([
  "session",
  "native",
  "artifact",
  "application",
  "enhanced",
]);

/** Family prefix → the words a person reads. Unknown prefixes label themselves. */
const FAMILY_LABELS: Record<string, string> = {
  session: "Sessions",
  native: "Native binaries",
  artifact: "Artifacts",
  application: "Applications",
  enhanced: "Enhanced analysis",
  frida: "Frida injection",
  adb: "Devices",
  browser: "Browser control",
  electron: "Electron",
  javascript: "JavaScript runtime",
};

/** `session_open` → `session`: the family is the prefix before the underscore. */
function familyOf(toolName: string): string {
  return toolName.split("_")[0] ?? toolName;
}

function familyLabel(family: string): string {
  return (
    FAMILY_LABELS[family] ?? family.charAt(0).toUpperCase() + family.slice(1)
  );
}

/**
 * The reverse-engineering tools, grouped by REA's own tool families.
 *
 * Grants on an MCP tool are an administrator's decision — the server refuses anybody else — so an
 * administrator gets the switches and everybody else reads the same list without them. What is
 * granted is what the runtime offers; what a call may DO is still decided by the Bot's approval
 * rules, which is the note under the section.
 */
export function ReaSections({ agent }: { agent: AgentProfile }) {
  const agentId = agent.id;
  const me = useQuery(currentUserQueryOptions());
  const admin = me.data?.role === "admin";
  const page = useQuery(pluginsPageQueryOptions());
  const grant = useMutation(setPluginGrantMutationOptions(queryClient));

  const server = page.data?.servers.find((row) => row.id === SERVER_ID);
  const tools = server?.tools ?? [];
  const groups = new Map<string, PluginTool[]>();
  for (const tool of tools) {
    const family = familyOf(tool.name);
    groups.set(family, [...(groups.get(family) ?? []), tool]);
  }
  // Read-safe families first, then the rest, then anything unlabelled — the order an
  // administrator reads the risk in.
  const families = [...groups.keys()].sort((left, right) => {
    if (READ_SAFE.has(left) !== READ_SAFE.has(right)) {
      return READ_SAFE.has(left) ? -1 : 1;
    }
    return left.localeCompare(right);
  });

  return (
    <PageSection
      title="Reverse-engineering tools"
      description="Reads over binaries and installed apps: pseudocode, ASAR/JS analysis, version diffs and evidence bundles. Being granted a tool decides whether it is offered; every call still goes through this Bot's approval rules."
    >
      {grant.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {grant.error.message}
        </p>
      ) : null}
      {page.isPending ? (
        <LoadingState label="Reading the REA catalogue…" />
      ) : page.error ? (
        <ErrorState>The REA tools could not be loaded.</ErrorState>
      ) : !server ? (
        <PageEmpty>
          The REA server has not been added to this deployment yet. An
          administrator adds it from the Plugins screens.
        </PageEmpty>
      ) : tools.length === 0 ? (
        <PageEmpty>
          The REA server is added but advertises no tools. Check that it is
          running, then refresh it from the Plugins screens.
        </PageEmpty>
      ) : (
        <>
          {!admin ? (
            <p className="mt-4 text-muted-foreground text-sm">
              Grants are decided by an administrator, so this list is read-only.
            </p>
          ) : null}
          {families.map((family) => {
            const familyTools = groups.get(family) ?? [];
            return (
              <Fragment key={family}>
                <h3 className="mt-8 flex items-center gap-2 font-semibold text-sm">
                  {familyLabel(family)}
                  {READ_SAFE.has(family) ? (
                    <Badge tone="neutral">read-safe</Badge>
                  ) : null}
                </h3>
                <PageRows>
                  {familyTools.map((tool, index) => {
                    const granted = tool.grantedTo.includes(agentId);
                    return (
                      <Fragment key={tool.ref}>
                        {index > 0 ? <Separator /> : null}
                        <Item size="sm">
                          <ItemMedia variant="icon">
                            <IconBinary />
                          </ItemMedia>
                          <ItemContent>
                            <ItemTitle>
                              {readToolName(tool.name).label}
                            </ItemTitle>
                            <ItemDescription>
                              {tool.description}
                            </ItemDescription>
                          </ItemContent>
                          <ItemActions>
                            <Badge tone="caution">{tool.effect}</Badge>
                            {admin ? (
                              <Switch
                                aria-label={tool.name}
                                checked={granted}
                                disabled={grant.isPending}
                                onCheckedChange={(value) =>
                                  grant.mutate({
                                    agentId,
                                    granted: value,
                                    kind: "mcp",
                                    ref: tool.ref,
                                  })
                                }
                              />
                            ) : (
                              <span className="text-muted-foreground text-sm">
                                {granted ? "Granted" : "Not granted"}
                              </span>
                            )}
                          </ItemActions>
                        </Item>
                      </Fragment>
                    );
                  })}
                </PageRows>
              </Fragment>
            );
          })}
        </>
      )}
    </PageSection>
  );
}

/**
 * Evidence bundles this Bot produced in headless turns (`showEvidenceBundle`), newest first.
 * Written where the bundle is produced and listed per Bot and owner; a bundle drawn in a live
 * conversation still shows from its transcript.
 */
/** One bundle's full record, read back by id under the same Bot and owner checks. */
function EvidenceBundleDetail({
  agentId,
  id,
}: {
  agentId: string;
  id: string;
}) {
  const bundle = useQuery(evidenceBundleQueryOptions(agentId, id));
  if (bundle.isPending)
    return <LoadingState label="Reading the evidence bundle…" />;
  if (bundle.error || !bundle.data) {
    return <ErrorState>This evidence bundle could not be loaded.</ErrorState>;
  }
  const detail = bundle.data;
  return (
    <div className="space-y-2 text-sm">
      {detail.caption ? (
        <p className="text-muted-foreground text-xs">{detail.caption}</p>
      ) : null}
      <p className="whitespace-pre-line">{detail.summary}</p>
      {detail.files.length > 0 ? (
        <ul className="space-y-1">
          {detail.files.map((file) => (
            <li className="font-mono text-xs" key={file.name}>
              {file.name}
              {file.size ? (
                <span className="text-muted-foreground"> · {file.size}</span>
              ) : null}
              {file.note ? (
                <span className="block font-sans text-muted-foreground">
                  {file.note}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function EvidenceBundlesSection({ agentId }: { agentId: string }) {
  const bundles = useQuery(evidenceBundlesQueryOptions(agentId));
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <PageSection
      title="Evidence bundles"
      description="Findings this Bot recorded in background turns: what was analysed and the files behind it."
    >
      {bundles.isPending ? (
        <LoadingState label="Reading evidence bundles…" />
      ) : bundles.error ? (
        <ErrorState>Evidence bundles could not be loaded.</ErrorState>
      ) : bundles.data.length === 0 ? (
        <PageEmpty>No evidence bundles recorded yet.</PageEmpty>
      ) : (
        <PageRows>
          {bundles.data.map((bundle, index) => (
            <Fragment key={bundle.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconBinary />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{bundle.title}</ItemTitle>
                  <ItemDescription className="line-clamp-none">
                    {bundle.summary}
                  </ItemDescription>
                  {bundle.files.length > 0 ? (
                    <p className="mt-1 font-mono text-muted-foreground text-xs">
                      {bundle.files.map((file) => file.name).join(" · ")}
                    </p>
                  ) : null}
                  {openId === bundle.id ? (
                    <div className="mt-2">
                      <EvidenceBundleDetail agentId={agentId} id={bundle.id} />
                    </div>
                  ) : null}
                </ItemContent>
                <ItemActions>
                  <span className="text-muted-foreground text-xs">
                    {new Date(bundle.createdAt).toLocaleDateString()}
                  </span>
                  <Button
                    aria-expanded={openId === bundle.id}
                    onClick={() =>
                      setOpenId(openId === bundle.id ? null : bundle.id)
                    }
                    size="sm"
                    variant="outline"
                  >
                    {openId === bundle.id ? "Hide" : "Details"}
                  </Button>
                </ItemActions>
              </Item>
            </Fragment>
          ))}
        </PageRows>
      )}
    </PageSection>
  );
}
