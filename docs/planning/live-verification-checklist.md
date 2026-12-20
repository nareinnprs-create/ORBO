# Live verification checklist (S2-1..S2-3, S2-7)

> Status: static verification only where live credentials are absent. Nothing here was run against a
> live vendor during the 2026-12-19 check: the only Intelligence key on disk is a local-development
> stand-in (`cpk-local-development-...` in the gitignored `.env`), and no Composio, Google OAuth, voice
> or Expo/EAS credentials exist in the environment. No secrets belong in this file or in a commit.
>
> **Mock-covered since 2026-12-20.** `scripts/verify/live-harness.ts` boots the real server against a
> scratch Postgres with every external vendor replaced by `scripts/verify/mock-providers.ts`, so the
> wiring behind every keyed item below runs without a vendor key. It does not replace the real-key
> steps: a mock proves the request shape and the governed path, never the vendor's own acceptance.
> Run it with `TEST_DATABASE_URL=postgres://orbo:orbo@127.0.0.1:5458/orbo_test bun scripts/verify/live-harness.ts`
> (see `scripts/verify/README.md`); it writes `artifacts/verify/live-harness-report.json` and drops
> its scratch schema when it finishes.
>
> Run every command from the repository root unless noted. Start the stack first with
> `bash scripts/start.sh` (or `bun run dev`) so the API answers on `http://localhost:3001`; the app is
> on `http://localhost:3010`. Confirm what is missing with:
>
> ```sh
> grep -E '^(ORBO_INTELLIGENCE_|INTELLIGENCE_|COMPOSIO_API_KEY|GOOGLE_OAUTH_|VOICE_|OPENAI_API_KEY|EXPO_PUBLIC_EAS_PROJECT_ID)=' .env 2>/dev/null | cut -d= -f1
> ```

## S2-1 — Intelligence gateway

Env (server reads `ORBO_*` first, legacy `*` names still resolve — see `server/src/config.ts`
`runtimeCapabilities`):

| Variable | Notes |
|---|---|
| `ORBO_INTELLIGENCE_API_URL` | managed default `https://api.intelligence.copilotkit.ai` |
| `ORBO_INTELLIGENCE_GATEWAY_WS_URL` | managed default `wss://realtime.intelligence.copilotkit.ai` |
| `ORBO_INTELLIGENCE_API_KEY` | real project key (`cpk-...`) from `npx copilotkit@latest project select`; `scripts/setup-learning.ts` copies it from `CPK_ORBO_INTELLIGENCE_API_KEY` |
| `ORBO_INTELLIGENCE_LICENSE_TOKEN` | optional; self-hosted Intelligence only |

Unblock: replace the local-development key in `.env` with a managed project key (owner sign-in).

```sh
# 1. Boot and probe. /health reports intelligence as "ok" or "degraded: <reason>".
curl -fsS http://localhost:3001/health | jq '.intelligence'

# 2. A real turn through the in-repo runtime (Intelligence thread store + agent loop).
#    Use any seeded Bot in the app, or the smoke journey once a deployment is up:
ORBO_SMOKE=1 ORBO_API_URL=http://localhost:3001 bun test tests/smoke/journey.test.ts
```

Static evidence: `server/src/copilot-layer/thread-store.ts` requires a non-blank `apiKey`;
`server/src/telemetry/health.ts` probes the URL and returns `degraded: <reason>` without crashing boot.

**Mock-covered (2026-12-20, 10/10 harness scenarios):**
- `GET /health` answers `db: "ok"`, `intelligence: "ok"` against the mock gateway (scenario `health`).
- A Bot run `POST /api/copilotkit/agent/:id/run` creates the thread, takes the lock, reads the
  thread messages, calls the mocked model (`/v1/chat/completions`) and releases the lock
  (scenario `model-turn`).
- Research: `POST /api/research` sample returns the fictional brief and lists the task; `mode: "live"`
  reads the requested page through the local browser stub (scenarios `research-sample`,
  `research-live`).

**Real-key-only steps that remain:**
- The mock gateway stores thread rows but does not persist run events: the in-memory run driver
  (`inMemory: true`) pushes events to the Phoenix `ingestion:<runId>` channel only when a gateway
  URL is configured, so **transcript persistence through a live gateway** is still unverified
  (open-items R5).
- A real `cpk-...` key accepted by the managed gateway, and a real turn's `RUN_FINISHED` outcome.

## S2-2 — WebRTC voice

Env (`server/src/voice/config.ts`; all four or none — any one set requires provider + model + key):

