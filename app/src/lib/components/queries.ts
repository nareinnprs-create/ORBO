import { queryOptions } from "@tanstack/react-query";
import { client, tryClient } from "@/lib/client";
import { botPollInterval, isPlaceholderBot } from "@/lib/copilot/active-bot";

/** A component as the Admin surface sees it: its state, its versions and who is held back from it. */
export type ComponentRecord = {
  name: string;
  title: string;
  kind: string;
  draftDescription: string;
  publishedDescription: string | null;
  published: boolean;
  publishedAt: string | null;
  updatedBy: string | null;
  updatedAt: string;
  hasUnpublishedChanges: boolean;
  /** The Bots held back from this. Every other Bot may answer with it. */
  withheldFrom: string[];
  /** The data functions this component may read. Empty means it draws only what the model hands it. */
  functions: string[];
};

/** A component as a Bot holds it: the name to register, and what the model is told about it. */
export type GrantedComponent = {
  name: string;
  description: string;
};

export const componentKeys = {
  all: ["components"] as const,
  list: () => ["components", "list"] as const,
  forAgent: (agentId: string) => ["components", "for-agent", agentId] as const,
};

export function componentListQueryOptions() {
  return queryOptions({
    queryKey: componentKeys.list(),
    queryFn: async (): Promise<ComponentRecord[]> => {
      return (
        (await client("/api/components", "components", {
          fallback: "The components could not be loaded.",
        })) ?? []
      );
    },
  });
}

/**
 * What one Bot may answer with.
 *
 * Polled so open conversations stop offering revoked components; call-time checks still enforce
 * the grant.
 *
 * The same double gate the plugins grant poll carries: a Bot must be named at all, and the
 * placeholder is not a Bot (`isPlaceholderBot` — it would 404 forever), and the cadence backs off
 * when a read is failing with nothing ever received (`botPollInterval`).
 */
/** An evidence bundle a Bot produced (`showEvidenceBundle`), kept for the Bot's list. */
export type EvidenceBundleRecord = {
  id: string;
  botId: string;
  threadId: string | null;
  title: string;
  caption: string | null;
  summary: string;
  files: { name: string; size?: string; note?: string }[];
  createdAt: string;
};

export const evidenceBundleKeys = {
  all: ["evidence-bundles"] as const,
  list: (agentId: string) => ["evidence-bundles", agentId] as const,
  detail: (agentId: string, id: string) =>
    ["evidence-bundles", agentId, "detail", id] as const,
};

/** One evidence bundle of one Bot, owner-scoped by the server. */
export function evidenceBundleQueryOptions(
  agentId: string | undefined,
  id: string | undefined,
) {
  return queryOptions({
    queryKey: evidenceBundleKeys.detail(agentId ?? "", id ?? ""),
    enabled:
      Boolean(agentId) && Boolean(id) && !isPlaceholderBot(agentId ?? ""),
    queryFn: async (): Promise<EvidenceBundleRecord> => {
      const payload = await client<EvidenceBundleRecord>(
        `/api/evidence-bundles/${encodeURIComponent(id ?? "")}?botId=${encodeURIComponent(agentId ?? "")}`,
        "bundle",
        { fallback: "This evidence bundle could not be loaded." },
      );
      if (!payload)
        throw new Error("This evidence bundle could not be loaded.");
      return payload;
    },
  });
}

/** The newest evidence bundles of one Bot, owner-scoped by the server. */
export function evidenceBundlesQueryOptions(agentId: string | undefined) {
  return queryOptions({
    queryKey: evidenceBundleKeys.list(agentId ?? ""),
    enabled: Boolean(agentId) && !isPlaceholderBot(agentId ?? ""),
    queryFn: async (): Promise<EvidenceBundleRecord[]> => {
      return (
        (await client(
          `/api/evidence-bundles?botId=${encodeURIComponent(agentId ?? "")}`,
          "bundles",
          { fallback: "This Bot's evidence bundles could not be loaded." },
        )) ?? []
      );
    },
  });
}

export function agentComponentsQueryOptions(agentId: string | undefined) {
  return queryOptions({
    queryKey: componentKeys.forAgent(agentId ?? ""),
    enabled: Boolean(agentId) && !isPlaceholderBot(agentId ?? ""),
    refetchInterval: botPollInterval(5_000),
    // Refetched when the tab is looked at again, so a grant changed on another screen is not waiting
    // out an interval before it shows.
    refetchOnWindowFocus: true,
    queryFn: async (): Promise<GrantedComponent[]> => {
      return (
        (await client(
          `/api/components/for-agent/${encodeURIComponent(agentId ?? "")}`,
          "components",
          { fallback: "This Bot's components could not be loaded." },
        )) ?? []
      );
    },
  });
}

/** Announce the compiled gallery catalogue to the server; additive failures do not block UI use. */
export async function announceGallery(
  components: {
    name: string;
    title: string;
    kind: string;
    description: string;
  }[],
): Promise<string[]> {
  try {
    const response = await tryClient("/api/components/catalogue", {
      method: "PUT",
      body: { components },
    });
    if (!response.ok) return [];
    return (await response.json()).added ?? [];
  } catch {
    return [];
  }
}

/** A data function this build ships, as an administrator sees it. */
export type DataFunctionSummary = {
  name: string;
  description: string;
  reads: string;
};

export function dataFunctionsQueryOptions() {
  return queryOptions({
    queryKey: ["components", "functions"] as const,
    queryFn: async (): Promise<DataFunctionSummary[]> => {
      return (
        (await client("/api/components/functions", "functions", {
          fallback: "The data functions could not be loaded.",
        })) ?? []
      );
    },
  });
}

/**
 * A component reading real data for itself.
 *
 * Data is fetched from the deployment after the server checks this component's data-function grant.
 * Failure to check the grant fails closed.
 */
export async function callComponentFunction(
  component: string,
  functionName: string,
  args: Record<string, unknown>,
  agentId: string,
): Promise<{
  allowed: boolean;
  data?: unknown;
  reason?: string;
  error?: string;
}> {
  try {
    const response = await tryClient(
      `/api/components/${encodeURIComponent(component)}/call`,
      { method: "POST", body: { agentId, args, function: functionName } },
    );
    const payload = await response.json().catch(() => null);
    if (payload && typeof payload === "object") {
      return payload as { allowed: boolean; data?: unknown; reason?: string };
    }
    return {
      allowed: false,
      reason: "This deployment could not be asked for that data.",
    };
  } catch {
    return {
      allowed: false,
      reason: "This deployment could not be reached to read that data.",
    };
  }
}

/**
 * Ask the server whether this Bot may use this component right now; failures fail closed.
 *
 * `functions` are the data functions the component will read with these arguments. Naming them here
 * makes the verdict cover what the component will do rather than only its name.
 */
export async function decideComponent(
  name: string,
  agentId: string,
  functions: readonly string[] = [],
): Promise<{ allowed: boolean; reason?: string }> {
  try {
    const response = await tryClient(
      `/api/components/${encodeURIComponent(name)}/decision`,
      { method: "POST", body: { agentId, functions } },
    );
    if (!response.ok) {
      return {
        allowed: false,
        reason:
          "This deployment could not be asked whether that component is allowed, so it was not shown.",
      };
    }
    return await response.json();
  } catch {
    return {
      allowed: false,
      reason:
        "This deployment could not be reached to check whether that component is allowed, so it was not shown.",
    };
  }
}
