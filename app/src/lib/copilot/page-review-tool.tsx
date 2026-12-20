import { useEffect, useRef } from "react";
import { z } from "zod";
import { PageReviewCard } from "@/components/pages/review-card";
import {
  useCopilotChatConfiguration,
  useCopilotKit,
  useRenderTool,
} from "@/lib/client-runtime";

/**
 * How the `review_space_page` call reads in the transcript (G22).
 *
 * RENDER ONLY, for the same reason as the handoff and escalation lines beside it: the tool runs on
 * the server (`server/src/pages/review-routes.ts`), and the card it draws saves through
 * `/api/pages/:threadId/reviewed-page`, where the owner and Space access are checked at decision
 * time. Without this renderer the call appears as a raw `review_space_page` call with its draft as
 * JSON and no way to approve it; the card is the one place a draft is offered for review.
 *
 * WHY THE RENDERER IS ALSO REGISTERED ON THE CORE: a server-side tool is answered by the runtime,
 * so the call is in flight for a moment and complete the instant the runtime answers — often
 * before React's passive effects have registered the `useRenderTool` renderer. The direct
 * registration runs in a layout effect (before paint) so the card is in the registry for the
 * in-flight render; `useRenderTool` stays as the ordinary registration and is the same renderer.
 *
 * The card is offered while the call is still executing or its result has not arrived; a call
 * whose run already answered cannot be decided any more and draws no approve/decline buttons.
 */
const parameters = z.object({
  spaceId: z.string(),
  title: z.string(),
  content: z.string(),
});

/** The draft as a review card can use it, or null when the call has not streamed one yet. */
export function reviewDraftFrom(
  given: Record<string, unknown> | undefined,
): { title: string; content: string; spaceId: string } | null {
  if (
    !given ||
    typeof given.title !== "string" ||
    typeof given.content !== "string" ||
    typeof given.spaceId !== "string"
  ) {
    return null;
  }
  return { title: given.title, content: given.content, spaceId: given.spaceId };
}

/** A call is still decidable while it has not completed and no result has arrived. */
export function reviewIsPending(
  status: string | undefined,
  result: unknown,
): boolean {
  return status !== "complete" && result === undefined;
}

/** The transcript renderer component, shared by the registry entry and tests. */
export function ReviewSpacePageCall({
  threadId,
  toolCallId,
  given,
  status,
  result,
  decided,
  onDecision,
}: {
  threadId: string;
  toolCallId: string;
  given: Record<string, unknown> | undefined;
  status: string | undefined;
  result: unknown;
  decided: boolean;
  onDecision: (decision: { approved: boolean }) => void;
}) {
  const draft = reviewDraftFrom(given);
  if (!draft) return null;
  const pending = reviewIsPending(status, result);
  return (
    <PageReviewCard
      decided={!pending || decided}
      draft={draft}
      onDecision={(decision) => onDecision(decision)}
      threadId={threadId}
      toolCallId={toolCallId}
    />
  );
}

export function PageReviewTool() {
  // The thread id the run is in: the card's decide endpoints are `/api/pages/:threadId/...`.
  const threadId = useCopilotChatConfiguration()?.threadId;
  const { copilotkit } = useCopilotKit();
  // Calls this person has already decided, kept in a ref so the registered renderer always reads
  // the latest without re-registering (which would churn the registry on every decision).
  const decided = useRef<ReadonlyMap<string, boolean>>(new Map());
  const recordDecision = (
    toolCallId: string,
    decision: { approved: boolean },
  ) => {
    decided.current = new Map(decided.current).set(
      toolCallId,
      decision.approved,
    );
  };
  useRenderTool({
    name: "review_space_page",
    parameters,
    render: ({ toolCallId, parameters: given, status, result }) => {
      if (!threadId) return null;
      return (
        <ReviewSpacePageCall
          decided={decided.current.has(toolCallId)}
          given={given as Record<string, unknown> | undefined}
          onDecision={(decision) => recordDecision(toolCallId, decision)}
          result={result}
          status={status}
          threadId={threadId}
          toolCallId={toolCallId}
        />
      );
    },
  });

  // Register directly on the core before paint so the card exists for the in-flight
  // render; `useRenderTool` above stays the ordinary registration of the same renderer.
  // The registry entry is rebuilt only when the core or the thread changes; the
  // decision map lives in a ref, so the handler reads the latest without re-registering.
  useEffect(() => {
    if (!threadId) return;
    const remember = (toolCallId: string, decision: { approved: boolean }) => {
      decided.current = new Map(decided.current).set(
        toolCallId,
        decision.approved,
      );
    };
    copilotkit.addHookRenderToolCall({
      name: "review_space_page",
      args: parameters,
      render: (props) => (
        <ReviewSpacePageCall
          decided={decided.current.has(props.toolCallId)}
          given={props.args as Record<string, unknown> | undefined}
          onDecision={(decision) => remember(props.toolCallId, decision)}
          result={props.result}
          status={props.status}
          threadId={threadId}
          toolCallId={props.toolCallId}
        />
      ),
    });
    return () => {
      copilotkit.removeHookRenderToolCall("review_space_page");
    };
  }, [copilotkit, threadId]);

  return null;
}
