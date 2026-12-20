/**
 * G41 - role-seeded starter prompts for the desktop's last setup screen, mirroring the web app's
 * `starterPromptsFor` (app/src/components/channels/starter-prompts.tsx) and the Rust
 * `always_on::starter_prompts` so all three agree on what a new person is offered.
 *
 * An unknown role offers nothing rather than guessing.
 */
const ADMIN_PROMPTS = [
  "Which of my Bots need something from me right now?",
  "Draft a short update for my team about this week's work.",
  "Plan my day: what should I look at first?",
  "Remember that our all-hands is every Thursday at 10.",
] as const;

const USER_PROMPTS = [
  "What can you help me with?",
  "Plan my day: what should I look at first?",
  "Remember that I prefer short answers with next steps.",
  "Help me draft a message I've been putting off.",
] as const;

export function starterPromptsForRole(
  role: string | null | undefined,
): readonly string[] {
  if (role === "admin") return ADMIN_PROMPTS;
  if (role === "user") return USER_PROMPTS;
  return [];
}
