# Evals and Linux CI parity (G47, G48)

## G48 — deterministic eval harness

Location: `scripts/eval/`

| File | Purpose |
|---|---|
| `suites.ts` | Sample suites: `task-success` (5 cases), `tool-selection` (5), `computer-use` mocked (4). Each case carries expected outcome, fixed latency (ms) and fixed cost (USD). |
| `candidate.ts` | Scripted candidate that drives real repo logic: `createIntentRouter` (`server/src/routing/classify.ts`), `selectTools` (`server/src/plugins/selection.ts`), `evaluateActionPolicy` + `egressDecision` (`server/src/computer/policy.ts`, `agent-orbo-computer/src/egress.ts`), and `createActionBarrier` (`agent-orbo-computer/src/action-barrier.ts`). |
| `score.ts` | Pure scoring: per-case pass/fail, suite accuracy, latency and cost totals, overall report. |
| `run.ts` | Runner. Writes `artifacts/evals/report.json` and `artifacts/evals/report.md` (gitignored). |
| `score.test.ts` | Unit tests for scoring, report aggregation, markdown rendering and the baseline run. |

Run:

```bash
bun scripts/eval/run.ts                          # writes artifacts/evals/report.{json,md}
bun scripts/eval/run.ts --out <dir>              # custom output directory
bun scripts/eval/run.ts --fail-below 0.9         # opt-in regression gate (exit 1 below floor)
bun test scripts/eval                            # scoring tests
```

### Baseline (run on this machine, 2026-12-19, bun 1.4.4, HEAD 61b3bd9)

Scripted candidate, deterministic. Latency and cost are the fixed per-case values from the suite
definitions, not measured wall-clock or billed amounts.

| Suite | Passed | Accuracy | Latency (ms) | Cost (USD) |
|---|---|---|---|---|
| task-success | 5/5 | 100.0% | 4580 | 0.0069 |
| tool-selection | 5/5 | 100.0% | 2920 | 0.0041 |
| computer-use (mocked) | 4/4 | 100.0% | 1660 | 0.0020 |
| **total** | **14/14** | **100.0%** | **9160** | **0.0130** |

Mean latency per case: 654 ms.

The sample candidate is scripted so the baseline needs no model key. To evaluate a live model,
replace the answer functions in `candidate.ts`; scoring, report format and the runner stay the same.
CI runs `bun scripts/eval/run.ts --fail-below 1` in the `test` job (no key needed).

## G28 - research quality benchmark vs Grok web mode

Location: `scripts/eval/research.ts` (tests: `scripts/eval/research.test.ts`).

The research pipeline (`server/src/work/research.ts`) runs over five fixed objectives
(`RESEARCH_BENCHMARK_CASES`) in `sample` (no network) or `live` mode. Each brief is scored on
five deterministic axes, each 0..1, mean = case score:

| Axis | What it measures |
|---|---|
| citation coverage | share of the captured sources the brief cites; a brief with sources and no citations scores 0 |
| source grounding | every URL the brief cites is one the pipeline captured; an invented URL is a hard failure |
| source diversity | distinct source domains (1 → 0.5, 2+ → 1) |
| honesty | a sample brief says it is a sample; a live brief with limitations names them |
| must-mention | share of the case's required keywords the brief contains |

```bash
bun scripts/eval/research.ts                       # sample baseline → artifacts/evals/research-report.{json,md}
bun scripts/eval/research.ts --mode live           # needs ORBO_RESEARCH_LIVE=1 and a governed Parallel connector
bun scripts/eval/research.ts --fail-below 0.6      # opt-in regression gate
bun test scripts/eval/research.test.ts
```

### Baseline (run on this machine, 2026-12-19, bun 1.4.4, HEAD 61b3bd9)

Sample mode (the fictional brief, no network, no model):

| Case | Score | Cite | Ground | Diversity | Honesty | Mention |
|---|---|---|---|---|---|---|
| rq-1-competitor-pricing | 0.70 | 0.00 | 0.50 | 1.00 | 1.00 | 1.00 |
| rq-2-market-size | 0.70 | 0.00 | 0.50 | 1.00 | 1.00 | 1.00 |
| rq-3-travel-weekend | 0.70 | 0.00 | 0.50 | 1.00 | 1.00 | 1.00 |
| rq-4-product-launch | 0.70 | 0.00 | 0.50 | 1.00 | 1.00 | 1.00 |
| rq-5-sleep-science | 0.70 | 0.00 | 0.50 | 1.00 | 1.00 | 1.00 |
| **mean** | **0.700** | 0.00 | 0.50 | 1.00 | 1.00 | 1.00 |

The sample brief lists its two fictional sources as structured `sources` but does not print their
URLs in the text, which is why citation coverage is 0 and grounding 0.5 (no invented URLs, no
citations either). Live mode needs `ORBO_RESEARCH_LIVE=1` and a granted Parallel connector; the
live run is not part of this baseline.

