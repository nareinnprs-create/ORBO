/**
 * The marketplace shelves and role-based onboarding for connectors (G23).
 *
 * Two things, one file, because they answer one question from two sides: what a person in a role
 * is likely to want first, and which connectors this deployment has reviewed for that role. The
 * starter prompts are static text shipped with the build (no model call, no network): a role pick
 * on the onboarding wizard and on the Plugins page shows them, and a prompt is a normal message
 * the person sends from the composer.
 *
 * Every connector named in a role's `recommended` list must exist in the catalogue; the test
 * pins that so a renamed or removed entry cannot leave a role pointing at nothing.
 */
import { CATALOGUE, type JobRole } from "./catalogue";

export type { JobRole };

/** The order roles are shown in, on the wizard and on the Plugins page. */
export const JOB_ROLES: readonly JobRole[] = Object.freeze([
  "engineer",
  "pm",
  "designer",
  "marketer",
  "data",
  "researcher",
  "educator",
  "operations",
]);

export type RolePack = {
  role: JobRole;
  label: string;
  /** One sentence about what the pack is for. */
  summary: string;
  /** Three to five starter prompts the person can send as-is. */
  starterPrompts: readonly string[];
  /** Catalogue keys recommended for the role, in the order to try them. */
  recommended: readonly string[];
};

export const ROLE_PACKS: readonly RolePack[] = Object.freeze([
  {
    role: "engineer",
    label: "Engineer",
    summary: "Code review, pull requests, debugging and repo questions.",
    starterPrompts: Object.freeze([
      "Review the open pull requests in my repositories and flag anything risky.",
      "Summarise what changed on the main branch this week.",
      "Find issues labelled bug that are unassigned and suggest who should take them.",
      "Draft a release note from the merged pull requests since the last tag.",
    ]),
    recommended: Object.freeze(["github", "gitlab", "notion", "parallel"]),
  },
  {
    role: "pm",
    label: "Product manager",
    summary: "Specs, roadmaps, meeting follow-ups and status updates.",
    starterPrompts: Object.freeze([
      "Turn these rough notes into a one-page product spec with open questions.",
      "Draft a weekly status update for stakeholders from my notes and meetings.",
      "Summarise my last Zoom meeting and list the decisions and owners.",
      "Write acceptance criteria for this feature idea.",
    ]),
    recommended: Object.freeze(["notion", "calendar", "zoom", "google-drive"]),
  },
  {
    role: "designer",
    label: "Designer",
    summary: "Feedback synthesis, critique notes and handoff documentation.",
    starterPrompts: Object.freeze([
      "Summarise the feedback from these user interviews into themes.",
      "Write a critique of this screen against usability heuristics.",
      "Draft handoff notes for a developer from this design description.",
      "Turn this flow into a step-by-step spec a developer can build from.",
    ]),
    recommended: Object.freeze(["notion", "google-drive", "zoom"]),
  },
  {
    role: "marketer",
    label: "Marketer",
    summary: "Campaign drafts, research, email and customer follow-ups.",
    starterPrompts: Object.freeze([
      "Draft three subject lines and a short email for this campaign.",
      "Research what competitors are saying about this topic and cite sources.",
      "Write a LinkedIn post announcing this launch in our brand voice.",
      "Summarise this week's campaign metrics from the sheet I share.",
    ]),
    recommended: Object.freeze(["gmail", "parallel", "zoho-crm", "calendar"]),
  },
  {
    role: "data",
    label: "Data",
    summary: "Numbers, reports, spreadsheet questions and source checking.",
    starterPrompts: Object.freeze([
      "Explain what this dataset shows in five bullet points.",
      "Check these figures against public sources and cite where they come from.",
      "Draft a short report from this table, including caveats.",
      "Suggest the next three questions this data should answer.",
    ]),
    recommended: Object.freeze([
      "parallel",
      "google-drive",
      "quickbooks",
      "zoho-books",
    ]),
  },
  {
    role: "researcher",
    label: "Researcher",
    summary: "Source-grounded research briefs with citations and limitations.",
    starterPrompts: Object.freeze([
      "Research this question and give me a brief with sources.",
      "Compare the three main approaches to this problem with citations.",
      "Find recent primary sources on this topic and summarise what they agree on.",
      "List the open questions and gaps in the sources you found.",
    ]),
    recommended: Object.freeze([
      "parallel",
      "parallel-authenticated",
      "notion",
      "google-drive",
    ]),
  },
  {
    role: "educator",
    label: "Educator",
    summary: "Lesson plans, explanations, rubrics and study material.",
    starterPrompts: Object.freeze([
      "Write a 45-minute lesson plan on this topic with an activity.",
      "Explain this concept three ways: to a child, a beginner, and an expert.",
      "Draft a grading rubric for this assignment.",
      "Turn these notes into ten quiz questions with answers.",
    ]),
    recommended: Object.freeze([
      "parallel",
      "google-drive",
      "calendar",
      "zoom",
    ]),
  },
  {
    role: "operations",
    label: "Operations",
    summary: "Scheduling, invoices, people requests and cross-team follow-ups.",
    starterPrompts: Object.freeze([
      "Draft an email to reschedule this meeting with two alternatives.",
      "Summarise the open invoices and who owes what.",
      "Write a checklist for onboarding a new team member.",
      "Turn my notes from this week into tasks with owners and due dates.",
    ]),
    recommended: Object.freeze([
      "gmail",
      "calendar",
      "quickbooks",
      "zoho-books",
      "workday",
      "zoom",
    ]),
  },
]);

export function rolePack(role: string): RolePack | null {
  return ROLE_PACKS.find((pack) => pack.role === role) ?? null;
}

/** Whether a string names a role the marketplace knows. */
export function isJobRole(value: unknown): value is JobRole {
  return typeof value === "string" && JOB_ROLES.includes(value as JobRole);
}

/**
 * Catalogue keys recommended for a role: the pack's ordered list filtered to entries this build
 * actually ships, then any other catalogue entry tagged with the role. Deduplicated, in order.
 */
export function recommendedForRole(role: JobRole): string[] {
  const pack = rolePack(role);
  const shipped = new Set(CATALOGUE.map((entry) => entry.key));
  const out: string[] = [];
  for (const key of pack?.recommended ?? []) {
    if (shipped.has(key) && !out.includes(key)) out.push(key);
  }
  for (const entry of CATALOGUE) {
    if (entry.roles?.includes(role) && !out.includes(entry.key))
      out.push(entry.key);
  }
  return out;
}