| Variable | Value |
|---|---|
| `VOICE_PROVIDER` | `openai-realtime` (WebRTC) or `xai-realtime` (WebSocket) |
| `VOICE_MODEL` | e.g. `gpt-realtime` / `grok-voice-latest` |
| `VOICE_API_KEY` | provider key (`$OPENAI_API_KEY` or `$XAI_API_KEY`, defined separately) |
| `VOICE_NAME` | optional; defaults `marin` / `ara` |

Unblock: an OpenAI (or xAI) key with realtime access.

```sh
# 1. Voice routes answer only when configured; 503 "Live voice is not configured." means the env is missing.
curl -fsS -H 'cookie: <session>' http://localhost:3001/api/voice/config | jq .
#    transport should read "webrtc" for openai-realtime.

# 2. Live call: POST /api/voice/calls with header x-orbo-voice: 1 and an SDP offer; a 200 carries the
#    answer SDP. Needs a signed-in session and a channel/profile. This is the one step that cannot be
#    checked without the key and a browser (the app's voice UI drives it).
```

Static evidence: `server/src/voice/routes.ts` mounts `/config`, `/calls`, `/sessions`; the SDP
handshake path is covered offline by `server/tests/voice*.test.ts` (stubbed provider).

**Mock-covered (2026-12-20):**
- `GET /api/voice/config` reports `transport: "webrtc"` with `VOICE_PROVIDER=openai-realtime`.
- `POST /api/voice/calls` with an SDP offer reaches the mocked `POST /v1/realtime/calls` and returns
  the stub's answer SDP (scenario `voice-ws`).
- The server's own WebSocket endpoint accepts an upgrade under the session and delivers a channel
  activity frame end-to-end (same scenario).
- TTS (`/api/tts/config`, `/api/tts/speech`, replay) and phone voice (`/api/voice/phone/config`,
  `POST /api/voice/phone/calls` against the Twilio stub, signed status callback, TwiML) pass in
  scenario `tts-phone`.

