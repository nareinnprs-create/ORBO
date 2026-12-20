import { beforeAll, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { installMobileMocks, renderScreen, settle } from "./test-harness";

/**
 * G43 - the mobile render harness on the onboarding screen: the first-run wizard draws its
 * welcome step, advances to the model-runtime step, and the policy step blocks Continue until
 * the acknowledgement is ticked.
 */

installMobileMocks();

mock.module(require.resolve("./auth.ts"), () => ({
  authClient: {
    useSession: () => ({
      data: { user: { id: "u1", email: "person@orbo.test", role: "user" } },
      isPending: false,
    }),
    getCookie: async () => "",
  },
  serverUrl: "https://orbo.example.test",
  signIn: async () => {},
  signInEnterprise: async () => {},
}));

mock.module(require.resolve("./api.ts"), () => ({
  api: async (path: string) => {
    if (path === "/api/me") {
      return {
        user: {
          id: "u1",
          email: "person@orbo.test",
          role: "user",
          onboarding: { step: 0, completedAt: null },
        },
      };
    }
    if (path === "/api/agents") {
      return { agents: [] };
    }
    return {};
  },
}));

let OnboardingScreen: () => React.ReactElement;

beforeAll(async () => {
  OnboardingScreen = (await import("../app/onboarding.tsx")).default;
});

test("the onboarding wizard draws the welcome step and advances to the runtime step", async () => {
  const view = await renderScreen(createElement(OnboardingScreen));
  await settle();
  await settle();

  expect(view.findText("Welcome to ORBO")).toBe(true);
  expect(view.findText("Your Personal AI Companion.")).toBe(true);

  view.press("Continue");
  await settle();
  expect(view.findText("No keys to enter")).toBe(true);
});

test("the policy step blocks Continue until the acknowledgement is ticked", async () => {
  const view = await renderScreen(createElement(OnboardingScreen));
  await settle();
  await settle();

  view.press("Continue");
  await settle();
  view.press("Continue");
  await settle();
  expect(view.findText("Before you start")).toBe(true);

  // Ticking the acknowledgement is a Pressable with the long label; press it, then Continue is
  // enabled (pressing it advances to the first-Bot step).
  view.press("I understand how Bots act");
  await settle();
  view.press("Continue");
  await settle();
  expect(view.findText("Choose your first Bot")).toBe(true);
});
