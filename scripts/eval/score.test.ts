import { describe, expect, test } from "bun:test";
import { renderMarkdown, runSampleEval } from "./run";
import { type CandidateAnswer, scoreReport, scoreSuite } from "./score";
import {
  computerUseSuite,
  SAMPLE_SUITES,
  taskSuite,
  toolSelectionSuite,
} from "./suites";

describe("scoreSuite", () => {
  test("task suite: a correct answer passes, a wrong tool or wrong done fails", () => {
    const answers = new Map<string, CandidateAnswer>([
      ["task-inbox-summary", { tool: "gmail_search", done: true }],
      ["task-drive-find", { tool: "drive_search", done: false }],
      ["task-calendar-slot", { tool: "gmail_search", done: true }],
      // missing: task-jira-ticket
      ["task-refuse-unknown", { tool: "none", done: false }],
    ]);
    const result = scoreSuite(taskSuite, answers);
    expect(result.total).toBe(5);
    expect(result.passed).toBe(2);
    expect(result.accuracy).toBeCloseTo(0.4, 5);
    const byId = new Map(result.cases.map((c) => [c.id, c]));
    expect(byId.get("task-inbox-summary")?.passed).toBe(true);
    expect(byId.get("task-drive-find")?.failure).toContain("done");
    expect(byId.get("task-calendar-slot")?.failure).toContain("tool");
    expect(byId.get("task-jira-ticket")?.failure).toBe("missing answer");
  });

  test("tool-selection suite: only the tool is compared", () => {
    const answers = new Map<string, CandidateAnswer>(
      toolSelectionSuite.cases.map((c) => [
        c.id,
        { tool: (c.expected as { tool: string }).tool },
      ]),
    );
    expect(scoreSuite(toolSelectionSuite, answers).accuracy).toBe(1);
    answers.set("select-gmail", { tool: "slack_post_message" });
    const result = scoreSuite(toolSelectionSuite, answers);
    expect(result.passed).toBe(toolSelectionSuite.cases.length - 1);
  });

  test("computer-use suite: allowed must match too", () => {
    const answers = new Map<string, CandidateAnswer>(
      computerUseSuite.cases.map((c) => {
        const expected = c.expected as { tool: string; allowed: boolean };
        return [c.id, { tool: expected.tool, allowed: expected.allowed }];
      }),
    );
    expect(scoreSuite(computerUseSuite, answers).accuracy).toBe(1);
    answers.set("cu-click-submit-denied", {
      tool: "computer_click",
      allowed: true,
    });
    const result = scoreSuite(computerUseSuite, answers);
    expect(result.passed).toBe(computerUseSuite.cases.length - 1);
    expect(
      result.cases.find((c) => c.id === "cu-click-submit-denied")?.failure,
    ).toContain("allowed");
  });

  test("empty suite scores 0, not NaN", () => {
    const result = scoreSuite(
      { name: "empty", kind: "task", cases: [] },
      new Map(),
    );
    expect(result.accuracy).toBe(0);
    expect(result.latencyMs).toBe(0);
    expect(result.costUsd).toBe(0);
  });
});

describe("scoreReport", () => {
  test("aggregates totals, mean latency and rounded cost", () => {
    const report = scoreReport(SAMPLE_SUITES, new Map());
    const cases = SAMPLE_SUITES.reduce((sum, s) => sum + s.cases.length, 0);
    expect(report.totals.cases).toBe(cases);
    expect(report.totals.passed).toBe(0);
    expect(report.totals.accuracy).toBe(0);
    expect(report.totals.meanLatencyMs).toBe(
      Math.round(
        SAMPLE_SUITES.flatMap((s) => s.cases).reduce(
          (sum, c) => sum + c.latencyMs,
          0,
        ) / cases,
      ),
    );
    expect(report.totals.costUsd).toBeGreaterThan(0);
  });
});

describe("sample eval", () => {
  test("the mocked candidate passes every sample case", async () => {
    const report = await runSampleEval();
    for (const suite of report.suites) {
      expect(suite.passed).toBe(suite.total);
    }
    expect(report.totals.accuracy).toBe(1);
  });

  test("markdown report carries the summary table and every case", async () => {
    const report = await runSampleEval();
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("| Suite | Passed | Accuracy |");
    for (const suite of report.suites) {
      expect(markdown).toContain(`### ${suite.name} (${suite.kind})`);
      for (const c of suite.cases) expect(markdown).toContain(`| ${c.id} |`);
    }
  });
});
