/**
 * Per-Bot tool families (D6: RE tool-family picker per Bot).
 *
 * REA's tools are grouped by the prefix before the first underscore of the tool name
 * (`session_open` → `session`, `enhanced_diff` → `enhanced`). The family list is DERIVED
 * from the tools the Bot has actually been granted — this module owns no grant state; the
 * picker turns families into the individual tool grants through the existing
 * `setPluginGrant` path, so one source of truth stays the `plugin_grants` table.
 *
 * Read-safe families are the ones REA's own documentation calls read-safe; the rest are
 * side-effectful and, per the catalogue entry, every REA tool still goes through the
 * approval gateway whatever its family.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "../db/client";
import { mcpServers, mcpTools, pluginGrants } from "../db/schema";

export const READ_SAFE_TOOL_FAMILIES: ReadonlySet<string> = new Set([
  "session",
  "native",
  "artifact",
  "application",
  "enhanced",
]);

export type ToolFamily = {
  family: string;
  label: string;
  readSafe: boolean;
  tools: {
    ref: string;
    name: string;
    description: string;
    effect: string;
    granted: boolean;
  }[];
  grantedCount: number;
  total: number;
  /** True when at least one tool in the family is granted to this Bot. */
  granted: boolean;
};

const LABELS: Record<string, string> = {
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

export function familyOf(toolName: string): string {
  return toolName.split("_")[0] ?? toolName;
}

export function familyLabel(family: string): string {
  return LABELS[family] ?? family.charAt(0).toUpperCase() + family.slice(1);
}

/**
 * The tool families of one MCP server, with which tools are granted to one Bot.
 *
 * `serverId` is the `mcp_servers.id` (the catalogue key, e.g. `rea`). Unknown server or
 * no tools → an empty list, never an error: the picker draws an empty state.
 */
export async function toolFamiliesForBot(
  database: Database,
  agentId: string,
  serverId: string,
): Promise<ToolFamily[]> {
  const [server] = await database
    .select({ id: mcpServers.id })
    .from(mcpServers)
    .where(eq(mcpServers.id, serverId))
    .limit(1);
  if (!server) return [];

  const rows = await database
    .select({
      name: mcpTools.name,
      description: mcpTools.description,
      effect: mcpTools.effect,
    })
    .from(mcpTools)
    .where(eq(mcpTools.serverId, serverId));
  if (rows.length === 0) return [];

  // The grant ref is `<serverId>/<toolName>` — the same string `knownToolRefs` checks.
  const tools = rows.map((row) => ({
    ref: `${serverId}/${row.name}`,
    name: row.name,
    description: row.description,
    effect: row.effect ?? "write",
  }));
  const refs = tools.map((tool) => tool.ref);
  const grants = await database
    .select({ ref: pluginGrants.ref })
    .from(pluginGrants)
    .where(
      and(
        eq(pluginGrants.agentId, agentId),
        eq(pluginGrants.kind, "mcp"),
        inArray(pluginGrants.ref, refs),
      ),
    );
  const granted = new Set(grants.map((row) => row.ref));

  const groups = new Map<string, ToolFamily>();
  for (const tool of tools) {
    const family = familyOf(tool.name);
    const group = groups.get(family) ?? {
      family,
      label: familyLabel(family),
      readSafe: READ_SAFE_TOOL_FAMILIES.has(family),
      tools: [],
      grantedCount: 0,
      total: 0,
      granted: false,
    };
    const isGranted = granted.has(tool.ref);
    group.tools.push({
      ref: tool.ref,
      name: tool.name,
      description: tool.description,
      effect: tool.effect,
      granted: isGranted,
    });
    group.total += 1;
    if (isGranted) {
      group.grantedCount += 1;
      group.granted = true;
    }
    groups.set(family, group);
  }

  return [...groups.values()].sort((left, right) => {
    if (left.readSafe !== right.readSafe) return left.readSafe ? -1 : 1;
    return left.family.localeCompare(right.family);
  });
}
