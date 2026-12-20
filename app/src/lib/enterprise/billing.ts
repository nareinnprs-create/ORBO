/**
 * G37: the signed-in person's own seat, spend cap and usage bar.
 *
 * `/api/me/enterprise` is read-only and scoped to the caller; `/api/me/spend` carries the per-Bot
 * breakdown. Both are absent on a deployment without the enterprise stores, which reads as no
 * usage to show rather than an error.
 */
import { queryOptions } from "@tanstack/react-query";
import { client, tryClient } from "@/lib/client";

export type MyUsage = {
  days: number;
  spentMicros: number;
  calls: number;
  capMicros: number | null;
  capped: boolean;
  exceeded: boolean;
  remainingMicros: number | null;
  usedPercent: number | null;
  trialActive: boolean;
  upgrade: { needed: boolean; message: string | null };
};

export type MySpend = {
  days: number;
  totals: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costMicros: number;
  };
  byBot: { agentId: string; calls: number; costMicros: number }[];
};

/** Micro-dollars as the dollars a person reads. */
export function formatMicros(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

export const myUsageQueryOptions = queryOptions({
  queryKey: ["me", "enterprise"] as const,
  queryFn: async (): Promise<MyUsage | null> => {
    const response = await tryClient("/api/me/enterprise");
    if (!response.ok) return null;
    const body = (await response.json()) as MyUsage | null;
    return body && typeof body === "object" && "spentMicros" in body
      ? body
      : null;
  },
  staleTime: 60_000,
});

export const mySpendQueryOptions = queryOptions({
  queryKey: ["me", "spend"] as const,
  queryFn: async (): Promise<MySpend> =>
    (
      await client("/api/me/spend", {
        fallback: "Could not load your usage",
      })
    ).json(),
  staleTime: 60_000,
});
