# ORBO — Production Launch Tracker (5,000 users + PWA + Desktop)

> Created 2026-12-22. Scope approved: **Section 1 (production readiness), Section 2 (launch blockers),
> Section 3 (PWA), Section 4 (desktop)**. **Section 5 (Baanzon Chat integration) is HELD for later.**
> Baseline: `main` = `wave-1-2` = `3a70f3a` (pushed). Legend: `[ ]` todo · `[~]` in progress · `[x]` done · `[!]` blocked (owner/external).

## Decisions still open (needed before some items)
- D1 Hosting shape: single ORBO cloud deployment with orgs (recommended) vs per-customer installs vs both.
- D4 Desktop shape: thin client to hosted ORBO (recommended) vs local all-in-one vs both.
- D5 Storage providers: object storage (R2/S3), Redis (Upstash/Redis Cloud), managed Postgres host.
- D6 Scale target: 5k total vs concurrent users; concurrent turns; retention; quotas.
- D7 Compliance: SOC2/GDPR/DPA; data residency.
- D8 PWA push VAPID keys (owner).
- D9 Model providers/keys + budget; Intelligence key.

---

## Section 1 — Production readiness for 5,000 users

### 1.1 Hosting & topology
- [ ] 1.1.1 Hosting target decided + sized (replicas, CPU/RAM, DB pool, pgbouncer).
- [ ] 1.1.2 Managed Postgres 17 + pgvector: primary + read replica + PITR.
- [ ] 1.1.3 2+ API replicas behind a load balancer; 1+ worker replicas.
- [ ] 1.1.4 Deploy manifests (compose prod / Helm chart `deploy/charts/orbo-diya`) updated for multi-replica.
- [ ] 1.1.5 Staging + production environments; CI/CD deploy workflow (GitHub Actions).

### 1.2 Shared state
- [ ] 1.2.1 Rate limiter moved out of process memory (Redis/edge) or edge WAF rate limit.
- [ ] 1.2.2 SSE/WebSocket fan-out across replicas (Redis pub/sub or sticky sessions) — channel activity, live screen, voice.
- [ ] 1.2.3 Sweeps safe with N replicas: verify advisory-lock/skip-locked for monitorSweep, routineSweep, researchSweep, deliverySweeps, memory sweep, purge; designate owner replica or worker.
- [ ] 1.2.4 Background job queue (task ledger) reviewed for multi-replica claim semantics.

### 1.3 Files & media
- [ ] 1.3.1 Attachments/PDFs/audio/video moved to object storage (signed URLs, lifecycle, quotas).
- [ ] 1.3.2 Per-tenant storage quotas + usage reporting.
- [ ] 1.3.3 Existing DB blob tables migrated (or dual-read path).

### 1.4 Compute isolation
- [ ] 1.4.1 Computer fleet: N `orbo-computer` workers, placement, gVisor, idle eviction, caps, queue when full, per-user fair share.
- [ ] 1.4.2 `orbo-browser` worker pool + queue.
- [ ] 1.4.3 Per-user concurrency limits and queueing for runs.
- [ ] 1.4.4 Egress policy / SSRF controls per tenant verified at fleet scale.

### 1.5 LLM capacity
- [ ] 1.5.1 Provider quota/rate-limit handling, retries/backoff, timeouts.
- [ ] 1.5.2 Model routing fallback chains wired into live loop (G5 classes).
- [ ] 1.5.3 Spend caps enforced (done in gate) + budget alerts + per-tenant model key override.
- [ ] 1.5.4 Token streaming backpressure; per-turn cost model + reporting.
- [ ] 1.5.5 Real model keys + Intelligence key configured (owner D9).

### 1.6 Reliability
- [ ] 1.6.1 Split `/health` into liveness + readiness; API graceful shutdown/drain.
- [ ] 1.6.2 Circuit breakers for Intelligence/Composio/Google/Twilio.
- [ ] 1.6.3 Idempotency on writes; DLQ view/alert for task ledger; job retries.
- [ ] 1.6.4 Backups: schedule `scripts/backup.sh`, off-site encrypted copy, restore drill, RPO/RTO documented.
- [ ] 1.6.5 DR runbook; zero-downtime migrations (expand/contract); schema version checks.

### 1.7 Security for public exposure
- [ ] 1.7.1 Production auth: OAuth/SSO configured, single-user refused, `NODE_ENV=production`.
- [ ] 1.7.2 Secrets manager (no `.env` on disk in prod); key rotation runbook.
- [ ] 1.7.3 TLS/HSTS/CSP review; dependency/vuln scan (SCA) in CI.
- [ ] 1.7.4 Penetration test.
- [ ] 1.7.5 Audit retention policy set; DSR export/erase verified (built); admin RBAC.
- [ ] 1.7.6 Rate limits per IP + per user; abuse controls; WAF rules; egress allowlist.
- [ ] 1.7.7 Sandbox hardening (gVisor) verified; credential vault + session TTL policy; SCIM.

### 1.8 Observability at scale
- [ ] 1.8.1 Log shipping (Loki/CloudWatch) + OTel traces/metrics export to Prometheus/Grafana.
- [ ] 1.8.2 Dashboards: latency, error rate, queue depth, active runs, DB pool, LLM spend.
- [ ] 1.8.3 Alerting + on-call; synthetic checks; `/metrics` token-gated (exists).
- [ ] 1.8.4 Per-tenant usage reports.

### 1.9 Tenancy & orgs
- [ ] 1.9.1 Decide single shared deployment with orgs vs per-customer (D1).
- [ ] 1.9.2 Org quotas, seat billing, usage export, org-scoped admins, data isolation tests.

