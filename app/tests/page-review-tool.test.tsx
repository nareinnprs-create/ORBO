import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PageReviewCard } from "@/components/pages/review-card";
import { reviewDraftFrom } from "@/lib/copilot/page-review-tool";

/**
 * The `review_space_page` transcript renderer: the draft a Bot streams becomes the review card
 * that approves it, and a draft that has not fully arrived (or a call that is already complete)
 * draws no approve/decline buttons.
 */

const draft = {
  title: "Quarterly brief",
  content: "The findings.",
  spaceId: "space-1",
};

test("reviewDraftFrom accepts a complete draft and refuses a partial one", () => {
  expect(reviewDraftFrom(draft)).toEqual(draft);
  expect(reviewDraftFrom({ title: "x" })).toBeNull();
  expect(reviewDraftFrom({ ...draft, spaceId: undefined })).toBeNull();
  expect(reviewDraftFrom(undefined)).toBeNull();
});

test("an executing call draws the review card with approve and decline", () => {
  const out = renderToStaticMarkup(
    createElement(PageReviewCard, {
      draft,
      threadId: "thread-1",
      toolCallId: "call-1",
    }),
  );
  expect(out).toContain("Draft for review");
  expect(out).toContain("Quarterly brief");
  expect(out).toContain("Approve &amp; save");
  expect(out).toContain("Decline");
  expect(out).toContain("Nothing is saved until you approve.");
});

test("a decided call keeps its outcome and offers no second decision", () => {
  const out = renderToStaticMarkup(
    createElement(PageReviewCard, {
      decided: true,
      draft,
      threadId: "thread-1",
      toolCallId: "call-1",
    }),
  );
  expect(out).toContain("Quarterly brief");
  expect(out).toContain("Decided");
  expect(out).not.toContain("Approve &amp; save");
  expect(out).not.toContain("Decline");
});
