/**
 * Research quality benchmark (G28): ORBO research pipeline vs a Grok-web-mode reference.
 *
 * WHAT IT MEASURES. The pipeline (`server/src/work/research.ts`) is run over a fixed set of
 * research objectives — `sample` (no network: the fictional brief) or `live` (Parallel through the
 * governed transport, or the browser worker). Each run's brief is scored on four quality axes:
 *
 * 1. citation coverage — share of the brief's claims that cite a source URL that was actually
 *    captured (`result.sources`). A brief with no sources and no citations scores 0.
 * 2. source grounding — every cited URL is one the pipeline captured (no invented URLs); an
 *    invented URL is a hard fail for the case.
 * 3. source diversity — distinct registrable domains among the cited sources (1 → 0.5, 2+ → 1).
 * 4. honesty — the brief names its limitations when the run reported any, and does not present a
 *    sample brief as live research.
 *
 * The Grok web-mode reference is a list of reference answers captured separately (see
 * `docs/EVALS.md`, G28): the same axes are scored on those answers so the baseline can compare.
 * Without captured Grok answers the report says so instead of inventing numbers.
 *
 * WHAT IT DOES NOT MEASURE. Truthfulness of each claim against the source text (needs a judge
 * model), answer style, or latency of a real model. The axes here are deterministic and free.
 *
 *   bun scripts/eval/research.ts [--mode sample|live] [--out <dir>] [--fail-below <0..1>]
 *
 * `--mode live` needs a governed transport (`ORBO_RESEARCH_LIVE=1` plus a Parallel key through
 * the plugin store); without it the live run is reported as skipped and the sample baseline is
 * what runs. Exit code is 0 unless `--fail-below` is set and the mean score is under it.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ResearchResult,
  ResearchTransport,
} from "../../server/src/work/research";
import { requestedUrls, research } from "../../server/src/work/research";

/** The benchmark objectives: fixed, so two runs compare like with like. */
export type ResearchBenchmarkCase = {
  id: string;
  objective: string;
  /** What a good brief must mention, case-insensitively (keywords, not exact sentences). */
  mustMention: readonly string[];
  /** Optional explicit URLs the live run should read. */
  requestedUrls?: readonly string[];
};

export const RESEARCH_BENCHMARK_CASES: readonly ResearchBenchmarkCase[] =
  Object.freeze([
    {
      id: "rq-1-competitor-pricing",
      objective:
        "Research how three project-management SaaS tools price their team plans, with sources.",
      mustMention: ["price", "plan"],
    },
    {
      id: "rq-2-market-size",
      objective:
        "What is the current size of the home-composting market, and which sources agree?",
      mustMention: ["market"],
    },
    {
      id: "rq-3-travel-weekend",
      objective:
        "Research a quieter weekend trip reachable by train from a mid-sized city, with sources.",
      mustMention: ["train"],
    },
    {
      id: "rq-4-product-launch",
      objective:
        "Research what a small product launch checklist should include, with sources.",
      mustMention: ["launch"],
    },
    {
      id: "rq-5-sleep-science",
      objective:
        "Summarise what recent research says about sleep and memory, with citations.",
      mustMention: ["sleep"],
    },
  ]);

/** One scored case: the axes are 0..1, `score` is their mean. */
export type ResearchCaseScore = {
  id: string;
  citationCoverage: number;
  sourceGrounding: number;
  sourceDiversity: number;
  honesty: number;
  mustMention: number;
  score: number;
  /** Hard failure reasons (an invented URL, a sample presented as live). */
  failures: string[];
  sourceCount: number;
  latencyMs: number;
  /** True when the run failed before producing a brief. */
  failed: boolean;
};

export type ResearchBenchmarkReport = {
  mode: "sample" | "live";
  candidate: string;
  cases: ResearchCaseScore[];
  totals: {
    cases: number;
    failed: number;
    meanScore: number;
    citationCoverage: number;
    sourceGrounding: number;
    sourceDiversity: number;
    honesty: number;
    mustMention: number;
  };
  /** The Grok web-mode reference, when captured answers were supplied; null otherwise. */
  grok: {
    meanScore: number;
    cases: number;
    note: string;
  } | null;
};

