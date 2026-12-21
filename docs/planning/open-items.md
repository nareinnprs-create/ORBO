# ORBO — Open items to revisit later

> Created 2026-12-19. State: `wave-1-2` = `main` = `7eaceeb` (local), working tree clean.
> Covers everything still open after the A–E + P0–P2/S1–S3 + R-items closure waves.
> F (owner inputs/legal) and G (hosting/release/accounts) are held by owner instruction.

## 1. Needs Linux CI (cannot be closed on this Windows machine)

- [ ] **R1** Full `bun run test:ci` must exit 0 on Linux CI (production NO-GO condition 1). Last Windows run: 7329 tests / 215 fails, all Windows-environmental (`start.sh` mktemp / no Git Bash, symlink EPERM, Unix socket, timeouts). Real HEAD drifts it exposed are fixed (`createApp` positional order, `tests/workspace.test.ts` workspaces).
- [ ] **R2** Confirm residual Windows-only server failures are green on Linux: `approvals-native`, `attachment-routes`, `learning-mastra`, `production-loader-boundary`, `provider-oauth` (symlink/inode), `tool-selection-environment-restoration*`, plus `start.sh`/compose/computer symlink tests.
- [ ] Coverage probe already passes (`bun scripts/test-ci.ts --coverage` exit 0: gateway 99.51%, client 85.57%, app client 83.02%). Whole-tree `bun scripts/test-ci.ts` not green on Windows only.

CI parity commands:
```bash
# pgvector/pgvector:pg17, POSTGRES_DB=orbo_test POSTGRES_USER=orbo POSTGRES_PASSWORD=orbo, port 5432
export DATABASE_URL=postgres://orbo:orbo@localhost:5432/orbo_test
export TEST_DATABASE_URL=postgres://orbo:orbo@localhost:5432/orbo_test
bun install --frozen-lockfile
(cd agent-orbo-bot && bun install --frozen-lockfile)
(cd agent-orbo-langgraph && bun install --frozen-lockfile)
(cd agent-orbo-mastra && bun install)
(cd desktop && bun install --frozen-lockfile)
(cd server && bunx drizzle-kit migrate --config=drizzle.config.ts)
bun run test:ci
```
CI pins bun 1.3.14 (local machine 1.4.4).

## 2. Needs owner keys / live environment

- [x] **R5** (mock-covered 10/10 by scripts/verify/live-harness.ts; real gateway still key-only)
- [ ] **R5** Live Intelligence gateway: confirm transcript persistence on the run path with the in-memory driver (`copilot-layer/run-driver.ts`); currently only exercised against a fake Phoenix socket.
- [ ] **R6** Live WebRTC/Realtime voice call; live Google OAuth consent + Gmail/Calendar refresh; live Composio (keyless path fails loudly as designed).
- [ ] **R7** EAS/device mobile verification. `expo-doctor` 18/20: duplicate `expo-font` (55.0.8 nested vs 57.0.4), patch mismatches `expo` ~55.0.32 vs 55.0.31 and `expo-dev-client` ~55.0.41 vs 55.0.40 (lockfile-touching, left).
- [ ] **R12** `@copilotkit/aimock` dev dependency remains (9 test files + `scripts/mock-knowledge-mcp.ts`; faithful shim is ~10 MB multi-provider router — dedicated follow-up if ever needed).
- Checklist with exact env vars/commands: `docs/planning/live-verification-checklist.md`.

## 3. Held by owner instruction — F (owner inputs)

- [ ] **F-1** 56 owner slots / 9 files: terms, privacy (counsel review, governing law, contacts, effective dates), SECURITY, versioning, backup-restore, CONTRIBUTING, desktop-updater (8), mobile-release (9), `mobile/eas.json` (4). Status: `docs/planning/owner-slots-status.md`.
- [ ] **F-2** Runtime secrets/config: model/provider key, real Intelligence key, `INITIAL_ADMIN_EMAILS` + OAuth creds, allow-list, `ORBO_PUBLIC_URL`/domain.
- [ ] **F-3** Tracker row `6.7` (uvicorn now pinned `0.34.3` in 7 harnesses; row left open for owner sign-off) — confirm and tick.

