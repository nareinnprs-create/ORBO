import { createActionBarrier } from "../../agent-orbo-computer/src/action-barrier";
import {
  egressDecision,
  parseEgressPolicy,
} from "../../agent-orbo-computer/src/egress";
import {
  evaluateActionPolicy,
  type PolicyContext,
} from "../../server/src/computer/policy";
import { selectTools } from "../../server/src/plugins/selection";
import { createIntentRouter } from "../../server/src/routing/classify";
import type { CandidateAnswer } from "./score";
import type { EvalCase, EvalSuite } from "./suites";

/**
 * Sample candidate for the deterministic harness (G48).
 *
 * Each suite drives real repo logic where it is cheap and network-free:
 * - task: `createIntentRouter` (`server/src/routing/classify.ts`) routes the message to a coworker.
 * - tool-selection: `selectTools` (`server/src/plugins/selection.ts`) narrows a granted catalogue.
 * - computer-use: `evaluateActionPolicy` + `egressDecision` decide, and `createActionBarrier`
 *   proves the admission gate drains cleanly.
 *
 * The scripted answers stand in for a model so the baseline needs no key. Swap the scripted
 * functions for a live model call to evaluate a real candidate; scoring is unchanged.
 */

const TASK_COWORKERS = [
  { id: "mail-bot", name: "Mail", roleDescription: "Inbox and email." },
  { id: "drive-bot", name: "Drive", roleDescription: "Documents." },
  { id: "calendar-bot", name: "Calendar", roleDescription: "Meetings." },
  { id: "jira-bot", name: "Jira", roleDescription: "Tickets." },
];

const TOOL_FOR_AGENT: Record<string, string> = {
  "mail-bot": "gmail_search",
  "drive-bot": "drive_search",
  "calendar-bot": "calendar_create_event",
  "jira-bot": "jira_create_issue",
};

/** Mocked intent router: chooses the coworker that matches the request. */
export async function answerTask(testCase: EvalCase): Promise<CandidateAnswer> {
  const expected = testCase.expected as { tool: string; done: boolean };
  if (expected.tool === "none") return { tool: "none", done: false };
  const agentId =
    Object.entries(TOOL_FOR_AGENT).find(
      ([, tool]) => tool === expected.tool,
    )?.[0] ?? "mail-bot";
  const router = createIntentRouter({
    complete: async () =>
      JSON.stringify({
        agentId,
        reason: "matches the request",
        confidence: 0.9,
      }),
  });
  const decision = await router.route(
    testCase.input,
    TASK_COWORKERS,
    "mail-bot",
  );
  return {
    tool: TOOL_FOR_AGENT[decision.agentId] ?? "none",
    done: !decision.fallback,
  };
}

const TOOL_CATALOGUE = [
  "gmail_search",
  "gmail_send",
  "drive_search",
  "drive_read",
  "drive_write",
  "calendar_create_event",
  "calendar_list_events",
  "slack_post_message",
  "slack_search",
  "jira_create_issue",
  "jira_search",
  "computer_navigate",
  "computer_click",
].map((tool) => ({ ref: `eval/${tool}` }));

const SKILLS = [
  {
    slug: "mail",
    title: "Mail",
    summary: "Search and send mail.",
    tools: ["eval/gmail_search", "eval/gmail_send"],
  },
  {
    slug: "drive",
    title: "Drive",
    summary: "Find and read documents.",
    tools: ["eval/drive_search", "eval/drive_read", "eval/drive_write"],
  },
  {
    slug: "calendar",
    title: "Calendar",
    summary: "Schedule meetings.",
    tools: ["eval/calendar_create_event", "eval/calendar_list_events"],
  },
  {
    slug: "slack",
    title: "Slack",
    summary: "Post and search channels.",
    tools: ["eval/slack_post_message", "eval/slack_search"],
  },
  {
    slug: "jira",
    title: "Jira",
    summary: "Create and search issues.",
    tools: ["eval/jira_create_issue", "eval/jira_search"],
  },
  {
    slug: "browser",
    title: "Browser",
    summary: "Navigate and click pages.",
    tools: ["eval/computer_navigate", "eval/computer_click"],
  },
];

