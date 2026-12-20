import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/** G1–G8 parity API shapes, mirrored from server/src/parity/*. */

export type PlanRun = {
  id: string;
  taskId: string | null;
  mode: "plan" | "goal";
  condition: string | null;
  status: "open" | "running" | "satisfied" | "unsatisfied" | "failed";
  iterations: number;
  transcript: { role: "user" | "assistant"; text: string }[];
  verdict: { satisfied: boolean; reason: string } | null;
  createdAt: string;
  updatedAt: string;
};

export type Subagent = {
  id: string;
  parentId: string | null;
  agentId: string;
  threadId: string;
  title: string;
  status: "queued" | "running" | "completed" | "failed";
  budget: number;
  result: string | null;
  error: string | null;
  createdAt: string;
};

export type Worktree = {
  id: string;
  repository: string;
  baseRef: string;
  branch: string;
  worktreePath: string;
  host: "local" | "remote" | "cloud";
  status: "active" | "completed" | "failed" | "removed";
  sessionId: string;
  error: string | null;
  createdAt: string;
};

export type DashboardRun = {
  id: string;
  agentId: string;
  channelId: string | null;
  slot: number;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  summary: string;
  startedAt: string;
};

export type ModelRoute = {
  id: string;
  ownerUserId: string | null;
  taskClass: "default" | "cua" | "automation" | "fast" | "local";
  chain: string[];
  costLimitMicros: number | null;
  costLimitUsd: number | null;
};

export type Workflow = {
  id: string;
  ownerUserId: string | null;
  slug: string;
  title: string;
  description: string;
  kind: "workflow" | "hook";
  definition: Record<string, unknown>;
  enabled: boolean;
  updatedAt: string;
};

export type TraceEvent = {
  id: string;
  seq: number;
  kind: string;
  event: Record<string, unknown>;
  at: string;
};

export type TraceRun = {
  runId: string;
  threadId: string | null;
  agentId: string | null;
  events: TraceEvent[];
  source: "trace" | "audit" | "ledger";
};

export type TraceRunSummary = {
  runId: string;
  threadId: string | null;
  agentId: string | null;
  events: number;
  lastAt: string;
};

export const parityKeys = {
  plan: ["parity", "plan"] as const,
  subagents: ["parity", "subagents"] as const,
  worktrees: ["parity", "worktrees"] as const,
  dashboard: ["parity", "dashboard"] as const,
  modelRoutes: ["parity", "model-routes"] as const,
  workflows: ["parity", "workflows"] as const,
  traces: ["parity", "traces"] as const,
  trace: (runId: string) => ["parity", "traces", runId] as const,
};

export function planRunsQueryOptions() {
  return queryOptions({
    queryKey: parityKeys.plan,
    queryFn: (): Promise<PlanRun[]> =>
      client("/api/plan", "runs", {
        fallback: "Plan runs could not be loaded.",
      }),
    refetchInterval: 10_000,
  });
}

export function subagentsQueryOptions() {
  return queryOptions({
    queryKey: parityKeys.subagents,
    queryFn: (): Promise<Subagent[]> =>
      client("/api/subagents", "subagents", {
        fallback: "Subagents could not be loaded.",
      }),
    refetchInterval: 5_000,
  });
}

export function worktreesQueryOptions() {
  return queryOptions({
    queryKey: parityKeys.worktrees,
    queryFn: (): Promise<Worktree[]> =>
      client("/api/worktrees", "worktrees", {
        fallback: "Worktrees could not be loaded.",
      }),
    refetchInterval: 10_000,
  });
}

export function dashboardQueryOptions() {
  return queryOptions({
    queryKey: parityKeys.dashboard,
    queryFn: (): Promise<{ running: DashboardRun[]; cap: number }> => {
      return client("/api/agents/dashboard", {
        fallback: "Dashboard could not be loaded.",
      }).then(async (response) => {
        const body = (await response.json()) as {
          running?: DashboardRun[];
          cap?: number;
        };
        return { running: body.running ?? [], cap: body.cap ?? 4 };
      });
    },
    refetchInterval: 3_000,
  });
}

export function modelRoutesQueryOptions() {
  return queryOptions({
    queryKey: parityKeys.modelRoutes,
    queryFn: (): Promise<{
      routes: ModelRoute[];
      spentTodayMicros: number;
      spentTodayUsd: number;
    }> =>
      client("/api/model-routes", {
        fallback: "Model routes could not be loaded.",
      }).then(async (response) => {
        const body = (await response.json()) as {
          routes?: ModelRoute[];
          spentTodayMicros?: number;
          spentTodayUsd?: number;
        };
        return {
          routes: body.routes ?? [],
          spentTodayMicros: body.spentTodayMicros ?? 0,
          spentTodayUsd: body.spentTodayUsd ?? 0,
        };
      }),
  });
}

export function workflowsQueryOptions() {
  return queryOptions({
    queryKey: parityKeys.workflows,
    queryFn: (): Promise<Workflow[]> =>
      client("/api/workflows", "workflows", {
        fallback: "Workflows could not be loaded.",
      }),
  });
}

export function tracesQueryOptions() {
  return queryOptions({
    queryKey: parityKeys.traces,
    queryFn: (): Promise<TraceRunSummary[]> =>
      client("/api/traces", "runs", {
        fallback: "Traces could not be loaded.",
      }),
    refetchInterval: 10_000,
  });
}

export function traceQueryOptions(runId: string) {
  return queryOptions<TraceRun>({
    queryKey: parityKeys.trace(runId),
    queryFn: (): Promise<TraceRun> =>
      client(`/api/traces/${encodeURIComponent(runId)}`, "trace", {
        fallback: "That trace could not be loaded.",
      }),
  });
}