## 4. Held by owner instruction — G (hosting / release)

- [ ] **G-1** Hosting Track A: RunPod pod (stopped), image build, tunnel, DNS/Access (Zero Trust Access enable click, `devops@` verify, MX decision, registrar transfer, rotate CF token), TLS.
- [ ] **G-2** Desktop 0.1.6: build + sign MSI, paste updater block into `tauri.conf.json`, move minisign key off-machine (password stored in `.secrets/desktop-updater-password.txt`, gitignored).
- [ ] **G-3** Release: version/CHANGELOG bump (0.1.7), merge/push `wave-1-2` to remote, mobile store submissions, Track B P3 (phone voice/TTS/marketplace), deferred iMessage/webauthn/egress tunnel.
- [ ] **G-4** Production NO-GO conditions from 2026-10-30 report: fresh secrets for public dev tokens, real `docker compose build` + end-to-end stack smoke on target host (local smoke passed 2026-12-19), flake band on healthy CI Postgres.

## 5. Known low-risk leftovers / notes

- [ ] Origin sweep residue outside first-party src is categorized (legacy env fallbacks `COPILOTKIT_TELEMETRY_*`/`CPK_TELEMETRY_ID`/`COPILOTKIT_LICENSE_TOKEN`, vendor URLs, vendored `copilotkit_stream` symbol, upstream pin CI assertions, product name "CopilotKit Intelligence", historical records). Unavoidable wire identifiers: `/api/copilotkit`, `CopilotKit*` re-exports, `@copilotkit/aimock`, stored `opendots`/`openmuse` thread ids, `copilotkit_load_skill` legacy alias.
- [ ] `memory/mining.ts` shortcut: direct `/bot` chats now get a `threads` row on `/api/threads/mint` but no channel mapping, so the mining offer query still does not see them.
- [ ] `docs/planning/32-phase9-parity-status.md:121` claims `/api/health`; canonical is `GET /health` (doc-only, planning record).
- [ ] `orbo-computer` image built locally (2.14 GB); rebuild after server/Dockerfile changes if reusing.
- [ ] Long-lived dev DBs migrated before migrations 0066/0067 were finalized must be recreated (Drizzle records only journal `when` timestamps, no content hashes).
- [ ] Vendored learned-skills registry (`server/src/learning/learned-skills.ts`) now evolves with ORBO — port upstream security fixes manually.
- [ ] Evidence bundles: list cap 200 (default 50), detail fetch added; headless + browser card recording done.
- [ ] `review_space_page` renderer unit-tested only; not exercised in a live chat.
- [ ] Desktop `MINTED` (`BROWSER_SECRET`) / `REQUIRED` (`apps`) verified by cargo tests only; full desktop build held in G.
- [ ] `start.ps1` verified by parser + `-CheckOnly` only (no real mint/start run); `start.sh` bash `-n` clean.
- [ ] `scripts/backup.sh` real dry-run passed (dump/restore/rotation/failure codes); chmod bits no-op on NTFS.
- [ ] `Productionready1.md` 2026-10-30 report sections annotated historical; row `6.7` intentionally open.
- [ ] `apps/browser` is snapshot-only (text/html, no JS/screenshot); `html:false` text-only option added.
- [ ] i18n scaffold added (app + mobile `i18n.ts`); English-only default, no translations yet.
- [ ] Teams = existing groups + roster `groupName` reuse (no team entity); SCIM token management env-only; B10 SSO wizard validates/registers via Better Auth.

## 6. Where things are recorded

- Tracker: `Productionready1.md` (log entries 2026-12-19).
- Roadmap ledger: `docs/planning/40-owner-roadmap.md`.
- Live verification checklist: `docs/planning/live-verification-checklist.md`.
- Owner slots: `docs/planning/owner-slots-status.md`.
- Quarantine register: `docs/planning/35-quarantine-register.md` (Q-28 unblocked; Q-01–Q-07 live-env; platform-only rows documented).
