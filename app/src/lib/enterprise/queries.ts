import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

export type CapabilityKey =
  | "useBots"
  | "cloudBrowser"
  | "cloudNetwork"
  | "cloudComputer"
  | "localComputer"
  | "customRules"
  | "passwordManager"
  | "slackTeams"
  | "teamBots";

/** One switch as the server stored it at each scope. `null` means no row: the scope inherits. */
export type CapabilitySetting = {
  capability: CapabilityKey;
  title: string;
  description: string;
  default: boolean;
  organization: boolean | null;
  roles: Partial<Record<"admin" | "user", boolean>>;
  groups: Record<string, boolean>;
};

export type EgressRule =
  | { type: "domain"; value: string }
  | { type: "cidr"; value: string; ports?: string };

export type NetworkMode =
  | "allow_all"
  | "defaults_plus_allowlist"
  | "allowlist_only";

export type NetworkPolicy = {
  scopeKind: "organization" | "group";
  scopeId: string;
  mode: NetworkMode;
  rules: EgressRule[];
  locked: boolean;
  updatedBy: string | null;
  updatedAt: string;
};

export type EnterpriseSettings = {
  ssoRequired: boolean;
  actionRecording: boolean;
  inactiveComputerDays: number;
  modelAllowlist: { enabled: boolean; models: string[] };
  mcpAllowlist: { enabled: boolean; servers: string[] };
};

export type EnterpriseOverview = {
  capabilities: CapabilitySetting[];
  settings: EnterpriseSettings;
  groups: string[];
  network: NetworkPolicy[];
  defaultDestinations: string[];
  mcpServers: { id: string; title: string; url: string }[];
  builtInModel: string | null;
  /** Where built-in Bots send model requests; configured in the deployment's environment. */
  modelGateway: {
    provider: "openai" | "anthropic";
    baseUrl: string | null;
    configured: boolean;
  };
  /** Who may sign in: addresses outside these domains are refused when the list is set. */
  join: { allowedDomains: string[] };
  scim: {
    configured: boolean;
    connectionId: string;
    baseUrl: string | null;
    rotating: boolean;
    rotation: {
      supported: boolean;
      mode: "environment";
      steps: string[];
    };
  };
  otel: { configured: boolean };
  actionRecordRetentionDays: number;
};

export type ModelGatewayProbe = {
  reachable: boolean;
  status: number | null;
  latencyMs: number;
  error: string | null;
};

export type ModelUsageSummary = {
  model: string;
  source: "configured" | "observed" | "unknown";
  runs: number;
  refused: number;
  people: number;
  lastUsedAt: string;
};

export type ModelUsageRow = {
  id: string;
  email: string | null;
  agentId: string;
  model: string;
  source: string;
  allowed: boolean;
  createdAt: string;
};

export type ActionRecord = {
  id: string;
  surface: "cloud" | "local";
  botId: string | null;
  toolName: string;
  command: string;
  outcome: string;
  createdAt: string;
};

export const enterpriseKeys = {
  all: ["enterprise"] as const,
  overview: () => ["enterprise", "overview"] as const,
  modelUsage: (days: number) =>
    ["enterprise", "model-usage", { days }] as const,
  actions: () => ["enterprise", "actions"] as const,
  billing: () => ["enterprise", "billing"] as const,
  orgControls: () => ["enterprise", "org-controls"] as const,
};

/** G37: seats, spend caps, usage bars, trial grants and the upgrade surface. */
export type EnterpriseBilling = {
  org: {
    seats: number;
    seatsUsed: number;
    seatsRemaining: number;
    spendCapMicros: number | null;
    spentMicros: number;
    capped: boolean;
    exceeded: boolean;
    remainingMicros: number | null;
    usedPercent: number | null;
    trial: { id: string; seats: number; expiresAt: string } | null;
  };
  usage: {
    days: number;
    totals: {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      costMicros: number;
    };
  };
  trials: {
    id: string;
    seats: number;
    expiresAt: string;
    grantedBy: string | null;
  }[];
  serviceAccounts: { total: number; enabled: number };
  upgrade: {
    seatsShort: number;
    spendExceeded: boolean;
    trialActive: boolean;
    nextTier: string;
  };
};

export type OrgControls = {
  policy: { publicShareRestricted: boolean; enterpriseTeamFeatures: boolean };
  repoAllowlist: {
    id: string;
    forge: string;
    pattern: string;
    allowWrites: boolean;
  }[];
  serviceAccounts: {
    id: string;
    name: string;
    description: string | null;
    scopes: string[];
    enabled: boolean;
    tokenPrefix: string;
    lastUsedAt: string | null;
  }[];
};

export function enterpriseBillingQueryOptions() {
  return queryOptions({
    queryKey: enterpriseKeys.billing(),
    queryFn: async (): Promise<EnterpriseBilling> =>
      (
        await client("/api/admin/enterprise/billing", {
          fallback: "Could not load billing and seats",
        })
      ).json(),
  });
}

export function orgControlsQueryOptions() {
  return queryOptions({
    queryKey: enterpriseKeys.orgControls(),
    queryFn: async (): Promise<OrgControls> =>
      (
        await client("/api/admin/enterprise/org-controls", {
          fallback: "Could not load organization controls",
        })
      ).json(),
  });
}

export function enterpriseOverviewQueryOptions() {
  return queryOptions({
    queryKey: enterpriseKeys.overview(),
    queryFn: async (): Promise<EnterpriseOverview> =>
      (
        await client("/api/admin/enterprise", {
          fallback: "Could not load enterprise controls",
        })
      ).json(),
  });
}

export function modelUsageQueryOptions(days = 30) {
  return queryOptions({
    queryKey: enterpriseKeys.modelUsage(days),
    queryFn: async (): Promise<{
      summary: ModelUsageSummary[];
      recent: ModelUsageRow[];
    }> =>
      (
        await client(`/api/admin/enterprise/models/usage?days=${days}`, {
          fallback: "Could not load model usage",
        })
      ).json(),
  });
}

export function actionRecordsQueryOptions() {
  return queryOptions({
    queryKey: enterpriseKeys.actions(),
    queryFn: (): Promise<ActionRecord[]> =>
      client("/api/admin/enterprise/actions?limit=50", "actions", {
        fallback: "Could not load recorded actions",
      }),
  });
}
