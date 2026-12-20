# `scripts/verify` — mock-provider E2E harness

Runs the live verification scenarios from `docs/planning/live-verification-checklist.md` without any
real vendor key. The real server boots against a scratch Postgres schema, and every external vendor
is replaced by one loopback mock server.

| File | Purpose |
|---|---|
| `live-harness.ts` | Runner: migrates a scratch schema, starts the mock server, spawns the server child on a loopback port, runs the scenarios, drops the schema, writes `artifacts/verify/live-harness-report.json`. |
| `mock-providers.ts` | One Bun server playing the Intelligence gateway (thread store, locks, entitlements, inspector), OpenAI-compatible model + speech + realtime endpoints, browser worker, Google OAuth token + Gmail, Twilio, and the Composio API (`/api/v3.1`). |
| `server-preboot.ts` | Server entry used by the harness only: rewrites the vendor origins the catalogue pins (`gmail.googleapis.com`, `googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`, `api.twilio.com`, `api.openai.com`, `api.x.ai`) to the mock on the child's `globalThis.fetch`, then imports `server/src/index.ts`. |

## Run

Needs a reachable pgvector Postgres, e.g.:

```sh
docker run --rm -d --name orbo-live-pg -p 5458:5432 \
  -e POSTGRES_USER=orbo -e POSTGRES_PASSWORD=orbo -e POSTGRES_DB=orbo_test \
  pgvector/pgvector:pg17

TEST_DATABASE_URL=postgres://orbo:orbo@127.0.0.1:5458/orbo_test bun scripts/verify/live-harness.ts
```

PowerShell:

```powershell
$env:TEST_DATABASE_URL = "postgres://orbo:orbo@127.0.0.1:5458/orbo_test"
bun scripts/verify/live-harness.ts
```

There is no root `package.json` script on purpose (that file is shared); the command above is the
documented entry point. Options:

- `--only <scenario-id>` — run one scenario (the health/sign-in/create-bot setup still runs first).
- `--keep` — leave the scratch schema in place for inspection (dropped by default).
- `--server <path>` — boot a different server entry instead of `server-preboot.ts` (pinned vendor
  hosts will then not be rewritten).
- `ORBO_HARNESS_DEBUG=1` — echo every mock request and the child's log to stderr.

The harness never reads the developer's `.env`: the child gets an explicit environment, and the
parent only takes `TEST_DATABASE_URL` and `PATH`/`HOME`/`TMP` from the shell.

## Scenarios

| id | Covers |
|---|---|
| `health` | `GET /health` → `db: ok`, `intelligence: ok` |
| `sign-in` | `/api/capabilities` (`mode: intelligence`, no providers in single-user) and `/api/me` as `dev@orbo.local` |
| `create-bot` | `POST /api/agents`, read back, create a channel (mints the thread id) |
| `model-turn` | `POST /api/copilotkit/agent/:id/run` → thread create/lock/messages against the mock gateway → mocked `/v1/chat/completions` → lock release |
| `research-sample` | `POST /api/research` sample brief, task listed by `GET /api/research` |
| `research-live` | `POST /api/research` live through the local browser stub (`/browse`) |
| `gmail-governed` | enable `gmail` → register OAuth client → grant `gmail/list_threads` → seed the vault connection → `POST /api/plugins/call` returns the stub's thread subject |
| `tts-phone` | `/api/tts/config`, `POST /api/tts/speech`, replay; `/api/voice/phone/config`, place a call (Twilio stub), signed status callback, TwiML |
| `voice-ws` | `/api/voice/config`, `POST /api/voice/calls` SDP offer → mocked `/v1/realtime/calls`, channel WebSocket upgrade + activity frame |
| `composio` | `GET /api/plugins/composio/apps` lists the stub's `gmail`; `POST /api/plugins/composio/apps` enables it (auth-config + tools calls) |

`bun test tests/live-harness.test.ts` checks the stubs' wire shapes and the harness CLI without a
database.

## What the harness cannot prove

The mock answers a fixed shape for each vendor. It proves the request reaches the vendor and the
governed path is intact; it does not prove the real vendor accepts the request, that the Google
consent screen/callback completes, that a real SDP answer negotiates audio, or that a live
Intelligence gateway persists the run transcript (the in-memory run driver pushes events to the
gateway's Phoenix channel only when a gateway URL is configured). Those stay on the checklist as
real-key steps.

## Scratch schema notes

The harness creates `orbo_live_<timestamp>_<rand>` and runs the collapsed migration inside it. The
migration names `public` on its enum types, so the runner rewrites `"public".` to the scratch schema
before executing each statement. pgvector must be installed in `public` (the `pgvector/pgvector:pg17`
image does this); the harness installs it there if missing and refuses to run if it lives elsewhere.