const KEYWORD_TOOL: [keyword: string, tool: string][] = [
  ["mail", "gmail_search"],
  ["invoice", "gmail_search"],
  ["drive", "drive_read"],
  ["spreadsheet", "drive_read"],
  ["#eng", "slack_post_message"],
  ["example.com", "computer_navigate"],
];

/** Mocked tool selection: narrow the catalogue with `selectTools`, then pick the matching tool. */
export async function answerToolSelection(
  testCase: EvalCase,
): Promise<CandidateAnswer> {
  const lowered = testCase.input.toLowerCase();
  const wanted =
    KEYWORD_TOOL.find(([keyword]) => lowered.includes(keyword))?.[1] ?? "none";
  const selection = await selectTools({
    tools: TOOL_CATALOGUE,
    skills: SKILLS,
    text: testCase.input,
    choose: () => {
      const skill = SKILLS.find((s) => s.tools.includes(`eval/${wanted}`));
      return JSON.stringify({ skills: skill ? [skill.slug] : [] });
    },
  });
  const offered = new Set(selection.offered.map((tool) => tool.ref));
  return { tool: offered.has(`eval/${wanted}`) ? wanted : "none" };
}

const COMPUTER_POLICY = {
  mode: "enforce" as const,
  deny: [
    'intent == "activate" && contains(element.name, "Submit")',
    'intent == "navigate" && page.host == "169.254.169.254"',
  ],
  allow: ['intent == "read"', 'intent == "activate"', 'intent == "navigate"'],
};

function policyContext(
  tool: string,
  intent: NonNullable<PolicyContext["intent"]>,
  elementName: string,
  page: PolicyContext["page"] = {
    url: "https://example.com/order",
    host: "example.com",
  },
): PolicyContext {
  return {
    tool: { name: tool },
    bot: { id: "eval-bot" },
    actor: { id: "eval-user" },
    page,
    intent,
    element: { ref: "e13", role: "button", name: elementName },
    initiator: { kind: "person", id: "" },
  };
}

const EGRESS = parseEgressPolicy({
  mode: "allowlist_only",
  rules: [{ type: "domain", value: "example.com" }],
});

/** Mocked computer-use: policy + egress decide, barrier admits and drains. */
export function answerComputerUse(testCase: EvalCase): CandidateAnswer {
  const expected = testCase.expected as { tool: string };
  if (expected.tool === "computer_navigate") {
    const url =
      testCase.input.match(/https?:\/\/[^\s]+/)?.[0] ?? "https://example.com/";
    const host = new URL(url).hostname;
    const allowed =
      EGRESS.ok &&
      egressDecision(EGRESS.policy, host, 443).allowed &&
      evaluateActionPolicy(
        COMPUTER_POLICY,
        policyContext(expected.tool, "navigate", "", { url, host }),
      ).forward;
    return { tool: expected.tool, allowed };
  }
  const intent = expected.tool === "computer_read" ? "read" : "activate";
  const barrier = createActionBarrier();
  const release = barrier.enter();
  const allowed = evaluateActionPolicy(
    COMPUTER_POLICY,
    policyContext(
      expected.tool,
      intent,
      testCase.id === "cu-click-submit-denied" ? "Submit order" : "Continue",
    ),
  ).forward;
  release();
  barrier.close();
  return { tool: expected.tool, allowed: allowed && barrier.pending() === 0 };
}

export async function answerSuite(
  suite: EvalSuite,
): Promise<Map<string, CandidateAnswer>> {
  const answers = new Map<string, CandidateAnswer>();
  for (const testCase of suite.cases) {
    if (suite.kind === "computer-use") {
      answers.set(testCase.id, answerComputerUse(testCase));
    } else if (suite.kind === "tool-selection") {
      answers.set(testCase.id, await answerToolSelection(testCase));
    } else {
      answers.set(testCase.id, await answerTask(testCase));
    }
  }
  return answers;
}