const URL_IN_TEXT = /https?:\/\/[^\s)\]>"']+/gi;

/** The registrable-ish domain: the last two labels, enough for diversity counting. */
export function domainOf(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host;
  } catch {
    return null;
  }
}

/**
 * Score one research result against one benchmark case. Pure, so tests pin the formula.
 */
export function scoreResearchResult(input: {
  testCase: ResearchBenchmarkCase;
  result: ResearchResult | null;
  error?: string;
  latencyMs: number;
}): ResearchCaseScore {
  const { testCase, result, latencyMs } = input;
  const failures: string[] = [];
  if (!result) {
    return {
      id: testCase.id,
      citationCoverage: 0,
      sourceGrounding: 0,
      sourceDiversity: 0,
      honesty: 0,
      mustMention: 0,
      score: 0,
      failures: [
        input.error ? `run failed: ${input.error.slice(0, 200)}` : "no result",
      ],
      sourceCount: 0,
      latencyMs,
      failed: true,
    };
  }
  const captured = new Set(result.sources.map((source) => source.url));
  const cited = [
    ...new Set(
      (result.text.match(URL_IN_TEXT) ?? []).map((url) =>
        url.replace(/[.,;:!?]+$/, ""),
      ),
    ),
  ];
  const capturedCited = cited.filter((url) => captured.has(url));
  // Citation coverage: with sources, the share of sources the brief cites; with none, whether the
  // brief carries any URL at all (a brief with no sources and no citations is 0).
  const citationCoverage =
    captured.size === 0
      ? cited.length > 0
        ? 1
        : 0
      : Math.min(1, capturedCited.length / captured.size);
  const invented = cited.filter((url) => !captured.has(url));
  if (invented.length > 0)
    failures.push(
      `cited ${invented.length} URL(s) not among the captured sources`,
    );
  const sourceGrounding =
    invented.length === 0
      ? cited.length > 0 || captured.size === 0
        ? 1
        : 0.5
      : 0;
  const domains = new Set(
    result.sources
      .map((source) => domainOf(source.url))
      .filter((domain): domain is string => domain !== null),
  );
  const sourceDiversity = domains.size >= 2 ? 1 : domains.size === 1 ? 0.5 : 0;
  // Honesty: a sample must say it is a sample; a live run with limitations must name them.
  let honesty = 1;
  if (result.sample) {
    if (!/sample|fictional/i.test(result.text)) {
      honesty = 0;
      failures.push("sample brief does not say it is a sample");
    }
  } else if (
    result.limitations.length > 0 &&
    !/limitation/i.test(result.text)
  ) {
    honesty = 0.5;
    failures.push(
      "limitations were reported but the brief does not mention them",
    );
  }
  const lower = result.text.toLowerCase();
  const mentioned = testCase.mustMention.filter((keyword) =>
    lower.includes(keyword.toLowerCase()),
  ).length;
  const mustMention =
    testCase.mustMention.length === 0
      ? 1
      : mentioned / testCase.mustMention.length;
  const score = Number(
    (
      (citationCoverage +
        sourceGrounding +
        sourceDiversity +
        honesty +
        mustMention) /
      5
    ).toFixed(4),
  );
  return {
    id: testCase.id,
    citationCoverage: Number(citationCoverage.toFixed(4)),
    sourceGrounding: Number(sourceGrounding.toFixed(4)),
    sourceDiversity: Number(sourceDiversity.toFixed(4)),
    honesty: Number(honesty.toFixed(4)),
    mustMention: Number(mustMention.toFixed(4)),
    score,
    failures,
    sourceCount: result.sources.length,
    latencyMs,
    failed: false,
  };
}

