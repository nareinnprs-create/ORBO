import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ResearchPanel } from "@/components/research/research-panel";
import { settleReactWork } from "./settle-react-work";

/**
 * The Research screen (WS-04): start a research request, show the brief with its sources and
 * warnings, and list recent runs.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const BRIEF = {
  sample: false,
  text: "Research brief: Battery trends\n\n1. Example — https://a.example/1",
  sources: [
    {
      title: "Example",
      url: "https://a.example/1",
      excerpt: "alpha evidence",
    },
  ],
  limitations: [
    "Some requested sources could not be read; coverage is incomplete.",
  ],
};

type Call = { method: string; url: string; body: unknown };

function serving(options: { runs?: unknown[]; failStart?: boolean } = {}) {
  const calls: Call[] = [];
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    if (url === "/api/research" && method === "POST") {
      if (options.failStart) {
        return Response.json(
          { error: "Live research is not configured on this deployment." },
          { status: 400 },
        );
      }
      return Response.json(
        {
          task: { id: "t1", key: "research:actor-1:abc", status: "succeeded" },
          run: { id: "r1", status: "succeeded", error: null },
          receipt: {
            id: "e1",
            title: "Research brief ready",
            detail: "Read 1 source(s)",
          },
          result: BRIEF,
        },
        { status: 200 },
      );
    }
    if (url === "/api/research" && method === "GET") {
      return Response.json({ runs: options.runs ?? [] });
    }
    if (url.startsWith("/api/agents")) {
      return Response.json({ agents: [{ id: "diya", name: "DIYA" }] });
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
  return calls;
}

function draw() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ResearchPanel />
    </QueryClientProvider>,
  );
}

test("lists recent runs with their brief, sources and warnings", async () => {
  serving({
    runs: [
      {
        task: {
          id: "t0",
          key: "research:actor-1:old",
          status: "succeeded",
          createdAt: "2026-12-19T00:00:00.000Z",
          scheduledFor: "2026-12-19T00:00:00.000Z",
        },
        run: { id: "r0", status: "succeeded", error: null },
        receipt: { id: "e0", title: "Research brief ready", detail: "{}" },
        brief: BRIEF,
      },
    ],
  });
  const view = draw();
  expect(
    await view.findByRole("heading", { name: "Research brief ready" }),
  ).toBeTruthy();
  expect(view.getAllByText(/Battery trends/).length).toBeGreaterThan(0);
  expect(view.getAllByText("Example").length).toBeGreaterThan(0);
  expect(view.getAllByText("Warnings").length).toBeGreaterThan(0);
  expect(view.getAllByText(/coverage is incomplete/).length).toBeGreaterThan(0);
  expect(
    view.getAllByRole("link", { name: "Example" })[0]?.getAttribute("href"),
  ).toBe("https://a.example/1");
});

test("starts a research request with the chosen Bot and shows the returned brief", async () => {
  const calls = serving();
  const view = draw();
  await view.findByText(/No research yet/);
  const user = userEvent.setup({ document });
  await user.type(
    view.getByLabelText("Objective"),
    "What is new in batteries?",
  );
  await user.click(view.getByRole("button", { name: /Start research/ }));
  expect(await view.findByText("Research brief ready")).toBeTruthy();
  const post = calls.find(
    (call) => call.url === "/api/research" && call.method === "POST",
  );
  expect(post?.body).toEqual({
    objective: "What is new in batteries?",
    botId: "diya",
    mode: "sample",
  });
});

test("shows the server's refusal when a live request is not configured", async () => {
  serving({ failStart: true });
  const view = draw();
  await view.findByText(/No research yet/);
  const user = userEvent.setup({ document });
  await user.type(view.getByLabelText("Objective"), "Read a page");
  await user.click(view.getByRole("button", { name: /Start research/ }));
  expect(await view.findByText(/Live research is not configured/)).toBeTruthy();
});
