import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { parityKeys, type TraceRun } from "./queries";

const FALLBACK = "That change could not be saved.";

/** Create a `/plan` flag or start a `/goal` loop. */
export function createPlanRunMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: {
      mode: "plan" | "goal";
      condition?: string;
      run?: boolean;
    }) =>
      client("/api/plan", {
        method: "POST",
        body: input,
        fallback: "The plan run could not be started.",
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.plan }),
  });
}

export function deletePlanRunMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (id: string) =>
      client(`/api/plan/${encodeURIComponent(id)}`, {
        method: "DELETE",
        fallback: FALLBACK,
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.plan }),
  });
}

export function spawnSubagentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: {
      agentId: string;
      title: string;
      instruction?: string;
      budget?: number;
    }) =>
      client("/api/subagents", {
        method: "POST",
        body: input,
        fallback: "The subagent could not be spawned.",
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.subagents }),
  });
}

export function messageSubagentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: { id: string; text: string }) =>
      client(`/api/subagents/${encodeURIComponent(input.id)}/messages`, {
        method: "POST",
        body: { text: input.text },
        fallback: "The message could not be sent.",
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.subagents }),
  });
}

export function createWorktreeMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: {
      repository: string;
      host: "local" | "remote" | "cloud";
      instruction?: string;
      run?: boolean;
    }) =>
      client("/api/worktrees", {
        method: "POST",
        body: input,
        fallback: "The worktree could not be created.",
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.worktrees }),
  });
}

export function removeWorktreeMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (id: string) =>
      client(`/api/worktrees/${encodeURIComponent(id)}`, {
        method: "DELETE",
        fallback: FALLBACK,
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.worktrees }),
  });
}

export function interjectRunMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: {
      runId: string;
      text: string;
      kind?: "queue" | "interject";
    }) =>
      client(
        `/api/agents/dashboard/runs/${encodeURIComponent(input.runId)}/interject`,
        {
          method: "POST",
          body: { text: input.text, kind: input.kind ?? "queue" },
          fallback: "The message could not be delivered.",
        },
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.dashboard }),
  });
}

export function saveModelRouteMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: {
      taskClass: "default" | "cua" | "automation" | "fast" | "local";
      chain: string[];
      costLimitMicros: number | null;
      global?: boolean;
    }) =>
      client("/api/model-routes", {
        method: "PUT",
        body: input,
        fallback: "The model route could not be saved.",
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.modelRoutes }),
  });
}

export function saveWorkflowMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: {
      title: string;
      description?: string;
      kind: "workflow" | "hook";
      steps?: { name: string; instruction: string }[];
      hook?: { trigger: string; action: string; timeoutMs?: number };
    }) =>
      client("/api/workflows", {
        method: "POST",
        body: input,
        fallback: "The workflow could not be saved.",
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.workflows }),
  });
}

export function toggleWorkflowMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: { slug: string; enabled: boolean }) =>
      client(`/api/workflows/${encodeURIComponent(input.slug)}/enabled`, {
        method: "PUT",
        body: { enabled: input.enabled },
        fallback: FALLBACK,
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.workflows }),
  });
}

export function deleteWorkflowMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (slug: string) =>
      client(`/api/workflows/${encodeURIComponent(slug)}`, {
        method: "DELETE",
        fallback: FALLBACK,
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: parityKeys.workflows }),
  });
}

export function replayTraceMutationOptions() {
  return mutationOptions<TraceRun, Error, string>({
    mutationFn: (runId: string) =>
      client(`/api/traces/${encodeURIComponent(runId)}/replay`, "trace", {
        fallback: "That run could not be replayed.",
      }),
  });
}