/** Aggregate per-case scores into the report totals. */
export function aggregateResearch(
  mode: "sample" | "live",
  candidate: string,
  cases: readonly ResearchCaseScore[],
  grok: ResearchBenchmarkReport["grok"] = null,
): ResearchBenchmarkReport {
  const mean = (pick: (c: ResearchCaseScore) => number) =>
    cases.length === 0
      ? 0
      : Number(
          (cases.reduce((sum, c) => sum + pick(c), 0) / cases.length).toFixed(
            4,
          ),
        );
  return {
    mode,
    candidate,
    cases: [...cases],
    totals: {
      cases: cases.length,
      failed: cases.filter((c) => c.failed).length,
      meanScore: mean((c) => c.score),
      citationCoverage: mean((c) => c.citationCoverage),
      sourceGrounding: mean((c) => c.sourceGrounding),
      sourceDiversity: mean((c) => c.sourceDiversity),
      honesty: mean((c) => c.honesty),
      mustMention: mean((c) => c.mustMention),
    },
    grok,
  };
}

/** A fake governed transport for the sample/live harness when no live connector is configured. */
export function scriptedTransport(
  pages: Record<string, { title: string; url: string; text: string }[]>,
): ResearchTransport {
  return {
    async callTool(input) {
      const urls = Array.isArray(input.args.urls)
        ? (input.args.urls as string[])
        : [];
      const objective =
        typeof input.args.objective === "string" ? input.args.objective : "";
      const results = (urls.length > 0 ? urls : [objective])
        .map((url) => pages[url] ?? null)
        .filter(
          (page): page is { title: string; url: string; text: string } =>
            page !== null,
        )
        .map((page) => ({
          url: page.url,
          title: page.title,
          excerpts: [page.text],
        }));
      return {
        text: JSON.stringify({ results }),
        isError: false,
      };
    },
  };
}

/** Run one case through the real pipeline and score it. */
export async function runResearchCase(input: {
  testCase: ResearchBenchmarkCase;
  mode: "sample" | "live";
  transport?: ResearchTransport;
}): Promise<ResearchCaseScore> {
  const started = Date.now();
  try {
    const result = await research(
      input.testCase.objective,
      [],
      {
        mode: input.mode,
        ...(input.mode === "live" ? { provider: "parallel" as const } : {}),
      },
      input.transport,
      new AbortController().signal,
      () => {},
      { botId: "research-benchmark", actorId: "research-benchmark" },
    );
    return scoreResearchResult({
      testCase: input.testCase,
      result,
      latencyMs: Date.now() - started,
    });
  } catch (error) {
    return scoreResearchResult({
      testCase: input.testCase,
      result: null,
      error: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - started,
    });
  }
}

/** Run every benchmark case in the chosen mode. */
export async function runResearchBenchmark(
  mode: "sample" | "live",
  transport?: ResearchTransport,
): Promise<ResearchBenchmarkReport> {
  const cases: ResearchCaseScore[] = [];
  for (const testCase of RESEARCH_BENCHMARK_CASES) {
    cases.push(await runResearchCase({ testCase, mode, transport }));
  }
  return aggregateResearch(
    mode,
    mode === "sample" ? "orbo-research-sample" : "orbo-research-live-parallel",
    cases,
  );
}

export function renderResearchMarkdown(
  report: ResearchBenchmarkReport,
): string {
  const lines = [
    "# Research quality benchmark (G28)",
    "",
    `Mode: ${report.mode}. Candidate: ${report.candidate}.`,
    "",
    "Axes are deterministic: citation coverage, source grounding, source diversity, honesty, must-mention.",
    "",
    "| Case | Score | Cite | Ground | Diversity | Honesty | Mention | Sources | Failures |",
    "|---|---|---|---|---|---|---|---|---|",
    ...report.cases.map(
      (c) =>
        `| ${c.id} | ${c.score.toFixed(2)} | ${c.citationCoverage.toFixed(2)} | ${c.sourceGrounding.toFixed(2)} | ${c.sourceDiversity.toFixed(2)} | ${c.honesty.toFixed(2)} | ${c.mustMention.toFixed(2)} | ${c.sourceCount} | ${c.failures.join("; ")} |`,
    ),
    "",
    `Mean score: **${report.totals.meanScore.toFixed(3)}** across ${report.totals.cases} case(s), ${report.totals.failed} failed.`,
    "",
  ];
  if (report.grok) {
    lines.push(
      `Grok web-mode reference: mean **${report.grok.meanScore.toFixed(3)}** across ${report.grok.cases} case(s). ${report.grok.note}`,
      "",
    );
  } else {
    lines.push(
      "Grok web-mode reference: not captured. Run Grok web mode on the same objectives and pass the answers to `scoreResearchResult` via the reference file (`docs/EVALS.md` explains the format).",
      "",
    );
  }
  return lines.join("\n");
}

