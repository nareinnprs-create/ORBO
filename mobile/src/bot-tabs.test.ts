import { expect, test } from "bun:test";
import {
  attentionSummary,
  audienceSummary,
  needsInput,
  needsOnboarding,
  onboardingRoster,
  reaFamilies,
  toggleMember,
} from "./bot-tabs";
import { notificationDestination } from "./links";

test("REA tools group by family, read-safe families first", () => {
  const tool = (name: string) => ({
    serverId: "rea",
    name,
    description: "",
    inputSchema: {},
    ref: `rea/${name}`,
    effect: "write" as const,
    destructive: false,
    grantedTo: [],
  });
  const families = reaFamilies([
    tool("frida_attach"),
    tool("native_decompile"),
    tool("session_open"),
  ]);
  expect(families.map((group) => group.family)).toEqual([
    "native",
    "session",
    "frida",
  ]);
  expect(families.map((group) => group.readSafe)).toEqual([true, true, false]);
  expect(families[1].label).toBe("Sessions");
  expect(families[2].tools[0].ref).toBe("rea/frida_attach");
});

test("onboarding is needed only when a deployment tracks it and it is unfinished", () => {
  expect(needsOnboarding(null)).toBe(false);
  expect(needsOnboarding(undefined)).toBe(false);
  expect(needsOnboarding({ completedAt: "2026-01-01T00:00:00Z" })).toBe(false);
  expect(needsOnboarding({ completedAt: null })).toBe(true);
});

test("the onboarding roster offers up to four public Bots somebody else owns", () => {
  const bots = Array.from({ length: 6 }, (_, index) => ({
    id: `bot-${index}`,
    name: `Bot ${index}`,
    mine: index === 0,
    canManage: false,
    visibility: (index === 1 ? "private" : "public") as "public" | "private",
  }));
  expect(onboardingRoster(bots).map((bot) => bot.id)).toEqual([
    "bot-2",
    "bot-3",
    "bot-4",
    "bot-5",
  ]);
});

test("a group keeps the order Bots were picked and toggling removes one", () => {
  expect(toggleMember([], "a")).toEqual(["a"]);
  expect(toggleMember(["a"], "b")).toEqual(["a", "b"]);
  expect(toggleMember(["a", "b"], "a")).toEqual(["b"]);
});

test("what needs the person counts questions, approvals and hand-offs", () => {
  expect(needsInput({ questions: 1, approvals: 2, handoffs: 0 })).toBe(3);
  expect(
    attentionSummary({ questions: 1, approvals: 2, handoffs: 0, unread: 4 }),
  ).toBe("1 question, 2 approvals, 4 unread");
});

test("an audience summary counts people and groups", () => {
  expect(audienceSummary(undefined)).toBe("Not published");
  expect(audienceSummary({ audience: "team" })).toBe("The whole team");
  expect(
    audienceSummary({
      audience: "people",
      people: ["a@example.test"],
      groups: ["eng", "sales"],
    }),
  ).toBe("1 person, 2 groups");
});

test("a sign-in request notification opens the private sign-in form", () => {
  expect(
    notificationDestination({ url: "orbo://sign-in?requestId=req-1" }),
  ).toEqual({ pathname: "/sign-in", params: { requestId: "req-1" } });
  expect(notificationDestination({ url: "orbo://sign-in" })).toBeNull();
  expect(
    notificationDestination({
      url: "orbo://conversation?channelId=c1&requestId=req-1",
    }),
  ).toEqual({
    pathname: "/conversation",
    params: { channelId: "c1", requestId: "req-1" },
  });
});
