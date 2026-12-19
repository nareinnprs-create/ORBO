import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/**
 * Research as Work (WS-04): `GET /api/research` lists the signed-in actor's research runs and
 * `POST /api/research` starts one. See `server/src/work/research-routes.ts` for the contract.
 */

export type ResearchSource = {
  title: string;
  url: string;
  excerpt: string;
};

export type ResearchResult = {
  sample: boolean;
  text: string;
  sources: ResearchSource[];
  screenshot?: string;
  limitations: string[];
};

export type ResearchRunSummary = {
  task: {
    id: string;
    key: string;
    status: "open" | "running" | "succeeded" | "failed";
    createdAt: string;
    scheduledFor: string;
  };
  run: {
    id: string;
    status: "running" | "succeeded" | "failed";
    error: string | null;
    startedAt: string;
    finishedAt: string | null;
  } | null;
  receipt: { id: string; title: string; detail: string } | null;
  brief?: ResearchResult;
  error?: string;
};

/** What `POST /api/research` answers: the ledger triple plus the brief, or null on a failed run. */
export type ResearchStartResult = {
  task: { id: string; key: string; status: string };
  run: { id: string; status: string; error: string | null };
  receipt: { id: string; title: string; detail: string };
  result: ResearchResult | null;
};

export type ResearchMode = "sample" | "live";

export const researchKeys = {
  all: ["research"] as const,
  runs: ["research", "runs"] as const,
};

/** The actor's recent research runs, newest first. */
export function researchRunsQueryOptions() {
  return queryOptions({
    queryKey: researchKeys.runs,
    queryFn: (): Promise<ResearchRunSummary[]> =>
      client("/api/research", "runs", {
        fallback: "Could not load research runs.",
      }),
  });
}