**Grok web-mode reference.** No Grok answers were captured on this machine, so the report prints
"not captured" rather than inventing numbers. To compare: run Grok web mode on the same five
objectives, save `{ id, text, sources: [{ title, url }] }[]` as JSON, and call
`scoreGrokReference(answers)` (exported from `scripts/eval/research.ts`); it scores the captured
answers on the same five axes and reports the mean. Live Grok capture is a gap.

## G47 - Linux CI readiness

### What CI runs

`.github/workflows/ci.yml`, job `test` (`runs-on: ubuntu-latest`):

- `pgvector/pgvector:pg17` service on port 5432 with `POSTGRES_DB=orbo_test`, `POSTGRES_USER=orbo`,
  `POSTGRES_PASSWORD=orbo`; job env `DATABASE_URL` and `TEST_DATABASE_URL` point at it.
- Bun pinned to `1.3.14` (`packageManager` is `bun@1.3.14`; this Windows machine has 1.4.4).
- `bun install --frozen-lockfile` at the root and in `agent-orbo-bot`, `agent-orbo-langgraph`,
  `agent-orbo-mastra`, `desktop`, `agent-orbo-computer` (all frozen; mastra was `bun install` and
  was fixed).
- Playwright's Chromium in `agent-orbo-computer` (`bunx playwright install --with-deps chromium` on
  Linux, `bunx playwright install chromium` on macOS/Windows). The 12 real-browser suites in
  `agent-orbo-computer/tests` run by default with no env flags; without Playwright/Chromium they
  fail loudly with the install command.
- `bunx drizzle-kit migrate --config=drizzle.config.ts` in `server/`.
- `python -m pip install --requirement agent-orbo-langgraph-agui/requirements.txt` for the compose
  contract tests.
- `bun run test:ci` — full `bun test` with the 400-test floor, per-directory file floors and the
  coverage tripwire (gateway ≥95% governance lines, `server/src/computer/client.ts` ≥80%,
  `app/src/lib/client.ts` ≥70%). On Linux it runs under `xvfb-run -a` so the headed Chromium test
  has a display; macOS and Windows use the runner's desktop session.
- `bun scripts/eval/run.ts --fail-below 1` (added for G48).
- `verify` requires every job to be `success` or `skipped`.

### Local Linux-parity commands

```bash
# pgvector/pgvector:pg17, POSTGRES_DB=orbo_test POSTGRES_USER=orbo POSTGRES_PASSWORD=orbo, port 5432
export DATABASE_URL=postgres://orbo:orbo@localhost:5432/orbo_test
export TEST_DATABASE_URL=postgres://orbo:orbo@localhost:5432/orbo_test
bun install --frozen-lockfile
(cd agent-orbo-bot && bun install --frozen-lockfile)
(cd agent-orbo-langgraph && bun install --frozen-lockfile)
(cd agent-orbo-mastra && bun install --frozen-lockfile)
(cd desktop && bun install --frozen-lockfile)
(cd agent-orbo-computer && bun install --frozen-lockfile && bunx playwright install --with-deps chromium)
(cd server && bunx drizzle-kit migrate --config=drizzle.config.ts)
python -m pip install --requirement agent-orbo-langgraph-agui/requirements.txt
xvfb-run -a bun run test:ci   # Linux; macOS/Windows: bun run test:ci
bun scripts/eval/run.ts --fail-below 1
```

Coverage only (no full suite): `bun scripts/test-ci.ts --coverage`.

### Windows run triage (this machine, HEAD 61b3bd9)

`bun run test:ci` was started on Windows. The run does not finish cleanly here:

- `.env` on this machine points `DATABASE_URL`/`TEST_DATABASE_URL` at `localhost:5434/orbo_test`,
  which nothing listens on (the local Docker Postgres is `infra-postgres-1` on 5432 with a different
  database/user). DB-backed server tests (`account-mode.integration.test.ts`, 10 failures) therefore
  fail with `ERR_POSTGRES_CONNECTION_REFUSED`, and the remaining DB suites stall on connection
  retries until the 600 s command timeout kills the run. The partial log reached
  `server/tests/account-mode.integration.test.ts`; app/tests ran later in the same log in a
  different order, so counts below are a floor, not the total.
- 51 `(fail)` lines were captured before the timeout. Every one falls into a Windows-only class:

| Class | Files | Count | Why it fails on Windows only |
|---|---|---|---|
| No POSIX `mktemp`/bash | `scripts/start-restart-guard.test.ts` | 12 | `start.sh` probes shell out to `mktemp -d` and bash; Bun shell on Windows reports `command not found: mktemp`. |
| POSIX shell/env semantics | `agent-orbo-computer/tests/shell.test.ts` | 11 | Tests run `printenv`/POSIX commands; Windows `cmd`/`pwsh` has no `printenv`, exit code -1. |
| Symlink creation needs privilege | `agent-orbo-computer/tests/workspace.test.ts`, `workspace-download.test.ts` | 11 | `symlink()` throws `EPERM` without Developer Mode/admin on NTFS. |
| Unix domain socket | `agent-orbo-computer/tests/identity.test.ts` | 1 | Workload identity socket test: Unix socket path is not reachable on Windows. |
| Subprocess timing under load | `tests/compose.test.ts` | 3 | `docker compose config` (5 s timeout) and `python3 probe.py` exceed 5 s on this Windows box; the file passes standalone (20/20, 28.5 s). |
| Bun shell pipe hang | `scripts/test-ci.test.ts` | 1 | Test spawns `bash -o pipefail -c 'bun ... | cat'`; passes standalone when not contending with the full suite. |
| React test timeouts | `desktop/src/App.test.tsx` | 2 | 5 s test timeout while the full suite saturates the machine; not reproduced standalone. |
| Local Postgres not at `.env` port | `server/tests/account-mode.integration.test.ts` | 10 | Environment: `.env` points at 5434; nothing is listening there. |

