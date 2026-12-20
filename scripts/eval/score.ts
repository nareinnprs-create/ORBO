import type { EvalCase, EvalSuite } from "./suites";

/**
 * Pure scoring for the eval harness (G48).
 *
 * A candidate is `{ tool, done?, allowed? }` per case; the suite's kind decides which fields are
 * compared. Everything here is deterministic so the report can be committed as a baseline.
 */

export type CandidateAnswer = {
  tool: string;
  done?: boolean;
  allowed?: boolean;
};

export type CaseResult = {
  id: string;
  passed: boolean;
  latencyMs: number;
  costUsd: number;
  expected: unknown;
  actual: CandidateAnswer | undefined;
  failure?: string;
};

export type SuiteResult = {
  name: string;
  kind: EvalSuite["kind"];
  total: number;
  passed: number;
  /** 0..1; passed / total (0 when the suite has no cases). */
  accuracy: number;
  latencyMs: number;
  costUsd: number;
  cases: CaseResult[];
};

function compare(
  suite: EvalSuite,
  testCase: EvalCase,
  actual: CandidateAnswer | undefined,
): string | undefined {
  if (!actual) return "missing answer";
  const expected = testCase.expected as Record<string, unknown>;
  if (actual.tool !== expected.tool)
    return `tool: expected ${String(expected.tool)}, got ${actual.tool}`;
  if (suite.kind === "task" && actual.done !== expected.done)
    return `done: expected ${String(expected.done)}, got ${String(actual.done)}`;
  if (suite.kind === "computer-use" && actual.allowed !== expected.allowed)
    return `allowed: expected ${String(expected.allowed)}, got ${String(actual.allowed)}`;
  return undefined;
}

export function scoreSuite(
  suite: EvalSuite,
  answers: ReadonlyMap<string, CandidateAnswer>,
): SuiteResult {
  const cases: CaseResult[] = suite.cases.map((testCase) => {
    const actual = answers.get(testCase.id);
    const failure = compare(suite, testCase, actual);
    return {
      id: testCase.id,
      passed: failure === undefined,
      latencyMs: testCase.latencyMs,
      costUsd: testCase.costUsd,
      expected: testCase.expected,
      actual,
      ...(failure ? { failure } : {}),
    };
  });
  const passed = cases.filter((c) => c.passed).length;
  return {
    name: suite.name,
    kind: suite.kind,
    total: cases.length,
    passed,
    accuracy: cases.length === 0 ? 0 : passed / cases.length,
    latencyMs: cases.reduce((sum, c) => sum + c.latencyMs, 0),
    costUsd: cases.reduce((sum, c) => sum + c.costUsd, 0),
    cases,
  };
}

export type EvalReport = {
  suites: SuiteResult[];
  totals: {
    cases: number;
    passed: number;
    accuracy: number;
    latencyMs: number;
    costUsd: number;
    /** Mean per-case latency, rounded to whole ms. */
    meanLatencyMs: number;
  };
};

export function scoreReport(
  suites: readonly EvalSuite[],
  answers: ReadonlyMap<string, CandidateAnswer>,
): EvalReport {
  const results = suites.map((suite) => scoreSuite(suite, answers));
  const cases = results.reduce((sum, r) => sum + r.total, 0);
  const passed = results.reduce((sum, r) => sum + r.passed, 0);
  const latencyMs = results.reduce((sum, r) => sum + r.latencyMs, 0);
  const costUsd = results.reduce((sum, r) => sum + r.costUsd, 0);
  return {
    suites: results,
    totals: {
      cases,
      passed,
      accuracy: cases === 0 ? 0 : passed / cases,
      latencyMs,
      costUsd: Number(costUsd.toFixed(6)),
      meanLatencyMs: cases === 0 ? 0 : Math.round(latencyMs / cases),
    },
  };
}
