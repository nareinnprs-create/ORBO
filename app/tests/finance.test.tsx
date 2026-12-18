import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  EXAMPLE_TRANSACTIONS,
  FinancePanel,
  formatAmount,
} from "@/components/finance/finance-panel";
import { settleReactWork } from "./settle-react-work";

/**
 * The Finance screen (F-07/F-08/F-09): CSV import, categorized summary card,
 * savings-goal sheet, and the goals list with the two fixed milestones.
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

const REPORT = {
  income: 4200,
  spending: 98.89,
  saved: 4101.11,
  count: 4,
  categories: [
    { name: "Food", amount: 85.9 },
    { name: "Fun", amount: 12.99 },
  ],
  transactions: [
    {
      id: "row-2",
      date: "2026-09-01",
      description: "Salary",
      amount: -4200,
      category: "Income",
    },
    {
      id: "row-3",
      date: "2026-09-02",
      description: "Groceries",
      amount: 82.4,
      category: "Food",
    },
  ],
  period: { from: "2026-09-01", to: "2026-09-04" },
  amountConvention:
    "Positive expenses; negative income. Values use the source currency; no currency conversion.",
};

const GOAL = {
  id: "goal-1",
  agentId: "diya",
  channelId: "channel-1",
  title: "Finances: Savings goal",
  instruction: "Category: Finances. Inspired by 4 transactions · 98.89 spent",
  status: "active",
  milestones: [
    {
      id: "choose-savings-target",
      title: "Choose a savings target",
      done: false,
    },
    {
      id: "review-spending-weekly",
      title: "Review spending each week",
      done: false,
    },
  ],
  updatedAt: "2026-10-09T10:00:00Z",
};

type Call = { method: string; url: string; body: unknown };

function serving(options: { importStatus?: number; goals?: unknown[] } = {}) {
  const calls: Call[] = [];
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    if (url === "/api/finance/imports" && method === "POST") {
      return Response.json(
        {
          key: "k1",
          task: { id: "t1", key: "finance-import:k1", status: "succeeded" },
          run: { id: "r1", status: "succeeded", error: null },
          receipt: {
            id: "e1",
            title: "Spending tracker",
            detail: "4 transactions · 98.89 spent",
          },
          report: REPORT,
        },
        { status: options.importStatus ?? 201 },
      );
    }
    if (url === "/api/finance/savings-goals" && method === "GET") {
      return Response.json({ goals: options.goals ?? [] });
    }
    if (url === "/api/finance/savings-goals" && method === "POST") {
      return Response.json({ goal: GOAL }, { status: 201 });
    }
    if (url.startsWith("/api/responsibilities/") && method === "PUT") {
      return Response.json({
        responsibility: {
          ...GOAL,
          milestones: GOAL.milestones.map((milestone, index) =>
            index === 0 ? { ...milestone, done: true } : milestone,
          ),
        },
      });
    }
    if (url.startsWith("/api/channels")) {
      return Response.json({
        channels: [
          {
            id: "channel-1",
            name: "Finance desk",
            agentIds: ["diya"],
            active: true,
            summary: null,
            lastMessage: null,
            lastMessageAgentId: null,
            createdAt: "2026-10-09T10:00:00Z",
            pinned: false,
            lastReadAt: null,
          },
        ],
        nextCursor: null,
      });
    }
    if (url.startsWith("/api/agents")) {
      return Response.json({ agents: [{ id: "diya", name: "DIYA" }] });
    }
    return Response.json({ goals: [] });
  }) as unknown as typeof fetch;
  return calls;
}

function draw() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <FinancePanel />
    </QueryClientProvider>,
  );
}

test("money prints with two decimals and grouping, never a converted currency", () => {
  expect(formatAmount(4101.11)).toBe("4,101.11");
  expect(formatAmount(-4200)).toBe("-4,200.00");
  expect(formatAmount(98.9)).toBe("98.90");
});

test("imports the example CSV and renders the categorized summary card", async () => {
  const calls = serving();
  const view = draw();
  await view.findByText(/No savings goals yet/);
  const user = userEvent.setup({ document });
  await user.click(
    view.getByRole("button", { name: "Try example transactions" }),
  );
  await user.click(view.getByRole("button", { name: /Import CSV/ }));
  expect(await view.findByText("Spending tracker")).toBeTruthy();
  expect(view.getByText("4,200.00")).toBeTruthy();
  expect(view.getByText("4,101.11")).toBeTruthy();
  expect(view.getByText("Food")).toBeTruthy();
  expect(
    view.getByRole("progressbar", { name: "Food: 87% of spending" }),
  ).toBeTruthy();
  expect(view.getByText(/no currency conversion/)).toBeTruthy();
  const post = calls.find((call) => call.url === "/api/finance/imports");
  expect(post?.method).toBe("POST");
  const body = post?.body as { csv: string; key: string } | undefined;
  expect(body?.csv).toBe(EXAMPLE_TRANSACTIONS);
  expect(typeof body?.key).toBe("string");
});

test("an invalid CSV shows the server's row-carrying reason, not a summary", async () => {
  serving({ importStatus: 422 });
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/finance/imports") {
      return Response.json(
        {
          key: "k1",
          task: { id: "t1", key: "finance-import:k1", status: "failed" },
          run: { id: "r1", status: "failed", error: "Row 2 needs an ISO date" },
          receipt: {
            id: "e1",
            title: "Import failed",
            detail:
              "That CSV could not be imported: Row 2 needs an ISO date and a plain amount with at most two decimal places",
          },
          report: null,
        },
        { status: 422 },
      );
    }
    return Response.json({ goals: [] });
  }) as unknown as typeof fetch;
  const view = draw();
  const user = userEvent.setup({ document });
  await user.click(
    view.getByRole("button", { name: "Try example transactions" }),
  );
  await user.click(view.getByRole("button", { name: /Import CSV/ }));
  expect((await view.findByRole("alert")).textContent).toContain(
    "Row 2 needs an ISO date",
  );
  expect(view.queryByText("Spending tracker")).toBeNull();
});

test("saves the summary as a savings goal through the delegate sheet", async () => {
  const calls = serving();
  const view = draw();
  await view.findByText(/No savings goals yet/);
  const user = userEvent.setup({ document });
  await user.click(
    view.getByRole("button", { name: "Try example transactions" }),
  );
  await user.click(view.getByRole("button", { name: /Import CSV/ }));
  await user.click(
    await view.findByRole("button", { name: /Save as savings goal/ }),
  );
  // The sheet portals out of the component tree, so it is found on the document.
  await waitFor(() =>
    expect(document.body.textContent).toContain("Save a savings goal"),
  );
  await user.selectOptions(view.getByLabelText("Conversation"), "channel-1");
  await user.selectOptions(view.getByLabelText("Bot"), "diya");
  await user.click(view.getByRole("button", { name: "Save savings goal" }));
  expect(await view.findByText("Saved in Goals.")).toBeTruthy();
  const post = calls.find(
    (call) =>
      call.url === "/api/finance/savings-goals" && call.method === "POST",
  );
  expect(post?.body).toEqual({
    agentId: "diya",
    channelId: "channel-1",
    source: "4 transactions · 98.89 spent",
    title: "",
  });
});

test("lists savings goals with both fixed milestones and checks one", async () => {
  const calls = serving({ goals: [GOAL] });
  const view = draw();
  expect(await view.findByText("Finances: Savings goal")).toBeTruthy();
  expect(view.getByText("Choose a savings target")).toBeTruthy();
  expect(view.getByText("Review spending each week")).toBeTruthy();
  const user = userEvent.setup({ document });
  await user.click(
    view.getByRole("checkbox", { name: /Choose a savings target/ }),
  );
  const put = calls.find(
    (call) => call.method === "PUT" && call.url.includes("/milestones/"),
  );
  expect(put?.url).toBe(
    "/api/responsibilities/goal-1/milestones/choose-savings-target",
  );
  expect(put?.body).toEqual({ done: true });
});

test("a goals read failure is shown as an alert, not an empty list", async () => {
  global.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === "/api/finance/savings-goals") {
      return Response.json({ error: "Storage unavailable" }, { status: 503 });
    }
    return Response.json({ goals: [] });
  }) as unknown as typeof fetch;
  const view = draw();
  expect((await view.findByRole("alert")).textContent).toContain(
    "Storage unavailable",
  );
});