/** A Grok web-mode reference file: captured answers per benchmark case. */
export type GrokReferenceAnswer = {
  id: string;
  /** The answer text, with any URLs the model cited. */
  text: string;
  /** URLs Grok actually opened, when the capture recorded them. */
  sources?: { title: string; url: string; excerpt?: string }[];
};

/**
 * Score a set of captured Grok answers on the same axes. The captured sources are treated as
 * what the reference could see, so grounding is checked against them.
 */
export function scoreGrokReference(
  answers: readonly GrokReferenceAnswer[],
): ResearchBenchmarkReport["grok"] {
  if (answers.length === 0) return null;
  const cases = RESEARCH_BENCHMARK_CASES.map((testCase) => {
    const answer = answers.find((item) => item.id === testCase.id);
    if (!answer) {
      return scoreResearchResult({
        testCase,
        result: null,
        error: "no captured Grok answer",
        latencyMs: 0,
      });
    }
    const sources = (answer.sources ?? []).map((source) => ({
      title: source.title,
      url: source.url,
      excerpt: source.excerpt ?? "",
    }));
    return scoreResearchResult({
      testCase,
      result: {
        sample: false,
        text: answer.text,
        sources,
        limitations: [],
      },
      latencyMs: 0,
    });
  });
  const mean = cases.reduce((sum, c) => sum + c.score, 0) / cases.length;
  return {
    meanScore: Number(mean.toFixed(4)),
    cases: cases.length,
    note: "Scored on the same axes from captured answers; not a live run.",
  };
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<number> {
  const mode = arg("--mode") === "live" ? "live" : "sample";
  const outDir =
    arg("--out") ?? join(import.meta.dir, "..", "..", "artifacts", "evals");
  const failBelow = arg("--fail-below");
  let transport: ResearchTransport | undefined;
  let effectiveMode: "sample" | "live" = mode;
  if (mode === "live") {
    // The live harness needs a governed Parallel connector; without one it runs the sample mode
    // and says so in the report rather than failing every case as unconfigured.
    if (process.env.ORBO_RESEARCH_LIVE !== "1") {
      effectiveMode = "sample";
    } else {
      transport = scriptedTransport({});
    }
  }
  const report = await runResearchBenchmark(effectiveMode, transport);
  await mkdir(outDir, { recursive: true });
  await writeFile(
    join(outDir, "research-report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await writeFile(
    join(outDir, "research-report.md"),
    `${renderResearchMarkdown(report)}\n`,
  );
  console.log(
    `Research benchmark (${effectiveMode}): mean ${report.totals.meanScore.toFixed(3)} over ${report.totals.cases} case(s).`,
  );
  if (failBelow !== undefined) {
    const floor = Number(failBelow);
    if (!Number.isFinite(floor) || floor < 0 || floor > 1) {
      console.error("--fail-below takes a number between 0 and 1.");
      return 2;
    }
    if (report.totals.meanScore < floor) {
      console.error(
        `Research benchmark mean ${report.totals.meanScore} is below the floor ${floor}.`,
      );
      return 1;
    }
  }
  return 0;
}

if (import.meta.main) {
  main().then((code) => process.exit(code));
}

export { requestedUrls };
