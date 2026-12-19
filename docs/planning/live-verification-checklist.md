# Live verification checklist (S2-1..S2-3, S2-7)

> Status: static verification only where live credentials are absent. Nothing here was run against a
> live vendor during the 2026-12-19 check: the only Intelligence key on disk is a local-development
> stand-in (`cpk-local-development-...` in the gitignored `.env`), and no Composio, Google OAuth, voice
> or Expo/EAS credentials exist in the environment. No secrets belong in this file or in a commit.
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

## What is blocked, in one line each

| Item | Blocker | Unblock env |
|---|---|---|
| S2-1 Intelligence | local-development key only | real `ORBO_INTELLIGENCE_API_KEY` (`cpk-...`) |
| S2-2 Voice | no provider key | `VOICE_PROVIDER`, `VOICE_MODEL`, `VOICE_API_KEY`, optional `VOICE_NAME` |
| S2-3 Google OAuth | no OAuth client | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `INITIAL_ADMIN_EMAILS`, `TRUSTED_ORIGINS` |
| Composio | no key | `COMPOSIO_API_KEY` + `ORBO_LIVE_COMPOSIO=1` |
| S2-7 EAS device runs | no Expo/EAS account | `EXPO_PUBLIC_EAS_PROJECT_ID`, owner `eas login` |
