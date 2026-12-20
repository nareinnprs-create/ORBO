import type {
  ActivityItem,
  ActivityKind,
  Bot,
  GrantedPlugins,
  PluginTool,
  ResetPlan,
  Routine,
} from "./api";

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

/** What a Bot reset would delete, in the words the notice reads, skipping empty kinds. */
export function resetLines(plan: ResetPlan): string[] {
  const lines: [number, string, string][] = [
    [plan.conversations, "conversation", "conversations"],
    [plan.memorySources, "memory source", "memory sources"],
    [plan.memories, "imported memory", "imported memories"],
    [plan.routines, "routine", "routines"],
    [plan.responsibilities, "responsibility", "responsibilities"],
    [plan.followUps, "scheduled follow-up", "scheduled follow-ups"],
    [plan.formedMemories, "memory it formed", "memories it formed"],
    [plan.backgroundResearch, "background research", "background research"],
    [plan.standingApprovals, "standing permission", "standing permissions"],
  ];
  return lines
    .filter(([count]) => count > 0)
    .map(([count, one, many]) => `${count} ${count === 1 ? one : many}`);
}

export const ACTIVITY_KIND_LABELS: Record<ActivityKind, string> = {
  routine: "Routine",
  responsibility: "Responsibility",
  handoff: "Delegated task",
  approval: "Approval",
  question: "Question",
  follow_up: "Follow-up",
};

/** The one line under an Activity title: kind, state and optional detail. */
export function activityMeta(item: ActivityItem) {
  return [
    ACTIVITY_KIND_LABELS[item.kind],
    item.needsYou ? "needs you" : item.status,
    item.detail,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "google-drive" as "Google Drive". */
export const connectorName = (key: string) =>
  key
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => word[0]?.toUpperCase() + word.slice(1))
    .join(" ");

/** Connector key → the tool names this Bot holds on it, vendor prefix stripped. */
export function connectorTools(plugins: GrantedPlugins) {
  const connectors = new Map<string, string[]>();
  for (const tool of plugins.tools) {
    const key = tool.ref.split("/")[0] ?? tool.ref;
    // `toolName` is the server's tool name when it sends one; otherwise the ref after the server.
    const name = tool.toolName || tool.ref.split("/").slice(1).join("/");
    let label = name.replace(/_/g, " ");
    const prefix = `${key.toLowerCase()} `;
    if (label.toLowerCase().startsWith(prefix)) {
      const rest = label.slice(prefix.length);
      label = rest ? rest[0]?.toUpperCase() + rest.slice(1) : label;
    }
    connectors.set(key, [...(connectors.get(key) ?? []), label]);
  }
  return connectors;
}

/** Whether a group transcript still has a message being answered or queued. */
export const groupBusy = (
  messages: readonly { status: string }[] | undefined,
) =>
  (messages ?? []).some(
    (message) => message.status === "running" || message.status === "queued",
  );

/**
 * G41/G43 - role-seeded starter prompts, mirroring the web app's `starterPromptsFor` and the
 * desktop's `starterPromptsForRole` so the first-run flows agree. An unknown role offers nothing.
 */
const ADMIN_PROMPTS = [
  "Which of my Bots need something from me right now?",
  "Draft a short update for my team about this week's work.",
  "Plan my day: what should I look at first?",
  "Remember that our all-hands is every Thursday at 10.",
] as const;
const USER_PROMPTS = [
  "What can you help me with?",
  "Plan my day: what should I look at first?",
  "Remember that I prefer short answers with next steps.",
  "Help me draft a message I've been putting off.",
] as const;
export function starterPromptsForRole(
  role: string | null | undefined,
): readonly string[] {
  if (role === "admin") return ADMIN_PROMPTS;
  if (role === "user") return USER_PROMPTS;
  return [];
}
