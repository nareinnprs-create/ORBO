import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/**
 * The marketplace's role packs (G23): starter prompts and recommended connectors per job role.
 * Static build content served by `GET /api/plugins/marketplace`; the Plugins page and the
 * onboarding wizard both read it.
 */
export type JobRole =
  | "engineer"
  | "pm"
  | "designer"
  | "marketer"
  | "data"
  | "researcher"
  | "educator"
  | "operations";

export type RolePack = {
  role: JobRole;
  label: string;
  summary: string;
  starterPrompts: string[];
  recommended: string[];
};

export const marketplaceKeys = {
  roles: () => ["plugins", "marketplace"] as const,
};

export function marketplaceQueryOptions() {
  return queryOptions({
    queryKey: marketplaceKeys.roles(),
    staleTime: 10 * 60_000,
    queryFn: async (): Promise<{ roles: RolePack[] }> => {
      const response = await client("/api/plugins/marketplace", {
        fallback: "The marketplace could not be loaded.",
      });
      return response.json();
    },
  });
}
