import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { answerSuite } from "./candidate";
import { type EvalReport, scoreSuite } from "./score";
import { SAMPLE_SUITES } from "./suites";

/**
 * G48 eval runner.
 *
 *   bun scripts/eval/run.ts [--out <dir>] [--fail-below <accuracy 0..1>]
 *
 * Runs the deterministic sample suites against the mocked candidate and writes `report.json` and
 * `report.md` (default `artifacts/evals/`). Exit code is 0 unless `--fail-below` is set and the
 * overall accuracy is under it, so a regression gate is opt-in.
 */

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

export function renderMarkdown(report: EvalReport): string {
  const lines = [
    "# ORBO eval report",
    "",
    "Deterministic sample suites (G48). Latency and cost are fixed per case, not measured.",
    "",
    "## Summary",
    "",
    "| Suite | Passed | Accuracy | Latency (ms) | Cost (USD) |",
    "|---|---|---|---|---|",
    ...report.suites.map(
      (suite) =>
        `| ${suite.name} | ${suite.passed}/${suite.total} | ${(suite.accuracy * 100).toFixed(1)}% | ${suite.latencyMs} | ${suite.costUsd.toFixed(4)} |`,
    ),
    `| **total** | **${report.totals.passed}/${report.totals.cases}** | **${(report.totals.accuracy * 100).toFixed(1)}%** | **${report.totals.latencyMs}** | **${report.totals.costUsd.toFixed(4)}** |`,
    "",
    `Mean latency per case: ${report.totals.meanLatencyMs} ms.`,
    "",
    "## Cases",
  ];
  for (const suite of report.suites) {
    lines.push("", `### ${suite.name} (${suite.kind})`, "");
    lines.push("| Case | Result | Latency (ms) | Cost (USD) | Detail |");
    lines.push("|---|---|---|---|---|");
    for (const c of suite.cases) {
      lines.push(
        `| ${c.id} | ${c.passed ? "pass" : "fail"} | ${c.latencyMs} | ${c.costUsd.toFixed(4)} | ${c.failure ?? ""} |`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** Run every sample suite through the candidate and aggregate one report. */
export async function runSampleEval(): Promise<EvalReport> {
  const suites = await Promise.all(
    SAMPLE_SUITES.map(async (suite) =>
      scoreSuite(suite, await answerSuite(suite)),
    ),
  );
  const cases = suites.reduce((sum, s) => sum + s.total, 0);
  const passed = suites.reduce((sum, s) => sum + s.passed, 0);
  const latencyMs = suites.reduce((sum, s) => sum + s.latencyMs, 0);
  const costUsd = suites.reduce((sum, s) => sum + s.costUsd, 0);
  return {
    suites,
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

async function main(): Promise<number> {
  const outDir =
    arg("--out") ?? join(import.meta.dir, "..", "..", "artifacts", "evals");
  const failBelow = arg("--fail-below");
  const report = await runSampleEval();

  await mkdir(outDir, { recursive: true });
  await writeFile(
    join(outDir, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await writeFile(join(outDir, "report.md"), renderMarkdown(report));

  console.log(renderMarkdown(report));
  console.log(`Wrote ${join(outDir, "report.json")} and report.md`);

  if (failBelow !== undefined) {
    const floor = Number(failBelow);
    if (!Number.isFinite(floor)) {
      console.error(`--fail-below needs a number, got ${failBelow}`);
      return 2;
    }
    if (report.totals.accuracy < floor) {
      console.error(
        `Overall accuracy ${report.totals.accuracy.toFixed(3)} is below ${floor}.`,
      );
      return 1;
    }
  }
  return 0;
}

if (import.meta.main) process.exit(await main());
