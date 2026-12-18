import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { agentKeys } from "@/lib/agents/queries";
import { AUDIT_VIEWS, auditQuery, EMPTY_FILTERS } from "@/lib/audit/filters";
import { auditKeys } from "@/lib/audit/queries";
import { Route as AuditRoute } from "@/routes/_authed/admin/audit";

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

test("the query keeps a saved view and appends the date and actor filters", () => {
  const query = auditQuery("?eventType=computer.action_refused", {
    from: "2026-01-05",
    to: "2026-01-07",
    actorUserId: "u-1",
  });
  const params = new URLSearchParams(query);
  expect(params.get("eventType")).toBe("computer.action_refused");
  // `from` is the start of the first day, `to` the start of the day after the last one, because
  // the server compares `created_at > from` and `created_at < to`.
  expect(params.get("from")).toBe("2026-01-05T00:00:00.000Z");
  expect(params.get("to")).toBe("2026-01-08T00:00:00.000Z");
  expect(params.get("actorUserId")).toBe("u-1");
});

test("no filters is the empty query, and a reversed date range sends no dates", () => {
  expect(auditQuery("", EMPTY_FILTERS)).toBe("");
  expect(
    auditQuery("", { from: "2026-02-10", to: "2026-02-01", actorUserId: "" }),
  ).toBe("");
  const onlyTo = new URLSearchParams(
    auditQuery("", { from: "", to: "2026-02-01", actorUserId: "  " }),
  );
  expect(onlyTo.get("to")).toBe("2026-02-02T00:00:00.000Z");
  expect(onlyTo.get("actorUserId")).toBeNull();
});

test("the saved views are the ones the page draws, with the Blocked view derived from the outcome list", () => {
  expect(AUDIT_VIEWS.map((view) => view.label)).toEqual([
    "Everything",
    "Computer actions",
    "Blocked",
    "Did not happen",
    "Nobody watching",
  ]);
  expect(AUDIT_VIEWS[2].search).toContain("computer.action_refused");
});

async function renderAudit(rows: Record<string, unknown>[]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  queryClient.setQueryData([...auditKeys.all, ""], { events: rows });
  queryClient.setQueryData(agentKeys.list(false), []);
  const rootRoute = createRootRoute({
    component: AuditRoute.options.component,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await view.findByText("Decision");
  return view;
}

test("the audit page offers date and actor filters and an export that carries them", async () => {
  const view = await renderAudit([
    {
      id: "event-1",
      actorUserId: "u-1",
      initiatorKind: "person",
      initiatorId: null,
      eventType: "computer.action_allowed",
      targetType: "computer",
      targetId: "bot-a",
      payload: {
        bot: "bot-a",
        actor: "person@example.test",
        action: "computer_click",
      },
      createdAt: new Date(0).toISOString(),
    },
  ]);

  const from = view.getByLabelText("From") as HTMLInputElement;
  const to = view.getByLabelText("To") as HTMLInputElement;
  const actor = view.getByLabelText("Started by (person)") as HTMLInputElement;
  fireEvent.input(from, { target: { value: "2026-01-05" } });
  fireEvent.input(to, { target: { value: "2026-01-07" } });
  fireEvent.input(actor, { target: { value: "u-1" } });
  fireEvent.click(view.getByRole("button", { name: "Apply" }));

  await waitFor(() => {
    const exportLink = view.getByRole("link", { name: /Export CSV/ });
    const href = exportLink.getAttribute("href") ?? "";
    expect(href).toContain("from=2026-01-05");
    const params = new URLSearchParams(href.slice(href.indexOf("?")));
    expect(params.get("from")).toBe("2026-01-05T00:00:00.000Z");
    expect(params.get("to")).toBe("2026-01-08T00:00:00.000Z");
    expect(params.get("actorUserId")).toBe("u-1");
    expect(params.get("format")).toBe("csv");
    expect(exportLink.getAttribute("download")).toMatch(
      /^orbo-audit-\d{4}-\d{2}-\d{2}\.csv$/,
    );
  });

  // Clearing puts the view back to the unfiltered query and drops the extra parameters.
  fireEvent.click(view.getByRole("button", { name: "Clear" }));
  await waitFor(() => {
    const href =
      view.getByRole("link", { name: /Export CSV/ }).getAttribute("href") ?? "";
    expect(href).toBe("/api/admin/audit-events?format=csv");
  });
});
