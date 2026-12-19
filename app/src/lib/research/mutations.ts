import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import {
  type ResearchMode,
  type ResearchStartResult,
  researchKeys,
} from "./queries";

export type StartResearchInput = {
  objective: string;
  botId: string;
  mode: ResearchMode;
  requestedUrls?: string[];
};

/**
 * Start one research request. The server answers 200 for a succeeded run and 502 for a failed
 * one, both with the same envelope: a failed run is a receipt to show, not a transport error. Only
 * a body without the envelope (a validation refusal, an unavailable route) throws.
 */
export async function startResearch(
  input: StartResearchInput,
): Promise<ResearchStartResult> {
  const response = await fetch("/api/research", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json().catch(() => null)) as
    | (Partial<ResearchStartResult> & { error?: string })
    | null;
  if (body?.task && body.run && body.receipt) {
    return {
      task: body.task,
      run: body.run,
      receipt: body.receipt,
      result: body.result ?? null,
    };
  }
  throw new Error(body?.error ?? "That research request could not be started.");
}

export function startResearchMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: startResearch,
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: researchKeys.all }),
  });
}
