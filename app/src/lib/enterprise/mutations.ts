import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import {
  type CapabilityKey,
  type EgressRule,
  type EnterpriseSettings,
  enterpriseKeys,
  type ModelGatewayProbe,
  type NetworkMode,
} from "./queries";

const FALLBACK = "Could not save that enterprise control";

function invalidateEnterprise(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: enterpriseKeys.all });
}

/** `allowed: null` removes the switch at that scope, so it inherits again. */
export function setCapabilityMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      scopeKind: "organization" | "role" | "group";
      scopeId: string;
      capability: CapabilityKey;
      allowed: boolean | null;
    }) => {
      await client("/api/admin/enterprise/capabilities", {
        method: "PUT",
        body: variables,
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

export function setEnterpriseSettingMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      key: keyof EnterpriseSettings;
      value: unknown;
    }) => {
      await client(`/api/admin/enterprise/settings/${variables.key}`, {
        method: "PUT",
        body: { value: variables.value },
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

/** G37: a seat/cap subject: the organization (`org`, id "") or one person (`user`, id). */
export type SeatCapSubject = {
  subjectKind: "org" | "user";
  subjectId: string;
};

/** G37: set the organization's or a person's seat count. */
export function setSeatsMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: { seats: number } & SeatCapSubject) => {
      await client("/api/admin/enterprise/seats", {
        method: "PUT",
        body: variables,
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

/** G37: set (or clear, with null) the organization's or a person's spend cap in micro-dollars. */
export function setSpendCapMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (
      variables: { limitMicros: number | null } & SeatCapSubject,
    ) => {
      await client("/api/admin/enterprise/spend-caps", {
        method: "PUT",
        body: variables,
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

/** G37: grant a trial (seats and an optional spend ceiling) for a number of days. */
export function grantTrialMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      seats: number;
      spendLimitMicros: number | null;
      days: number;
    }) => {
      await client("/api/admin/enterprise/trials", {
        method: "POST",
        body: { subjectKind: "org", subjectId: "", ...variables },
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

/** G38: toggle a public-share / team-features policy. */
export function setOrgPolicyMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      key: "publicShareRestricted" | "enterpriseTeamFeatures";
      value: boolean;
    }) => {
      await client("/api/admin/enterprise/org-controls", {
        method: "PUT",
        body: variables,
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

/** G38: create a service account; the token is returned once and shown to the admin. */
export function createServiceAccountMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: { name: string; scopes: string[] }) => {
      const response = await client("/api/admin/enterprise/service-accounts", {
        method: "POST",
        body: variables,
        fallback: FALLBACK,
      });
      return (await response.json()) as {
        token: string;
        account: { id: string };
      };
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

/** G38: enable or disable a service account. */
export function setServiceAccountEnabledMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async (variables: { id: string; enabled: boolean }) => {
      await client(`/api/admin/enterprise/service-accounts/${variables.id}`, {
        method: "PATCH",
        body: { enabled: variables.enabled },
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

export function setNetworkPolicyMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      scopeKind: "organization" | "group";
      scopeId: string;
      mode: NetworkMode;
      rules: EgressRule[];
      locked: boolean;
    }) => {
      await client("/api/admin/enterprise/network", {
        method: "PUT",
        body: variables,
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

export function removeNetworkPolicyMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      scopeKind: "organization" | "group";
      scopeId: string;
    }) => {
      const query =
        variables.scopeKind === "group"
          ? `?group=${encodeURIComponent(variables.scopeId)}`
          : "";
      await client(
        `/api/admin/enterprise/network/${variables.scopeKind}${query}`,
        {
          method: "DELETE",
          fallback: FALLBACK,
        },
      );
    },
    onSuccess: () => invalidateEnterprise(queryClient),
  });
}

export function checkModelGatewayMutationOptions() {
  return mutationOptions({
    mutationFn: async (): Promise<ModelGatewayProbe> =>
      (
        await client("/api/admin/enterprise/model-gateway/check", {
          method: "POST",
          fallback: "Could not check the model gateway",
        })
      ).json(),
  });
}

/** Stop a member's Bots' computers. Disks are kept; each Bot starts fresh next session. */
export function terminateMemberComputersMutationOptions() {
  return mutationOptions({
    mutationFn: async (
      userId: string,
    ): Promise<{
      stopped: string[];
      failed: { botId: string; reason: string }[];
    }> =>
      (
        await client(
          `/api/admin/enterprise/people/${userId}/terminate-computers`,
          {
            method: "POST",
            fallback: "Could not stop that person's computers",
          },
        )
      ).json(),
  });
}

export function terminateInactiveComputersMutationOptions() {
  return mutationOptions({
    mutationFn: async (): Promise<{ stopped: string[] }> =>
      (
        await client("/api/admin/enterprise/computers/terminate-inactive", {
          method: "POST",
          fallback: "Could not sweep inactive computers",
        })
      ).json(),
  });
}
