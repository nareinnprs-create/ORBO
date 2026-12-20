import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { PageConversationDrawer } from "@/components/pages/conversation-drawer";
import { PageReviewCard } from "@/components/pages/review-card";
import {
  ReviewSpacePageCall,
  reviewDraftFrom,
  reviewIsPending,
} from "@/lib/copilot/page-review-tool";

/**
 * G22: the `review_space_page` transcript renderer. A complete draft becomes the
 * review card (in the transcript and in the page<->thread drawer); a pending call
 * offers approve/decline; a call whose run already answered draws its outcome with no
 * buttons; a partial draft draws nothing.
 */

const draft = {
  title: "Quarterly brief",
  content: "The findings.",
  spaceId: "space-1",
};

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

test("reviewDraftFrom accepts a complete draft and refuses a partial one", () => {
  expect(reviewDraftFrom(draft)).toEqual(draft);
  expect(reviewDraftFrom({ title: "x" })).toBeNull();
  expect(reviewDraftFrom({ ...draft, spaceId: undefined })).toBeNull();
  expect(reviewDraftFrom(undefined)).toBeNull();
});

test("reviewIsPending is true until the call completes or a result arrives", () => {
  expect(reviewIsPending("executing", undefined)).toBe(true);
  expect(reviewIsPending("inProgress", undefined)).toBe(true);
  expect(reviewIsPending("complete", undefined)).toBe(false);
  expect(reviewIsPending("executing", '{"title":"x"}')).toBe(false);
});

test("a pending call draws the review card with approve and decline", () => {
  const out = renderToStaticMarkup(
    <ReviewSpacePageCall
      decided={false}
      given={draft}
      onDecision={() => undefined}
      result={undefined}
      status="executing"
      threadId="thread-1"
      toolCallId="call-1"
    />,
  );
  expect(out).toContain("Draft for review");
  expect(out).toContain("Quarterly brief");
  expect(out).toContain("Approve &amp; save");
  expect(out).toContain("Decline");
  expect(out).toContain("Nothing is saved until you approve.");
});

test("a call that already answered keeps its outcome and offers no second decision", () => {
  const out = renderToStaticMarkup(
    <ReviewSpacePageCall
      decided={false}
      given={draft}
      onDecision={() => undefined}
      result='{"title":"Quarterly brief"}'
      status="complete"
      threadId="thread-1"
      toolCallId="call-1"
    />,
  );
  expect(out).toContain("Quarterly brief");
  expect(out).toContain("Decided");
  expect(out).not.toContain("Approve &amp; save");
  expect(out).not.toContain("Decline");
});

test("a partial draft draws nothing", () => {
  const out = renderToStaticMarkup(
    <ReviewSpacePageCall
      decided={false}
      given={{ title: "Quarterly brief" }}
      onDecision={() => undefined}
      result={undefined}
      status="executing"
      threadId="thread-1"
      toolCallId="call-1"
    />,
  );
  expect(out).toBe("");
});

test("the drawer renders the review card for the draft's thread", async () => {
  global.fetch = mock(
    async () =>
      new Response(JSON.stringify({ page: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  ) as unknown as typeof fetch;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <PageConversationDrawer
        pageId="draft:call-1"
        threadId="thread-1"
        title={draft.title}
      >
        <PageReviewCard
          decided={false}
          draft={draft}
          threadId="thread-1"
          toolCallId="call-1"
        />
      </PageConversationDrawer>
    </QueryClientProvider>,
  );
  expect(view.getByRole("button", { name: "Conversation" })).toBeTruthy();
  cleanup();
});
