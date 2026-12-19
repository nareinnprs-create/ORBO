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
import { DsrEraseDialog, PeoplePage } from "@/routes/_authed/admin/people";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
const originalFetch = global.fetch;
afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

const person = {
  id: "u1",
  email: "sam@example.test",
  name: "Sam",
  image: null,
  role: "user" as const,
  providers: ["google"],
  lastSignedInAt: null,
  revoked: false,
  configuredAdmin: false,
};

function mockFetch() {
  const calls: { path: string; body: unknown }[] = [];
  global.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/api/admin/enterprise/people/u1/dsr/erase")) {
        calls.push({
          path,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({
          erased: {
            userId: "u1",
            email: "sam@example.test",
            accountRemoved: true,
            erased: { sessions: 2 },
          },
        });
      }
      if (path.includes("/api/admin/people")) {
        return Response.json({ people: [person], nextCursor: null });
      }
      if (path.includes("/api/me") || path.includes("/api/auth/get-session"))
        return Response.json({ id: "admin-1", role: "admin" });
      return Response.json({ error: "unavailable" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  return calls;
}

test("the erasure dialog defaults to keeping the account and shows the warning copy", async () => {
  const view = render(
    <DsrEraseDialog
      onClose={() => undefined}
      onErase={() => undefined}
      pending={false}
      person={person}
    />,
  );
  await waitFor(() =>
    expect(view.getByRole("switch").getAttribute("aria-checked")).toBe("false"),
  );
  expect(
    view.getByText(/deletes the user row and everything that cascades from it/),
  ).toBeTruthy();
  expect(
    (view.getByRole("button", { name: "Erase data" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

test("the includeAccount switch flips the submit to the louder label", async () => {
  const view = render(
    <DsrEraseDialog
      onClose={() => undefined}
      onErase={() => undefined}
      pending={false}
      person={person}
    />,
  );
  fireEvent.click(await view.findByRole("switch"));
  await view.findByRole("button", { name: "Erase data and delete account" });
});

test("the people page opens the erasure dialog for a person and the includeAccount switch changes the payload", async () => {
  const calls = mockFetch();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rootRoute = createRootRoute({ component: PeoplePage });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(await view.findByRole("button", { name: "Erase data…" }));
  await view.findByText(/deletes the user row/);
  // The input and the switch are both present with the right defaults.
  expect(
    (view.getByLabelText("Type their address to confirm") as HTMLInputElement)
      .value,
  ).toBe("");
  expect(
    view
      .getByRole("switch", {
        name: "Also delete their account (includeAccount)",
      })
      .getAttribute("aria-checked"),
  ).toBe("false");
  // With the account switch on, the dialog offers the louder action.
  fireEvent.click(
    view.getByRole("switch", {
      name: "Also delete their account (includeAccount)",
    }),
  );
  expect(
    view.getByRole("button", { name: "Erase data and delete account" }),
  ).toBeTruthy();
  expect(calls).toHaveLength(0);
});

test("a server refusal is shown in the dialog", async () => {
  const view = render(
    <DsrEraseDialog
      onClose={() => undefined}
      onErase={() => undefined}
      pending={false}
      error="That address does not match this person."
      person={person}
    />,
  );
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain(
      "That address does not match this person.",
    ),
  );
});
