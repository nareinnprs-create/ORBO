import { expect, test } from "bun:test";
import {
  activityMeta,
  attentionSummary,
  audienceSummary,
  connectorName,
  connectorTools,
  groupBusy,
  needsInput,
  needsOnboarding,
  onboardingRoster,
  reaFamilies,
  resetLines,
  starterPromptsForRole,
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

test("reset lines skip empty kinds and pluralize", () => {
  const plan = {
    conversations: 1,
    sharedConversationsKept: 2,
    memorySources: 0,
    memories: 3,
    routines: 0,
    responsibilities: 0,
    followUps: 1,
    formedMemories: 0,
    backgroundResearch: 0,
    standingApprovals: 2,
  };
  expect(resetLines(plan)).toEqual([
    "1 conversation",
    "3 imported memories",
    "1 scheduled follow-up",
    "2 standing permissions",
  ]);
  expect(
    resetLines({
      ...plan,
      conversations: 0,
      memories: 0,
      followUps: 0,
      standingApprovals: 0,
    }),
  ).toEqual([]);
});

test("activity meta names the kind and state", () => {
  expect(
    activityMeta({
      id: "a",
      kind: "handoff",
      title: "Ask Research",
      detail: null,
      status: "running",
      at: "2026-01-01T00:00:00Z",
      channelId: null,
      needsYou: false,
      stoppable: true,
      cancellable: false,
    }),
  ).toBe("Delegated task · running");
  expect(
    activityMeta({
      id: "b",
      kind: "approval",
      title: "Send email",
      detail: "needs a look",
      status: "waiting",
      at: "2026-01-01T00:00:00Z",
      channelId: null,
      needsYou: true,
      stoppable: false,
      cancellable: false,
    }),
  ).toBe("Approval · needs you · needs a look");
});

test("connector tools group by server and strip the vendor prefix", () => {
  const connectors = connectorTools({
    tools: [
      {
        ref: "notion/notion_search",
        toolName: "notion_search",
        description: "",
      },
      { ref: "notion/create_page", toolName: "create_page", description: "" },
      { ref: "google-drive/list_files", description: "" },
    ],
    skills: [],
  });
  expect([...connectors.keys()]).toEqual(["notion", "google-drive"]);
  expect(connectors.get("notion")).toEqual(["Search", "create page"]);
  expect(connectors.get("google-drive")).toEqual(["list files"]);
  expect(connectorName("google-drive")).toBe("Google Drive");
});

test("a group is busy while a message is running or queued", () => {
  expect(groupBusy(undefined)).toBe(false);
  expect(groupBusy([{ status: "completed" }])).toBe(false);
  expect(groupBusy([{ status: "completed" }, { status: "queued" }])).toBe(true);
  expect(groupBusy([{ status: "running" }])).toBe(true);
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

test("role-seeded starter prompts follow the web app's role catalogue", () => {
  expect(starterPromptsForRole("admin")).toHaveLength(4);
  expect(starterPromptsForRole("user")).toHaveLength(4);
  expect(starterPromptsForRole("admin")[0]).toContain("Which of my Bots");
  expect(starterPromptsForRole("user")[0]).toBe("What can you help me with?");
  expect(starterPromptsForRole(undefined)).toEqual([]);
  expect(starterPromptsForRole("guest")).toEqual([]);
});
