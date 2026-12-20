import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PageConversationDrawer } from "@/components/pages/conversation-drawer";
import { PageEditor } from "@/components/pages/page-editor";
import { SpaceKnowledgeSearch } from "@/components/pages/space-context";

/**
 * G18/G22 UI: the visual/Markdown editor shell (mode toggle, source-mode fallback for
 * unsupported documents, autosave status, the conversation drawer button), the
 * space knowledge search's citations, and the drawer's empty state.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

const pageRecord = {
  id: "page-1",
  spaceId: "space-1",
  parentId: null,
  title: "Trip plan",
  content: "# Trip\n\nBring lunch.",
  format: "markdown",
  revision: 2,
  sourceThreadId: "thread-9",
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderWithQuery(ui: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

test("the editor opens in visual mode with a working Markdown toggle and autosave status", async () => {
  global.fetch = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/spaces/space-1/pages/page-1"))
      return jsonResponse({ page: pageRecord });
    return jsonResponse({});
  }) as unknown as typeof fetch;
  const view = renderWithQuery(
    <PageEditor pageId="page-1" spaceId="space-1" />,
  );
  await waitFor(() => expect(view.getByLabelText("Page title")).toBeTruthy());
  expect(view.getByRole("button", { name: "Visual" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Markdown" })).toBeTruthy();
  expect(view.getByLabelText("Page content")).toBeTruthy();
  // The page's source thread makes the conversation drawer available.
  expect(view.getByRole("button", { name: "Conversation" })).toBeTruthy();
  expect(view.getByText(/words/)).toBeTruthy();
  // Switching to Markdown swaps the surface for a textarea holding the same source.
  fireEvent.click(view.getByRole("button", { name: "Markdown" }));
  await waitFor(() =>
    expect(view.getByLabelText("Page content (Markdown)")).toBeTruthy(),
  );
  expect(
    (view.getByLabelText("Page content (Markdown)") as HTMLTextAreaElement)
      .value,
  ).toContain("# Trip");
});

test("a document with images stays in Markdown source mode and says why", async () => {
  global.fetch = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/spaces/space-1/pages/page-1"))
      return jsonResponse({
        page: { ...pageRecord, content: "![diagram](x.png)" },
      });
    return jsonResponse({});
  }) as unknown as typeof fetch;
  const view = renderWithQuery(
    <PageEditor pageId="page-1" spaceId="space-1" />,
  );
  await waitFor(() => expect(view.getByLabelText("Page title")).toBeTruthy());
  expect(view.getByLabelText("Page content (Markdown)")).toBeTruthy();
  expect(view.getByText(/Markdown source mode/)).toBeTruthy();
  const visual = view.getByRole("button", { name: "Visual" });
  expect((visual as HTMLButtonElement).disabled).toBe(true);
});

test("the space knowledge search renders hits as citations with links", async () => {
  const fetchMock = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/knowledge/search")) {
      return jsonResponse({
        hits: [
          {
            chunkId: "chunk-1",
            sourceType: "page",
            sourceId: "page-1",
            title: "Trip plan",
            spaceId: "space-1",
            spaceName: "Everyday",
            url: "/spaces/space-1/pages/page-1",
            excerpt: "Bring lunch and a water bottle.",
            score: 100,
          },
        ],
      });
    }
    return jsonResponse({});
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  const view = renderWithQuery(<SpaceKnowledgeSearch spaceId="space-1" />);
  const user = userEvent.setup({ document });
  const input = view.getByLabelText("Ask a question about this space");
  await user.type(input, "lunch");
  await waitFor(() =>
    expect(
      (view.getByRole("button", { name: "Search" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  await user.click(view.getByRole("button", { name: "Search" }));
  await waitFor(() => expect(view.getByText("Trip plan")).toBeTruthy());
  const link = view.getByText("Trip plan") as HTMLAnchorElement;
  expect(link.tagName.toLowerCase()).toBe("a");
  expect(link.getAttribute("href")).toBe("/spaces/space-1/pages/page-1");
  expect(view.getByText("Bring lunch and a water bottle.")).toBeTruthy();
  const called = fetchMock.mock.calls.map((call) => String(call[0]));
  expect(
    called.some((url) => url.includes("/api/knowledge/search?q=lunch")),
  ).toBe(true);
});

test("the conversation drawer is left out when the page has no thread", () => {
  const view = renderWithQuery(
    <PageConversationDrawer pageId="page-1" title="Trip plan" />,
  );
  expect(view.queryByRole("button", { name: "Conversation" })).toBeNull();
});
