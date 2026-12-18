import type { Bot, PluginTool, Routine } from "./api";

/** One family of REA tools: the prefix before the first underscore. */
export const reaFamily = (toolName: string) =>
  toolName.split("_")[0] || toolName;

/** The families REA calls read-safe, shown first the way the web screen orders them. */
export const REA_READ_SAFE = new Set([
  "session",
  "native",
  "artifact",
  "application",
  "enhanced",
]);

export const REA_FAMILY_LABELS: Record<string, string> = {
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

export const reaFamilyLabel = (family: string) =>
  REA_FAMILY_LABELS[family] ?? family.charAt(0).toUpperCase() + family.slice(1);

/** REA tools grouped by family: read-safe families first, then the rest, then unlabelled. */
export function reaFamilies(tools: readonly PluginTool[]) {
  const groups = new Map<string, PluginTool[]>();
  for (const tool of tools) {
    const family = reaFamily(tool.name);
    groups.set(family, [...(groups.get(family) ?? []), tool]);
  }
  return [...groups.keys()]
    .sort((left, right) => {
      if (REA_READ_SAFE.has(left) !== REA_READ_SAFE.has(right))
        return REA_READ_SAFE.has(left) ? -1 : 1;
      return left.localeCompare(right);
    })
    .map((family) => ({
      family,
      label: reaFamilyLabel(family),
      readSafe: REA_READ_SAFE.has(family),
      tools: groups.get(family) ?? [],
    }));
}

/** Whether a Bot needs first-run onboarding: a deployment that tracks it and has not finished it. */
export const needsOnboarding = (
  onboarding?: { completedAt: string | null } | null,
) =>
  onboarding !== null &&
  onboarding !== undefined &&
  onboarding.completedAt === null;

/** The Bots a first-run wizard offers: public Bots somebody else owns, first four. */
export function onboardingRoster(bots: readonly Bot[]) {
  return bots
    .filter((bot) => !bot.mine && bot.visibility === "public")
    .slice(0, 4);
}

/** What waits on the person from one Bot, as the manager dashboard draws it. */
export const needsInput = (attention: {
  questions: number;
  approvals: number;
  handoffs: number;
}) => attention.questions + attention.approvals + attention.handoffs;

export const attentionSummary = (attention: {
  questions: number;
  approvals: number;
  handoffs: number;
  unread?: number;
}) =>
  [
    attention.questions
      ? `${attention.questions} question${attention.questions === 1 ? "" : "s"}`
      : null,
    attention.approvals
      ? `${attention.approvals} approval${attention.approvals === 1 ? "" : "s"}`
      : null,
    attention.handoffs
      ? `${attention.handoffs} stalled hand-off${attention.handoffs === 1 ? "" : "s"}`
      : null,
    attention.unread ? `${attention.unread} unread` : null,
  ]
    .filter(Boolean)
    .join(", ");

/** One Bot's routines. */
export const routinesFor = (routines: readonly Routine[], agentId: string) =>
  routines.filter((routine) => routine.agentId === agentId);

/** The bot ids a user chose for a channel or group, in the order they will answer. */
export const toggleMember = (members: readonly string[], id: string) =>
  members.includes(id)
    ? members.filter((member) => member !== id)
    : [...members, id];

/** The current audience summary for a Bot's sharing row. */
export function audienceSummary(
  current?: {
    audience: "team" | "people";
    people?: string[];
    groups?: string[];
  } | null,
) {
  if (!current) return "Not published";
  if (current.audience === "team") return "The whole team";
  const people = current.people?.length ?? 0;
  const groups = current.groups?.length ?? 0;
  const parts = [
    people ? `${people} ${people === 1 ? "person" : "people"}` : null,
    groups ? `${groups} ${groups === 1 ? "group" : "groups"}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Specific people or groups";
}
