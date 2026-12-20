import { beforeAll, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { installMobileMocks, renderScreen, settle } from "./test-harness";

/**
 * G43 - the mobile render harness, exercised on the settings screen: the screen draws its
 * Preferences heading, the emphasis choices and the "More settings" rows, and a press navigates.
 */

installMobileMocks();

const pushed: string[] = [];
mock.module("expo-router", () => ({
  Redirect: (props: { href: string }) => createElement("Redirect", props),
  router: {
    push: (href: string) => pushed.push(href),
    replace: () => {},
    back: () => {},
  },
  useRouter: () => ({
    push: (href: string) => pushed.push(href),
    replace: () => {},
    back: () => {},
  }),
  useLocalSearchParams: () => ({}),
  Link: (props: { href: string; children?: unknown }) =>
    createElement("Link", props, props.children),
  Stack: { Screen: () => null },
}));

const session = {
  data: { user: { id: "u1", email: "person@orbo.test", role: "user" } },
  isPending: false,
};
mock.module(require.resolve("./auth.ts"), () => ({
  authClient: {
    useSession: () => session,
    getCookie: async () => "",
  },
  serverUrl: "https://orbo.example.test",
  signIn: async () => {},
  signInEnterprise: async () => {},
}));

const apiCalls: Array<{ path: string; method?: string }> = [];
mock.module(require.resolve("./api.ts"), () => ({
  api: async (path: string, input?: { method?: string }) => {
    apiCalls.push({ path, method: input?.method });
    if (path === "/api/settings/preferences") {
      return { preferences: { messageListEmphasis: "thread" } };
    }
    if (path === "/api/settings/instructions") {
      return { instructions: "Be brief." };
    }
    return {};
  },
}));

let SettingsScreen: () => React.ReactElement;

beforeAll(async () => {
  SettingsScreen = (await import("../app/settings/index.tsx")).default;
});

test("the settings screen renders its preferences and the more-settings rows", async () => {
  const view = await renderScreen(createElement(SettingsScreen));
  await settle();
  await settle();

  expect(view.findText("Preferences")).toBe(true);
  expect(view.findText("Message list emphasis")).toBe(true);
  expect(view.findText("Thread title")).toBe(true);
  expect(view.findText("Agent name")).toBe(true);
  expect(view.findText("Notifications")).toBe(true);
  expect(view.findText("Approvals")).toBe(true);
  expect(view.findText("Memory")).toBe(true);
  expect(view.findText("Connected accounts")).toBe(true);
  expect(view.findText("Passwords")).toBe(true);
  expect(view.findText("Standing instructions")).toBe(true);
});

test("pressing a more-settings row navigates to it", async () => {
  const view = await renderScreen(createElement(SettingsScreen));
  await settle();
  await settle();
  pushed.length = 0;
  view.press("Notifications");
  expect(pushed).toContain("/settings/notifications");
});

test("the screen reads the preferences and instructions endpoints", async () => {
  await renderScreen(createElement(SettingsScreen));
  await settle();
  await settle();
  const paths = apiCalls.map((call) => call.path);
  expect(paths).toContain("/api/settings/preferences");
  expect(paths).toContain("/api/settings/instructions");
});
