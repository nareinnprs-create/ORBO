import { expect, test } from "bun:test";
import { starterPromptsForRole } from "./starter-prompts";

test("role-seeded starter prompts follow the web app's role catalogue", () => {
  expect(starterPromptsForRole("admin")).toHaveLength(4);
  expect(starterPromptsForRole("user")).toHaveLength(4);
  expect(starterPromptsForRole("admin")[0]).toContain("Which of my Bots");
  expect(starterPromptsForRole("user")[0]).toBe("What can you help me with?");
});

test("an unknown or missing role offers nothing rather than guessing", () => {
  expect(starterPromptsForRole(undefined)).toEqual([]);
  expect(starterPromptsForRole(null)).toEqual([]);
  expect(starterPromptsForRole("guest")).toEqual([]);
});