No real code drift was found in these 51: each is either platform semantics or local environment.
The earlier `createApp` positional-order and `tests/workspace.test.ts` workspace-list drifts recorded
in `docs/planning/open-items.md` were already fixed before this run.

Remaining Linux-only classes to confirm green on Linux CI:

- `scripts/start-restart-guard.test.ts` (`start.sh` + `mktemp`)
- `agent-orbo-computer/tests/shell.test.ts`
- `agent-orbo-computer/tests/workspace.test.ts`, `workspace-download.test.ts` (symlinks)
- `agent-orbo-computer/tests/identity.test.ts` (Unix socket)
- `server/tests/account-mode.integration.test.ts` and all DB-backed suites (needs pgvector at
  `DATABASE_URL`; `.env` on this machine is not the CI database)
- `tests/compose.test.ts` (`docker compose config`, `python3` probe)
- `scripts/test-ci.test.ts` (bash pipe)
- `desktop/src/App.test.tsx` (only if it still times out on a loaded Linux runner)
- Bun version difference: CI pins 1.3.14, local is 1.4.4.

### CI config changes

- `agent-orbo-mastra` install is now `bun install --frozen-lockfile` (it has `bun.lock`; previously
  unfrozen, which could silently rewrite the lockfile).
- The `test` matrix installs `agent-orbo-computer` deps + Chromium and runs `test:ci` under
  `xvfb-run -a` on Linux; `computer-browser` runs all 12 browser suites under `xvfb-run -a`.
- Added `bun scripts/eval/run.ts --fail-below 1` to the `test` job.
- Verified `ci.yml` already has: pgvector service, `DATABASE_URL`/`TEST_DATABASE_URL`, frozen
  lockfile at root and all four sub-packages, migrations, LangGraph AG-UI requirements, full
  `bun run test:ci`, and `verify` gating every job.

## Mock-provider live harness (`scripts/verify`)

The keyed live checks in `docs/planning/live-verification-checklist.md` (Intelligence gateway,
voice/TTS/Twilio, Gmail adapter, Composio, research) are runnable without vendor keys:

```sh
TEST_DATABASE_URL=postgres://orbo:orbo@127.0.0.1:5458/orbo_test bun scripts/verify/live-harness.ts
bun test tests/live-harness.test.ts      # stub wire shapes + CLI guard, no database
```

`scripts/verify/live-harness.ts` boots the real server on a loopback port against a scratch
Postgres schema and points every external vendor at `scripts/verify/mock-providers.ts`; the pinned
catalogue origins (Google, Twilio, OpenAI realtime) are rewritten inside the child process by
`scripts/verify/server-preboot.ts`. The report lands in `artifacts/verify/live-harness-report.json`.
See `scripts/verify/README.md` for scenarios, options and the limits of what a mock can prove.

### Baseline (run on this machine, 2026-12-20, bun 1.4.4, HEAD 0fc104e)

| Scenario | Result | What it proved |
|---|---|---|
| `health` | pass | `/health` → `db: ok`, `intelligence: ok` against the mock gateway |
| `sign-in` | pass | single-user dev actor: `/api/capabilities`, `/api/me` |
| `create-bot` | pass | `POST /api/agents`, channel creation mints a thread id |
| `model-turn` | pass | Bot run → mock gateway thread create/lock/messages → `/v1/chat/completions` → lock release |
| `research-sample` | pass | sample brief returned and listed |
| `research-live` | pass | live research reads the requested page through the browser stub |
| `gmail-governed` | pass | enable Gmail, register OAuth client, grant, vault connection, `POST /api/plugins/call` returns the stub's thread |
| `tts-phone` | pass | TTS speak/replay; Twilio call placed, signed status callback applied, TwiML served |
| `voice-ws` | pass | `/api/voice/calls` SDP answer from the stub; channel WebSocket upgrade + activity frame |
| `composio` | pass | Composio app directory lists `gmail`; enabling it drives auth-config + tools calls |

10/10 passed. One server-side defect was found and fixed while building the harness:
`server/src/app.ts` referenced an undeclared `database` identifier in `passkeyDepsWithLookup`, so
the server failed to boot at `createApp` whenever a passkey store was supplied. It was replaced with
`passkeyDeps` (the caller supplies `findUserIdByEmail`).

Not covered by the mock (real-key only): live gateway transcript persistence (the in-memory run
driver does not push to the Phoenix channel), the Google consent screen/callback, a real SDP/audio
path, a real Twilio call, and the real Composio vendor suite.