### 1.10 Support & ops
- [ ] 1.10.1 Runbooks: deploy, rollback, incident, backup/restore, key rotation.
- [ ] 1.10.2 Status page, support intake, versioning/changelog, release process.
- [ ] 1.10.3 Migration pipeline + feature flags.

### 1.11 Performance
- [ ] 1.11.1 Load test at target concurrency (chat SSE, attachments, computer streams, research).
- [ ] 1.11.2 DB index review for hot queries (channels, messages, audit, tasks); pagination everywhere.
- [ ] 1.11.3 Bundle size (markdown chunk 448 kB); caching; cold-start.

---

## Section 2 — Launch blockers (code/owner items already tracked)

### 2.1 Owner inputs (F)
- [ ] 2.1.1 OAuth/SSO creds (Google/Microsoft/Okta/Apple), `ORBO_PUBLIC_URL`, `INITIAL_ADMIN_EMAILS`, allow-list/join policy.
- [ ] 2.1.2 Real model keys, real Intelligence key.
- [ ] 2.1.3 Legal docs/counsel, domain, EAS/store accounts, desktop signing certs.

### 2.2 Release (G)
- [ ] 2.2.1 Desktop 0.1.6/0.1.7 build + sign + updater config + key move.
- [ ] 2.2.2 Version bump 0.1.7 + changelog.
- [ ] 2.2.3 Host deployment; Cloudflare Access enable; store submissions.

### 2.3 Open internal items
- [ ] 2.3.1 Linux CI matrix green (pushed; verify after fixes).
- [ ] 2.3.2 Live vendor/gateway/device checks with real keys (mock-covered 10/10).
- [ ] 2.3.3 `@copilotkit/aimock` dev dep replaced or accepted.
- [ ] 2.3.4 `before_tool`/`after_tool` hooks fired; live route classes (fast/cua/local); `/goal` in browser path; worktree cd.
- [ ] 2.3.5 Passkey proxy signing verifier; mobile voice PCM capture; minisign.

---

## Section 3 — PWA

- [ ] 3.1 Service worker: precache app shell, runtime cache, offline fallback, background sync, push handler, update prompt, cache versioning.
- [ ] 3.2 Manifest: 192/512 + maskable icons, shortcuts, share_target, screenshots, display_override, orientation, categories, lang, launch_handler, protocol_handlers (`web+orbo:`), file_handlers, stable id.
- [ ] 3.3 Offline & resilience: offline shell, cached recent chats read-only, outbox queue for sends/approvals, conflict handling, connectivity banner, IndexedDB cache (TanStack Query persistence), SWR lists.
- [ ] 3.4 Push notifications: Web Push (VAPID) + server push sender + subscription storage/routes, permission UX, deep-link routing, quiet hours.
- [ ] 3.5 Install UX: install prompt, iOS add-to-home instructions, standalone detection, safe-area insets, shortcuts, badge API, share target → composer, file handler → Spaces/attachments, window-controls-overlay.
- [ ] 3.6 Background capabilities: periodic background sync (approvals/inbox), Web Share outbound, wake lock (live screen/voice), media session controls (TTS/voice), notifications for routine results, clipboard/file system access.
- [ ] 3.7 Platform behaviour: WebRTC voice in standalone PWA (iOS), mic/camera permissions, iOS push (installed), PWA auth/session, deep links, update flow.
- [ ] 3.8 Performance: code-split markdown/editor/charts, preload critical chunks, Lighthouse PWA ≥ 95, installability audit.

---

## Section 4 — Desktop

- [ ] 4.1 Release artifact: signed Windows MSI + macOS DMG (arm64 + x64) + Linux AppImage/deb via CI; Windows code signing cert; Apple Developer ID/notarization (G accounts); updater endpoint + minisign key rotation.
- [ ] 4.2 Embedded runtime: thin-client mode to hosted ORBO (server URL + sign-in, no local Docker) first-class; keep local all-in-one (stack.rs) as self-hosted desktop; decide D4.
- [ ] 4.3 Desktop parity: native notifications (tray + toast), global hotkey/summon, tray badge, menu-bar presence (done), auto-update when idle wired to real updater, deep links (`orbo://`), file associations (PDF/docs → Spaces), native file dialogs/drag-drop, clipboard, screen capture for computer-use, local computer-use sidecar (opt-in exists), iMessage bridge (macOS), workspace context reporting, offline cache, multi-window.
- [ ] 4.4 Reliability: crash reporting, logs viewer, auto-reconnect, update rollback, first-run wizard (provider/URL/sign-in), installer flow, uninstall cleanup, OS compatibility matrix.

---

## Section 5 — Baanzon Chat integration (HELD — do not start)
- [ ] 5.1 Integration pattern (embed / API+SDK / native Dots) — decide later.
- [ ] 5.2 Identity & SSO federation.
- [ ] 5.3 Tenancy mapping.
- [ ] 5.4 Embedding plumbing (CORS/BFF, frame-ancestors, postMessage bridge, `/embed`).
- [ ] 5.5 Product surface.
- [ ] 5.6 Partner API (v1, keys, webhooks, OpenAPI, SDK).
- [ ] 5.7 Pilot + joint load test + SLA.

---

## Sequencing
1. Wave A — production foundation (1.1–1.11) + 2.3 items.
2. Wave B — launch blockers 2.1/2.2 (owner) parallel.
3. Wave C — PWA (3.1–3.8).
4. Wave D — desktop (4.1–4.4).
5. Wave E — polish + final verification.
6. Baanzon — later.

## Log
- 2026-12-22: Tracker created. Approved: 1, 2, 3, 4. Held: 5 (Baanzon).
