import { useCallback, useState } from "react";
import { z } from "zod";
import { PageReviewCard } from "@/components/pages/review-card";
import {
  useCopilotChatConfiguration,
  useRenderTool,
} from "@/lib/client-runtime";

/**
 * How the `review_space_page` call reads in the transcript.
 *
 * RENDER ONLY, for the same reason as the handoff and escalation lines beside it: the tool runs on
 * the server (`server/src/pages/review-routes.ts`), and the card it draws saves through
 * `/api/pages/:threadId/reviewed-page`, where the owner and Space access are checked at decision
 * time. Without this renderer the call appears as a raw `review_space_page` call with its draft as
 * JSON and no way to approve it; the card is the one place a draft is offered for review.
 *
 * A call whose run already answered (the server stored the draft and the run moved on) cannot be
 * decided any more, so the card is only offered while the call is still executing. The server's
 * own JSON result is not a person's decision and is never drawn as one.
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

export function PageReviewTool() {
  // The thread id the run is in: the card's decide endpoints are `/api/pages/:threadId/...`.
  const threadId = useCopilotChatConfiguration()?.threadId;
  // Calls this person has already decided, so a completed call draws its outcome (saved link,
  // declined, deleted) instead of buttons that would ask the server a second time.
  const [decided, setDecided] = useState<ReadonlyMap<string, boolean>>(
    new Map(),
  );
  const onDecision = useCallback(
    (toolCallId: string, result: { approved: boolean }) => {
      setDecided((current) =>
        new Map(current).set(toolCallId, result.approved),
      );
    },
    [],
  );
  useRenderTool({
    name: "review_space_page",
    parameters,
    render: ({ toolCallId, parameters: given, status, result }) => {
      const draft = reviewDraftFrom(given);
      if (!draft || !threadId) return null;
      const done = status === "complete" || result !== undefined;
      return (
        <PageReviewCard
          decided={done && decided.has(toolCallId)}
          draft={draft}
          onDecision={(decision) => onDecision(toolCallId, decision)}
          threadId={threadId}
          toolCallId={toolCallId}
        />
      );
    },
  });
  return null;
}
