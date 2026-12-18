import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PageReviewCard } from "@/components/pages/review-card";
import { settleReactWork } from "./settle-react-work";

/**
 * Review-before-save card (18 §1a): nothing saved until approve; a receipt that
 * reports the page deleted says so and offers no link; decline writes nothing.
 */

beforeAll(() => {
  GlobalRegistrator.register();
});
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
beforeEach(() => {
  globalThis.fetch = originalFetch;
});

/** happy-dom registers after @testing-library/react's auto-cleanup module ran. */
afterEach(() => {
  document.body.innerHTML = "";
});

const draft = {
  title: "Trip plan",
  content: "Bring lunch",
  spaceId: "space-1",
};

function savedPage() {
  return {
    id: "page-1",
    spaceId: "space-1",
    parentId: null,
    title: draft.title,
    content: draft.content,
    format: "markdown",
    revision: 1,
    sourceThreadId: "thread-1",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    reviewDraft: draft,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderCard(threadId = "thread-1") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <PageReviewCard threadId={threadId} toolCallId="call-1" draft={draft} />
    </QueryClientProvider>,
  );
}

test("approve saves once and shows the saved state", async () => {
  const calls: { method: string; path: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    calls.push({ method: init?.method ?? "GET", path });
    if (init?.method === "POST") return jsonResponse(savedPage(), 201);
    return jsonResponse(null);
  }) as unknown as typeof fetch;

  const view = renderCard();
  expect(view.getByText("Nothing is saved until you approve.")).toBeTruthy();
  await userEvent.click(view.getByRole("button", { name: "Approve & save" }));
  await waitFor(() => expect(view.getByText("Saved")).toBeTruthy());
  expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
    "GET /api/pages/thread-1/reviewed-page/call-1",
    "POST /api/pages/thread-1/reviewed-page",
  ]);
});

test("a deleted receipt says saved, then deleted, with no open-page button", async () => {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST")
      return jsonResponse(
        {
          deleted: true,
          pageId: "page-1",
          spaceId: "space-1",
          reviewDraft: draft,
        },
        201,
      );
    return jsonResponse(null);
  }) as unknown as typeof fetch;

  const view = renderCard();
  await userEvent.click(view.getByRole("button", { name: "Approve & save" }));
  await waitFor(() =>
    expect(view.getByText("Saved, then deleted")).toBeTruthy(),
  );
  expect(view.queryByRole("button", { name: "Open page" })).toBeNull();
});

test("decline writes nothing", async () => {
  const methods: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    return jsonResponse(null);
  }) as unknown as typeof fetch;

  const view = renderCard();
  await userEvent.click(view.getByRole("button", { name: "Decline" }));
  await waitFor(() => expect(view.getByText("Declined")).toBeTruthy());
  expect(methods).toEqual(["GET"]);
});

test("a refusal shows the server's sentence", async () => {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST")
      return jsonResponse(
        { error: "This agent no longer has access to the selected Space." },
        403,
      );
    return jsonResponse(null);
  }) as unknown as typeof fetch;

  const view = renderCard();
  await userEvent.click(view.getByRole("button", { name: "Approve & save" }));
  await waitFor(() =>
    expect(
      view.getByText("This agent no longer has access to the selected Space."),
    ).toBeTruthy(),
  );
});
