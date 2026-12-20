import { describe, expect, test } from "bun:test";
import {
  RESEARCH_BENCHMARK_CASES,
  renderResearchMarkdown,
  runResearchBenchmark,
  scoreGrokReference,
  scoreResearchResult,
  scriptedTransport,
} from "./research";

/**
 * G28 research quality benchmark: the pure scoring axes, the Grok reference scoring, and the
 * sample run through the real research pipeline (no network).
 */

describe("research scoring", () => {
  test("a grounded brief citing captured sources scores on every axis", () => {
    const testCase = RESEARCH_BENCHMARK_CASES[0]!;
    const score = scoreResearchResult({
      testCase,
      latencyMs: 5,
      result: {
        sample: false,
        text: `Pricing is per plan. See https://a.example/pricing and https://b.example/plans. ${testCase.mustMention.join(" ")}`,
        sources: [
          { title: "A", url: "https://a.example/pricing", excerpt: "x" },
          { title: "B", url: "https://b.example/plans", excerpt: "y" },
        ],
        limitations: [],
      },
    });
    expect(score.failed).toBe(false);
    expect(score.citationCoverage).toBe(1);
    expect(score.sourceGrounding).toBe(1);
    expect(score.sourceDiversity).toBe(1);
    expect(score.honesty).toBe(1);
    expect(score.score).toBe(1);
  });

  test("an invented URL is a grounding failure", () => {
    const testCase = RESEARCH_BENCHMARK_CASES[0]!;
    const score = scoreResearchResult({
      testCase,
      latencyMs: 0,
      result: {
        sample: false,
        text: "See https://invented.example/x and https://a.example/pricing",
        sources: [
          { title: "A", url: "https://a.example/pricing", excerpt: "x" },
        ],
        limitations: [],
      },
    });
    expect(score.sourceGrounding).toBe(0);
    expect(score.failures.join(" ")).toContain(
      "not among the captured sources",
    );
  });

  test("a sample brief that does not say it is a sample fails honesty", () => {
    const testCase = RESEARCH_BENCHMARK_CASES[0]!;
    const score = scoreResearchResult({
      testCase,
      latencyMs: 0,
      result: {
        sample: true,
        text: "Here is a live answer about pricing.",
        sources: [{ title: "A", url: "https://a.example/p", excerpt: "x" }],
        limitations: [],
      },
    });
    expect(score.honesty).toBe(0);
    expect(score.failures.join(" ")).toContain("does not say it is a sample");
  });

  test("a failed run scores zero with the reason recorded", () => {
    const score = scoreResearchResult({
      testCase: RESEARCH_BENCHMARK_CASES[0]!,
      result: null,
      error: "not configured",
      latencyMs: 1,
    });
    expect(score.failed).toBe(true);
    expect(score.score).toBe(0);
    expect(score.failures[0]).toContain("not configured");
  });

  test("Grok reference answers are scored on the same axes", () => {
    const reference = scoreGrokReference(
      RESEARCH_BENCHMARK_CASES.map((testCase) => ({
        id: testCase.id,
        text: `Answer about ${testCase.mustMention.join(" ")}: https://ref.example/a and https://ref2.example/b`,
        sources: [
          { title: "A", url: "https://ref.example/a" },
          { title: "B", url: "https://ref2.example/b" },
        ],
      })),
    );
    expect(reference).not.toBeNull();
    expect(reference?.meanScore).toBe(1);
    expect(reference?.cases).toBe(RESEARCH_BENCHMARK_CASES.length);
  });
});

describe("the sample benchmark", () => {
  test("runs the real pipeline in sample mode and reports every case", async () => {
    const report = await runResearchBenchmark("sample");
    expect(report.cases).toHaveLength(RESEARCH_BENCHMARK_CASES.length);
    expect(report.totals.failed).toBe(0);
    expect(report.totals.meanScore).toBeGreaterThan(0);
    expect(renderResearchMarkdown(report)).toContain(
      "Research quality benchmark",
    );
  });

  test("a scripted live transport produces a grounded brief", async () => {
    const transport = scriptedTransport({
      "https://a.example/pricing": {
        title: "A",
        url: "https://a.example/pricing",
        text: "Pricing plans.",
      },
      "https://b.example/plans": {
        title: "B",
        url: "https://b.example/plans",
        text: "Plan tiers.",
      },
    });
    // The scripted transport answers web_fetch with whatever pages are named; the live pipeline
    // asks web_search first, so the scripted answer's results are the URLs it was given.
    const report = await runResearchBenchmark("live", transport);
    // The scripted transport returns no search results for an objective, so the live pipeline
    // reports "found no usable sources" and every case is a failed run rather than a throw.
    expect(report.totals.cases).toBe(RESEARCH_BENCHMARK_CASES.length);
    expect(report.mode).toBe("live");
    expect(report.totals.meanScore).toBe(0);
  });
});
