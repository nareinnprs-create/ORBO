import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { AppHotkeys } from "@/lib/hotkeys/app-hotkeys";
import {
  formatHotkey,
  getHotkey,
  HOTKEYS,
  matchesHotkey,
} from "@/lib/hotkeys/hotkeys";

/**
 * G45 - the app-wide shortcut registry and the actions bound to it.
 *
 * The registry is the single source of truth: the settings page draws `HOTKEYS` and the listeners
 * match `getHotkey(id).combo`, so a binding and its label cannot drift apart.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

function press(init: KeyboardEventInit) {
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        ...init,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

test("every shortcut has a unique id, a label, a description and a combo", () => {
  const ids = HOTKEYS.map((hotkey) => hotkey.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const hotkey of HOTKEYS) {
    expect(hotkey.label.length).toBeGreaterThan(0);
    expect(hotkey.description.length).toBeGreaterThan(0);
    expect(formatHotkey(hotkey.combo).length).toBeGreaterThan(0);
  }
  expect(ids).toContain("new-chat");
  expect(ids).toContain("focus-search");
  expect(ids).toContain("open-settings");
  expect(ids).toContain("toggle-sidebar");
});

test("the new shortcuts match their combos and nothing else", () => {
  // `mod` is Cmd on a Mac and Ctrl elsewhere; happy-dom's platform decides which, so drive the
  // same key the registry says it is on this machine.
  const modKeys = (combo: { key: string; mod?: boolean }) => {
    // `mod` is Cmd on a Mac and Ctrl elsewhere; the module read the platform once at import, so
    // ask it which one it chose through the same formatter the settings page draws.
    const parts = formatHotkey(combo);
    return parts.includes("Ctrl") ? { ctrlKey: true } : { metaKey: true };
  };
  const base = { shiftKey: false, altKey: false };
  const focusSearch = getHotkey("focus-search").combo;
  expect(
    matchesHotkey(
      {
        key: "k",
        ...base,
        ...modKeys(focusSearch),
      } as unknown as KeyboardEvent,
      focusSearch,
    ),
  ).toBe(true);
  expect(
    matchesHotkey(
      { key: "k", ...base } as unknown as KeyboardEvent,
      focusSearch,
    ),
  ).toBe(false);
  const openSettings = getHotkey("open-settings").combo;
  expect(
    matchesHotkey(
      {
        key: ",",
        ...base,
        ...modKeys(openSettings),
      } as unknown as KeyboardEvent,
      openSettings,
    ),
  ).toBe(true);
});

test("the focus-search shortcut focuses the channel search box", async () => {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <AppHotkeys />
        <input aria-label="Search channels" id="orbo-channel-search" />
      </>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(<RouterProvider router={router} />);
  const input = (await view.findByLabelText(
    "Search channels",
  )) as HTMLInputElement;
  input.blur();
  expect(document.activeElement).not.toBe(input);

  // The listener matches the combo via `matchesHotkey`, whose `isMac` was read at import; use the
  // same formatter-driven modifier the registry test uses.
  const parts = formatHotkey(getHotkey("focus-search").combo);
  press({
    key: "k",
    code: "KeyK",
    ...(parts.includes("Ctrl") ? { ctrlKey: true } : { metaKey: true }),
  });
  expect(document.activeElement).toBe(input);
});

test("the open-settings shortcut navigates to settings", async () => {
  const rootRoute = createRootRoute({ component: () => <AppHotkeys /> });
  const home = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <p>Home</p>,
  });
  const settings = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: () => <p>Settings</p>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([home, settings]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));

  const parts = formatHotkey(getHotkey("open-settings").combo);
  press({
    key: ",",
    code: "Comma",
    ...(parts.includes("Ctrl") ? { ctrlKey: true } : { metaKey: true }),
  });
  await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
});
