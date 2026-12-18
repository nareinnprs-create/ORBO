import { authClient, serverUrl } from "./auth";
export async function api<T>(
  path: string,
  input?: { method?: string; body?: unknown; signal?: AbortSignal },
): Promise<T> {
  if (!path.startsWith("/api/")) throw new Error("Use an ORBO API path.");
  const cookie = await authClient.getCookie();
  const response = await fetch(`${serverUrl}${path}`, {
    method: input?.method,
    credentials: "omit",
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(input?.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    ...(input?.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
    signal: input?.signal,
  });
  if (response.status === 204) return undefined as T;
  const body: unknown = await response.json();
  if (!response.ok)
    throw new Error(
      body &&
        typeof body === "object" &&
        "error" in body &&
        typeof body.error === "string"
        ? body.error
        : `Request failed (${response.status}).`,
    );
  return body as T;
}
export type Conversation = {
  id: string;
  name: string;
  agentIds: string[];
  active: boolean;
  summary?: string | null;
  lastMessage?: string | null;
  pinned?: boolean;
  busy?: boolean;
};
export type TranscriptMessage = {
  id: string;
  role: string;
  content?: string | unknown[];
  toolCalls?: unknown[];
};
export type ApprovalInbox = {
  requests: {
    id: string;
    botId?: string;
    toolRef?: string;
    status: string;
    effect?: string;
    scope?: string;
    preview?: unknown;
    action?: {
      botId: string;
      toolRef: string;
      effect: string;
      scope: string;
      args: unknown;
      target?: unknown;
    };
  }[];
  questions?: {
    id: string;
    question: string;
    why?: string;
    botId: string;
    channelId?: string;
  }[];
};
/** A Bot as `GET /api/agents` returns it. */
export type Bot = {
  id: string;
  name: string;
  title?: string;
  roleDescription?: string;
  mine: boolean;
  canManage: boolean;
  visibility?: "public" | "private";
  hidden?: boolean;
  systemOwned?: boolean;
  endpoint?: string | null;
  builtIn?: boolean;
  hasAuth?: boolean;
  hasCallbackToken?: boolean;
  pinned?: boolean;
};
export type BotLifecycle = {
  paused: boolean;
  pausedAt: string | null;
  notify?: "all" | "needs_input" | "none";
};
export type RoutineStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "waiting";
export type Routine = {
  id: string;
  agentId: string;
  /** Display text from the server; never parsed here. */
  schedule: string;
  timezone: string;
  instruction: string;
  channel: { id: string; name: string | null; gone: boolean };
  enabled: boolean;
  nextRunAt: string;
  lastRun: { status: RoutineStatus | null; at: string | null } | null;
};
export type RoutineSweep = {
  lastSweptAt: string | null;
  working: boolean;
};
export type RoutineRun = {
  id: string;
  status: RoutineStatus;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
};
export type Memory = {
  id: string;
  content: string;
  provenance: string;
  enabled: boolean;
  reviewState: "unreviewed" | "confirmed" | "edited";
  formedBy: "person" | "import" | "bot";
  updatedAt: string;
};
export type MemorySource = {
  id: string;
  title: string;
  agentId: string;
  toolRef: string;
  enabled: boolean;
  syncStatus: "idle" | "running" | "succeeded" | "error";
  syncError: string | null;
  lastSyncAt: string | null;
};
export type MemorySourceTool = {
  ref: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
};
export type ProactiveSetting = {
  id: string;
  agentId: string;
  channelId: string;
  focus: string;
  enabled: boolean;
  intervalMinutes: number;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: "idle" | "running" | "succeeded" | "error";
  lastError: string | null;
};
export type RuleBehaviour = "allow" | "pre_approved" | "ask" | "hand_off";
export const BEHAVIOUR_LABELS: Record<RuleBehaviour, string> = {
  allow: "Take action without asking",
  pre_approved: "Take action if pre-approved",
  ask: "Ask before taking action",
  hand_off: "Hand off to you",
};
export type ApprovalRule = {
  id: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  behaviour: RuleBehaviour;
};
export type HostCommandPolicy = "ask" | "allow" | "never";
export type ApprovalSettings = {
  enabled: boolean;
  rules: ApprovalRule[];
  teamRules: ApprovalRule[];
  preferences?: {
    enabled: boolean;
    autoReview: boolean;
    hostCommands?: HostCommandPolicy;
  };
  team?: {
    enforceAutoReview: boolean;
    customRulesEnabled: boolean;
    hostCommandsCap?: HostCommandPolicy;
    autoRunReads?: boolean;
  };
  hostCommands?: HostCommandPolicy;
};
export type PluginTool = {
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  ref: string;
  effect: "read" | "write";
  destructive: boolean;
  grantedTo: string[];
};
export type PluginServer = {
  id: string;
  title: string;
  logo?: string | null;
  vendor?: string;
  url?: string;
  summary?: string;
  provenance?: string;
  authScheme?: string | null;
  accountMode?: "personal" | "shared" | null;
  sharedVendorConnected?: boolean;
  tools: PluginTool[];
};
export type PluginCatalogueItem = {
  key: string;
  title: string;
  vendor: string;
  summary: string;
  auth: "none" | "deployment-bearer" | "user-oauth" | "builtin";
  perInstance?: boolean;
};
export type PluginSkill = {
  id: string;
  slug: string;
  ownerUserId: string | null;
  title: string;
  summary: string;
  instructions: string;
  grantedTo: string[];
};
export type PluginsPage = {
  catalogue: PluginCatalogueItem[];
  servers: PluginServer[];
  skills: PluginSkill[];
  composioConfigured?: boolean;
};
export type PluginConnection = {
  serverId: string;
  scope: string;
  connectedAt: string;
  holder?: "person" | "deployment";
};
export type PluginConnections = {
  connections: PluginConnection[];
  redirectUri: string | null;
};
export type GrantedPlugins = {
  tools: { ref: string; toolName?: string; description: string }[];
  skills: { slug: string; title: string; summary: string }[];
};
export type SkillSummary = {
  slug: string;
  title: string;
  summary: string;
  ownerUserId?: string | null;
  instructions?: string;
  grantedTo?: string[];
};
export type TeamBot = {
  id: string;
  name: string;
  title: string;
  roleDescription: string;
  mine: boolean;
  audience: "team" | "people";
  publishedAt: string;
  assigned: boolean;
  visibleToTeam: boolean;
  people?: string[];
  groups?: string[];
  assignments?: string[];
};
export type TeamBotsData = {
  teamBots: TeamBot[];
  publishable: { id: string; name: string; title: string }[];
};
export type Reachability = {
  bindings: {
    id: string;
    transport: "slack" | "teams" | "sms";
    channelId: string;
    agentId: string;
    address: string;
    mentionId?: string | null;
    enabled: boolean;
    optedOutAt?: string | null;
  }[];
  devices: { id: string; platform: "ios" | "android"; enabled: boolean }[];
  deliveries: {
    id: string;
    transport: string;
    kind: string;
    state: string;
    error: string | null;
    createdAt: string;
  }[];
  available: { slack: boolean; teams: boolean; sms: boolean; push: boolean };
};
export type ChatLink = {
  platform: "slack" | "teams";
  code: string;
  command: string;
  expiresInMinutes: number;
};
export type UpdateKind = "progress" | "decision" | "question";
export type UpdateTransport = "slack" | "teams" | "sms" | "push";
export type UpdateRouting = Record<UpdateKind, UpdateTransport[] | "all">;
export type BotAttention = {
  agentId: string;
  name: string;
  questions: number;
  approvals: number;
  handoffs: number;
  unread: number;
  paused: boolean;
  notify: "all" | "needs_input" | "none";
};
export type SignInStatus =
  | "pending"
  | "filling"
  | "taken_over"
  | "signed_in"
  | "failed"
  | "cancelled"
  | "expired";
export type SignInRequest = {
  id: string;
  botId: string;
  origin: string;
  reason: string | null;
  status: SignInStatus;
  method: "typed" | "saved" | "takeover" | null;
  outcome: string | null;
  controlRequestId: string | null;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  passwordManager: boolean;
  savedLogins: { id: string; username: string }[];
};
export const FINAL_SIGN_IN: readonly SignInStatus[] = [
  "signed_in",
  "failed",
  "cancelled",
  "expired",
];
export type SavedLogin = {
  id: string;
  origin: string;
  username: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
};
export type CurrentUser = {
  id: string;
  email: string;
  name?: string | null;
  role: "admin" | "user";
  onboarding: { step: number; completedAt: string | null } | null;
};
export type ResetPlan = {
  conversations: number;
  sharedConversationsKept: number;
  memorySources: number;
  memories: number;
  routines: number;
  responsibilities: number;
  followUps: number;
  formedMemories: number;
  backgroundResearch: number;
  standingApprovals: number;
};
export type ActivityKind =
  | "routine"
  | "responsibility"
  | "handoff"
  | "approval"
  | "question"
  | "follow_up";
export type ActivityItem = {
  id: string;
  kind: ActivityKind;
  title: string;
  detail: string | null;
  status: string;
  at: string;
  channelId: string | null;
  needsYou: boolean;
  stoppable: boolean;
  cancellable: boolean;
};
export type BotActivity = {
  inProgress: ActivityItem[];
  scheduled: ActivityItem[];
  completed: ActivityItem[];
};
export type GroupConversation = {
  bots: { id: string; name: string }[];
  people: {
    userId: string;
    email: string;
    name: string | null;
    creator: boolean;
  }[];
  messages: {
    id: string;
    channelId: string;
    ownerUserId: string;
    agentId: string | null;
    text: string;
    status: "queued" | "running" | "waiting" | "completed" | "failed";
    createdAt: string;
    reason?: string;
  }[];
};
/** Who drives a Bot's computer, as `GET /api/computers/:botId/control` answers. */
export type ControlState = {
  holder: "bot" | "human";
  requested: boolean;
  reason?: string;
  transitioning: boolean;
  request?: { id: string; status: string; reason: string };
  secretWanted?: string;
};
export type Screenshot = {
  base64: string;
  width: number;
  height: number;
  url?: string;
};