**Real-key-only steps that remain:**
- A real SDP answer from OpenAI's WebRTC endpoint (the mock answers a fixed `v=0` SDP) and an actual
  audio path in a browser (the app's voice UI).
- The xAI WebSocket transport (`xai-realtime`) against `api.x.ai` — the mock answers
  `/v1/realtime/client_secrets` but the real client-secret mint is untested.
- A real Twilio call and a real TTS voice; `VOICE_API_KEY`/`TWILIO_*` are stubs in the harness.

## S2-3 — Google OAuth sign-in

Env (`server/src/config.ts` sign-in block; all required together):

| Variable | Notes |
|---|---|
| `GOOGLE_OAUTH_CLIENT_ID` | Google Cloud OAuth client |
| `GOOGLE_OAUTH_CLIENT_SECRET` | its secret |
| `BETTER_AUTH_URL` | where callbacks return, e.g. `http://localhost:3001` |
| `BETTER_AUTH_SECRET` | >= 32 chars (`openssl rand -base64 32`) |
| `INITIAL_ADMIN_EMAILS` | at least one admin address |
| `TRUSTED_ORIGINS` | app origin, e.g. `http://localhost:3010` |

Redirect URI to register in Google Cloud: `http://localhost:3001/api/auth/callback/google`.

Unblock: a Google OAuth client (owner creates it in Google Cloud Console) and the five values above.

```sh
# 1. Boot with the env set; a partial set fails fast with the exact message
#    ("GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET must be set together", etc.).

# 2. Start the browser flow and confirm Google's consent screen is reached:
#    GET /api/auth/sign-in/social?provider=google returns a redirect URL; open it in a browser,
#    complete consent, and confirm the session cookie is issued at /api/auth/get-session.

# 3. Offline contract tests (no key needed):
bun test server/tests/config.test.ts server/tests/google-oauth-transport.test.ts server/tests/plugin-oauth-callback.test.ts
```

Static evidence: `server/src/auth/index.ts` wires Google as a Better Auth social provider; the
callback path is `/api/auth/callback/google`; `server/tests/config.test.ts` pins the paired-env rule.

**Mock-covered (2026-12-20):**
- Single-user dev sign-in: `/api/capabilities` reports `mode: "intelligence"`, no auth providers,
  and `/api/me` resolves the administrator (`dev@orbo.local`) (scenario `sign-in`).
- The Gmail REST adapter reaches the mocked `https://oauth2.googleapis.com/token` exchange and
  `gmail.googleapis.com` threads API through the governed plugin store: connector enable → OAuth
  client registration → grant → vault connection → `POST /api/plugins/call` returns the stub's
  thread subject (scenario `gmail-governed`). The vendor origins are rewritten inside the server
  process by `scripts/verify/server-preboot.ts`.
- Composio: `GET /api/plugins/composio/apps` lists the stub's `gmail` app and
  `POST /api/plugins/composio/apps` enables it, driving the broker's auth-config and tools calls
  against the stub (scenario `composio`).

**Real-key-only steps that remain:**
- The Google consent screen and the real `/api/auth/callback/google` round-trip: the harness runs
  with no OAuth provider configured (a configured provider always wins over single-user), so the
  social redirect URL and the session cookie issuance are not exercised. Better Auth's Google
  endpoints are pinned to Google's hosts and are not rewritten.
- A real Gmail/Calendar refresh token and Google's scope enforcement.
- `COMPOSIO_API_KEY` + `ORBO_LIVE_COMPOSIO=1 bun test server/tests/composio-live.test.ts` against the
  real vendor (the mock proves the governed path, not Composio's acceptance).

## Composio

Env: `COMPOSIO_API_KEY` (server `config.composioApiKey`, `server/src/plugins/broker.ts`).

Unblock: a Composio project key. The suite is read-only and fails on purpose against a real vendor
shape; run it deliberately (the root script exits 1 without a key rather than skipping quietly):

```sh
ORBO_LIVE_COMPOSIO=1 COMPOSIO_API_KEY=... bun test server/tests/composio-live.test.ts
# or: COMPOSIO_API_KEY=... bun run test:live-composio
```

Static evidence: `server/tests/composio-live.test.ts:36` skips without `ORBO_LIVE_COMPOSIO=1` and a
key; every other Composio suite runs against stubs offline.

## S2-7 — EAS device runs (mobile)

Env: `EXPO_PUBLIC_EAS_PROJECT_ID` (read by `mobile/app.config.ts`), `EXPO_PUBLIC_SERVER_URL`
(`mobile/.env.example`); owner credentials for `eas login` (no Expo account or EAS org exists yet —
see `docs/mobile-release.md` §"What the owner must provide").

Unblock: Expo account + org, Apple/Google signing accounts, EAS project id.

```sh
cd mobile
npm ci
npm run typecheck                       # PASS (exit 0) on 2026-12-19
npx expo-doctor                         # 18/20 pass; see below
# Device runs (owner, after `npx eas login && npx eas init`):
npx eas build --profile development --platform all
npx eas device:create
npx eas build --profile preview --platform all
```

`expo-doctor` findings on 2026-12-19 (dependency hygiene, not fixed here — touches the lockfile):

- duplicate `expo-font`: `55.0.8` (nested under `expo`) vs `57.0.4` (top level) — de-duplicate;
- patch mismatches: `expo` ~55.0.32 expected / 55.0.31 found; `expo-dev-client` ~55.0.41 expected /
  55.0.40 found (`npx expo install --check`).

**Mock-covered:** no — there is no mock-provider path for EAS device runs (Expo cloud builds and
signing are the item). This remains real-account-only.

## What is blocked, in one line each

| Item | Blocker | Unblock env | Mock-covered |
|---|---|---|---|
| S2-1 Intelligence | local-development key only | real `ORBO_INTELLIGENCE_API_KEY` (`cpk-...`) | **Yes** — `/health`, Bot run + model turn, research sample/live; transcript persistence through a live gateway still real-only (R5) |
| S2-2 Voice | no provider key | `VOICE_PROVIDER`, `VOICE_MODEL`, `VOICE_API_KEY`, optional `VOICE_NAME` | **Yes** — `/api/voice/config`, `/api/voice/calls` SDP, TTS, Twilio phone call + signed callback, channel WS handshake; real audio path still real-only |
| S2-3 Google OAuth | no OAuth client | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `INITIAL_ADMIN_EMAILS`, `TRUSTED_ORIGINS` | **Partial** — single-user sign-in and Gmail adapter/token exchange are mocked; the Google consent screen and callback are real-only |
| Composio | no key | `COMPOSIO_API_KEY` + `ORBO_LIVE_COMPOSIO=1` | **Yes (governed path)** — app listing + enablement against the stub; real vendor suite still real-only |
| S2-7 EAS device runs | no Expo/EAS account | `EXPO_PUBLIC_EAS_PROJECT_ID`, owner `eas login` | **No** — real account only |
