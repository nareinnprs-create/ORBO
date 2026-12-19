import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { type Person, peopleKeys } from "./queries";

const FALLBACK = "Could not update that person";

function invalidatePeople(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: peopleKeys.all });
}

export function setPersonRoleMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: {
      userId: string;
      role: "admin" | "user";
    }): Promise<Person> =>
      client(`/api/admin/people/${variables.userId}/role`, "person", {
        method: "POST",
        body: { role: variables.role },
        fallback: FALLBACK,
      }),
    onSuccess: () => invalidatePeople(queryClient),
  });
}

export type DsrEraseResult = {
  userId: string;
  email: string;
  accountRemoved: boolean;
  erased: Record<string, number>;
};

/**
 * Data-subject erasure for one person. `confirmEmail` must be their address; `includeAccount`
 * true also deletes the user row and everything that cascades from it (the audit trail is kept).
 */
export function erasePersonDataMutationOptions() {
  return mutationOptions({
    mutationFn: (variables: {
      userId: string;
      confirmEmail: string;
      includeAccount: boolean;
    }): Promise<DsrEraseResult> =>
      client(
        `/api/admin/enterprise/people/${encodeURIComponent(variables.userId)}/dsr/erase`,
        "erased",
        {
          method: "POST",
          body: {
            confirmEmail: variables.confirmEmail,
            includeAccount: variables.includeAccount,
          },
          fallback: "The erasure could not be completed.",
        },
      ),
  });
}

/**
 * Remove somebody's access, or give it back.
 *
 * One mutation rather than two, because the row is a single decision with two directions and the
 * screen renders the same control either way.
 */
export function setPersonAccessMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: {
      userId: string;
      revoked: boolean;
    }): Promise<Person> =>
      client(`/api/admin/people/${variables.userId}/access`, "person", {
        method: "POST",
        body: { revoked: variables.revoked },
        fallback: FALLBACK,
      }),
    onSuccess: () => invalidatePeople(queryClient),
  });
}
