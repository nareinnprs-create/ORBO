# G37–G40: enterprise seats, org controls, auth, secrets

## G37 — Seats, spend caps, usage, trials, upgrade surface
- Tables (migration `0075_g37_g40_enterprise_auth.sql`): `seat_assignments`, `spend_caps`,
  `trial_grants`. Keyed by `subject_kind` (`org` with id `""`, or `user` with the user id).
- Store: `server/src/admin/enterprise-store.ts` (`createEnterpriseSettingsStore`). Usage figures
  come from `governance-store.usageSummary` (`usage_metering` priced from `model_prices`); nothing
  invents a cost. `spendVerdict` is the shared cap math.
- Routes (admin): `GET /api/admin/enterprise/billing`, `PUT /seats`, `PUT /spend-caps`,
  `POST /trials`, `DELETE /trials/:id`.
- Person surface (read-only): `GET /api/me/enterprise` — own usage bar, tighter of personal/org
  cap, upgrade hint. Mounted in `app.ts` (`createMyEnterpriseRoutes`).
- Admin UI: `EnterpriseBillingSection` in `app/src/components/admin/enterprise-billing.tsx`,
  rendered from the Enterprise controls page.

## G38 — Org controls
- `org_policies` table (`public_share_restricted`, `enterprise_team_features`).
- `service_accounts` table: non-human actor with a scoped bearer token (`obot_agt_…`, hash stored
  only, token shown once). `server/src/auth/service-account.ts` resolves the token and exposes
  `allowServiceAccount(settings, requireUser, scope, auditStore)`; the SCM routes accept a
  `read`-scoped service account.
- Routes (admin): `GET/PUT /api/admin/enterprise/org-controls` (policy + repo allowlist summary
  from `scmService.listAllowlist()` + service accounts), `POST /service-accounts`,
  `PATCH/DELETE /service-accounts/:id`.
- Public-share restriction enforced on `POST /api/agents` and `PATCH /api/agents/:agentId` when
  `visibility === "public"` (`publicShareRefusal`, fails closed). Team features refusal gates the
  `teamBots` capability (`teamFeaturesRefusal`).

## G39 — Auth: Apple, passkeys, sandbox passkey proxy
- Apple: `APPLE_OAUTH_CLIENT_ID` (Services ID), `APPLE_OAUTH_CLIENT_SECRET` (Apple's ES256-signed
  client-secret JWT), optional `APPLE_APP_BUNDLE_IDENTIFIER`. Wired into `config.ts`
  (`AuthConfig.apple`, `configuredAuthProviders`) and `auth/index.ts` (`socialProviders.apple`).
  App/mobile sign-in screens render the Apple button from `/api/capabilities`.
- Passkeys (Better Auth 1.7.14 has no passkey plugin, so implemented here): tables `passkeys`,
  `passkey_challenges`; `server/src/auth/passkeys.ts` (`createPasskeyStore`, `PasskeyVerifier`,
  single-use challenges, default verifier refuses everything); `server/src/auth/passkey-routes.ts`:
  - `/api/passkeys`: list, `POST /register/options`, `POST /register`, `DELETE /:id`.
  - `POST /api/passkeys/sign-in/options`, `POST /api/passkeys/sign-in/verify` (verifies, then
    delegates session issuance to an injected `completeSignIn`; 501 without one).
  - `/api/computers/passkey/assertion`: the sandbox proxy consumed by agent-orbo-computer's
    passkey-store responder; owner-only, single-use challenge, returns the page's assertion shape.
- App sign-in: `signInWithPasskey` in `app/src/lib/auth/client.ts`; passkey button in
  `app/src/routes/sign.tsx`. Mobile: Apple in the provider list; `passkeySignInSupported()` flag.

## G40 — Secrets handling
- Desktop vault (`desktop/src-tauri/src/vault.rs`): Windows uses DPAPI (`ProtectedData`,
  `CurrentUser`) with plaintext over stdin; macOS/Linux uses an owner-only file (0600/0700, atomic
  rename, symlink/reparse-point refusal). `is_secret` now also classifies `APPLE_OAUTH_CLIENT_SECRET`,
  `SCIM_BEARER_TOKEN`, `ORBO_DESKTOP_HOST_TOKEN` as credentials (Services ID and bundle id stay
  settings). Tests in `vault.rs` (`cargo test vault::`, 25 pass).
- Server vault: `KEY_ENCRYPTION_KEY` encrypts credentials (`server/src/credentials.ts`) and SSO
  configs (`auth/encrypt-sso-config.ts`); OAuth tokens are encrypted by Better Auth.
- Machine identity: the desktop identifies the machine to the server with `ORBO_DESKTOP_HOST_TOKEN`
  (a fresh per-run bearer for the native host worker; stored in the OS vault) and the deployment's
  own tokens (`ORBO_AGENT_TOOL_TOKEN`, `ORBO_MANAGED_AGENT_TOKEN`, `WORKER_SHARED_SECRET`,
  `ORBO_COMPUTER_TOKEN`, `SUPERVISOR_TOKEN`) — all on the `is_secret` list. A service account
  (`obot_agt_…`) is the non-human actor identity for API callers; its token is stored only as a
  SHA-256 hash and checked with the same hash/`sameToken` helpers as Bot callback tokens.
