import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { StarterPrompts } from "@/components/channels/starter-prompts";
import { SurveyPrompt, surveyKeys } from "@/components/feedback/survey-prompt";
import { AnnouncementBanner } from "@/components/layout/announcement-banner";
import { DegradedBanner } from "@/components/layout/degraded-banner";
import { authKeys } from "@/lib/auth/queries";
import { healthKeys } from "@/lib/health/queries";
import { auditA11y, expectNoA11yViolations } from "./a11y-audit";
import { settleReactWork } from "./settle-react-work";

/**
 * G45 - the a11y audit, exercised on both sides: it catches the classic violations, and the
 * shell's own banners/prompts are clean under it.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function freshClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

test("the audit catches missing alt text, unlabeled controls and duplicate ids", () => {
  const host = document.createElement("div");
  host.innerHTML = `
    <img src="/x.png">
    <button></button>
    <input type="text">
    <div id="dup"></div><div id="dup"></div>
    <div tabindex="3">positive</div>
  `;
  const violations = auditA11y(host);
  const rules = violations.map((v) => v.rule);
  expect(rules).toContain("image-alt");
  expect(rules).toContain("name-role");
  expect(rules).toContain("label");
  expect(rules).toContain("duplicate-id");
  expect(rules).toContain("tabindex");
});

test("the audit catches a heading jump and a focusable control inside aria-hidden", () => {
  const host = document.createElement("div");
  host.innerHTML = `
    <h1>Title</h1>
    <h3>Skipped a level</h3>
    <div aria-hidden="true"><button>Hidden</button></div>
  `;
  const rules = auditA11y(host).map((v) => v.rule);
  expect(rules).toContain("heading-order");
  expect(rules).toContain("aria-hidden-focus");
});

test("well-formed markup has no violations", () => {
  const host = document.createElement("div");
  host.innerHTML = `
    <main>
      <h1>Title</h1>
      <h2>Section</h2>
      <img src="/x.png" alt="A picture">
      <button type="button">Do it</button>
      <label for="field">Name</label><input id="field" type="text">
    </main>
  `;
  expectNoA11yViolations(host);
});

test("the degraded banner is accessible", async () => {
  const queryClient = freshClient();
  queryClient.setQueryData(healthKeys.report(), {
    ok: false,
    degraded: [{ name: "database" }],
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <DegradedBanner />
    </QueryClientProvider>,
  );
  await view.findByRole("alert");
  expectNoA11yViolations(view.container);
});

test("the announcement banner is accessible", async () => {
  const queryClient = freshClient();
  global.fetch = (async () =>
    Response.json({
      announcements: [
        {
          id: "a1",
          title: "Notice",
          body: "Body text",
          expiresAt: null,
          createdAt: "",
        },
      ],
    })) as unknown as typeof fetch;
  const view = render(
    <QueryClientProvider client={queryClient}>
      <AnnouncementBanner />
    </QueryClientProvider>,
  );
  await view.findByTestId("announcement-banner");
  expectNoA11yViolations(view.container);
});

test("the survey prompt is accessible", async () => {
  const queryClient = freshClient();
  queryClient.setQueryData(surveyKeys.availability(), [
    {
      category: "pulse",
      label: "Periodic pulse",
      scale: "score",
      cooldownMs: 1000,
      available: true,
      lastAnsweredAt: null,
    },
  ]);
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SurveyPrompt />
    </QueryClientProvider>,
  );
  await view.findByTestId("survey-prompt");
  expectNoA11yViolations(view.container);
});

test("the starter prompts are accessible", async () => {
  const queryClient = freshClient();
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "u1",
    email: "a@b.test",
    name: "A",
    image: null,
    role: "user",
    onboarding: null,
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <StarterPrompts onPick={() => {}} />
    </QueryClientProvider>,
  );
  await view.findByText("What can you help me with?");
  expectNoA11yViolations(view.container);
});
