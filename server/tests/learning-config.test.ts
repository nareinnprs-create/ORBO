import { expect, test } from "bun:test";
import { loadConfig } from "../src/config";

const environment = {
  DATABASE_URL: "postgres://orbo:orbo@localhost:5432/orbo",
  KEY_ENCRYPTION_KEY: "b3BlbmJvdC1wcm9kdWN0aW9uLXRlc3Qta2V5LTMyMzI=",
  ORBO_INTELLIGENCE_API_URL: "https://api.intelligence.copilotkit.ai",
  ORBO_INTELLIGENCE_GATEWAY_WS_URL: "wss://realtime.intelligence.copilotkit.ai",
  ORBO_INTELLIGENCE_API_KEY: "test-project-key",
  ORBO_SINGLE_USER: "true",
};

test("Learning is optional at startup even if a revision was left behind", () => {
  expect(loadConfig(environment).learning).toBeUndefined();
  expect(
    loadConfig({ ...environment, ORBO_LEARNING_SKILLS_REVISION: "old" })
      .learning,
  ).toBeUndefined();
});

test("an operator can seed a validated default and optional opaque revision", () => {
  expect(
    loadConfig({
      ...environment,
      ORBO_LEARNING_CONTAINER_ID: " support-learning ",
      ORBO_LEARNING_SKILLS_REVISION: "revision-1",
    }).learning,
  ).toEqual({ containerId: "support-learning", revision: "revision-1" });
  expect(() =>
    loadConfig({
      ...environment,
      ORBO_LEARNING_CONTAINER_ID: "Bad--Id",
    }),
  ).toThrow("ORBO_LEARNING_CONTAINER_ID");
});
