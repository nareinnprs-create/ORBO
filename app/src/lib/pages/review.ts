/**
 * Review-before-save client contract (18 §1c). The card and the editor's "Send for
 * review" flow share these calls: restore a receipt, decide, and match the receipt's
 * draft against the draft being reviewed.
 */
import { client } from "@/lib/client";
import type { PageRecord } from "./queries";

export type ReviewDraft = { title: string; content: string; spaceId: string };

export type ReviewedPage = PageRecord & { reviewDraft: ReviewDraft | null };

export type DeletedReview = {
  deleted: true;
  pageId: string;
  spaceId: string;
  reviewDraft: ReviewDraft | null;
};

export const isDeletedReview = (value: unknown): value is DeletedReview =>
  !!value &&
  typeof value === "object" &&
  (value as DeletedReview).deleted === true;

const reviewPath = (threadId: string) =>
  `/api/pages/${encodeURIComponent(threadId)}/reviewed-page`;

/**
 * The receipt endpoint answers `null` when nothing was saved, which `client`'s
 * envelope unwrap refuses (a non-object body is treated as malformed), so the one
 * endpoint that legitimately answers `null` reads its Response directly.
 */
export async function restorePageReview(
  threadId: string,
  toolCallId: string,
): Promise<ReviewedPage | DeletedReview | null> {
  const response = await client(
    `${reviewPath(threadId)}/${encodeURIComponent(toolCallId)}`,
    { fallback: "Could not check whether this draft was saved" },
  );
  if (response.status === 204) return null;
  return (await response.json()) as ReviewedPage | DeletedReview | null;
}

export function matchesReviewedDraft(
  page: { reviewDraft: ReviewDraft | null },
  args: unknown,
): boolean {
  if (!page.reviewDraft) return true;
  if (!args || typeof args !== "object") return false;
  const draft = args as Partial<ReviewDraft>;
  return (
    draft.title === page.reviewDraft.title &&
    draft.content === page.reviewDraft.content &&
    draft.spaceId === page.reviewDraft.spaceId
  );
}

/**
 * Approve-and-save or decline. A previous save that committed without its response
 * arriving is restored first and matched against the draft; a different draft for
 * the same tool call is refused rather than silently overwriting.
 */
export async function decidePageReview(
  threadId: string,
  toolCallId: string,
  args: unknown,
  approved: boolean,
): Promise<ReviewedPage | DeletedReview | null> {
  const previous = await restorePageReview(threadId, toolCallId);
  if (previous) {
    if (!matchesReviewedDraft(previous, args))
      throw new Error(
        "This review was saved with a different draft. Start a new review for the changed draft.",
      );
    return previous;
  }
  if (!approved) return null;
  const draft = args as ReviewDraft;
  const response = await client(reviewPath(threadId), {
    method: "POST",
    body: { ...draft, toolCallId },
    fallback: "Could not save the approved draft.",
  });
  return (await response.json()) as ReviewedPage;
}
