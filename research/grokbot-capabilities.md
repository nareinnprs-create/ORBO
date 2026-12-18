# Grok Bot — desktop capability inventory (config/log/flags analysis)

Machine: C:\Users\manag · Windows 11 (10.0.26200) · Analyzed 2026-11-12.
Method: read-only inspection of config, JSON, logs, and Statsig flag bootstrap. No binaries unpacked, no decompilation, nothing modified. Secret values redacted.

---

## 1. Product identity

| Field | Value | Evidence |
|---|---|---|
| App name (user-facing) | **Grok Bot** ("Grok Bot desktop agent") | installer.exe FileDescription; sentry `app_name`; `Roaming\Grok Bot\` |
| Internal codename / release | **sand** — `release: sand@0.71.2`, UA `Sand/0.71.2` | sentry scope_v3.json; statsig user |
| App version | **0.71.2** (internal) vs **1.0.1** (public installer naming: `Grok_Bot_1.0.1_Setup.exe` in Downloads) | desktop-status.json; Downloads |
| Built at | 2026-10-14 (`appBuiltAt` 1791999588207) | dune-reliability pid file |
| Install date | 2026-10-19 (`installation_date2` epoch in Local State) | Local State |
| Framework | **Electron 42.1.0**, Chrome runtime 148.0.7778.97, Node 24.15.0, x64 | sentry contexts |
| Vendor | **xAI** (evidence: `connectors-gateway.grok.com`, `auth.grok.com`, `auth.grokipedia.com`, `auth.grokusercontent.com`, in-sheet hosts `x.ai`, `x.com`, announcements reference "Grok Build" and `#grok-build-product-feedback`) | statsig configs |
| Underlying engine | **Cursor (Anysphere) client/backend fork**: hosts `api.cursor.com`, `downloads.cursor.com/computer-use-sidecar`, hints literally say "Use /skills to give Cursor specialized knowledge" and "Try Cursor Grok 4.7 via /model", repo allowlist `anysphere/*`, "Cursor /goal" prompt template, `cursor-machine-id` in secrets file | statsig configs |
| Auth stack | WorkOS AuthKit (`workos.com`, `authkit.app` in in-sheet hosts), Google, Apple sign-in; app reported `signedIn: false` | statsig config 3087400316 |
| Auto-update | custom `sand-updater` (`%LOCALAPPDATA%\sand-updater\installer.exe`, 118 MB staged installer, FileVersion 0.71.2), `autoUpdateWhenIdle: true` user setting, update checks on startup logged `track: stable`, config exposes `releaseTrack` / `unlockInternalTracks` (internal/nightly/canary tracks exist; statsig custom says `isDebugOrNightly:false, isCanary:false, clientChannel:"stable"`) | settings.json; log spill; statsig |
| Telemetry | Sentry (`sand` env, structured log spill w/ ack counters: ship_failed, overflow_evicted, replay_expired, backend_dropped, account_rotated), Statsig (server-core-node SDK 0.22.0), `can_record_session` + session recording privacy settings | spill JSON; bootstrap |
| Privacy mode | `isInPrivacyMode: true`, `privacyModeType: "NO_STORAGE"`, `isServiceAccount:false`, `isEnterpriseUser:false` | statsig user custom |

Not found: Start Menu shortcut, registry uninstall entry, or installed app directory — only the staged updater installer + user profile data. App ran once (~100 s, pid 15312) and quit.

---

## 2. Capability inventory

Statsig bootstrap: 3553 feature gates + 724 dynamic configs + 15 layers, all **djb2-hashed names**; config *values* are readable JSON. 618 configs carry values; 231 are non-boilerplate. Dictionary attack recovered 19 gate names; the rest remain hashed. Findings below are from readable values, settings, and logs.

### 2.1 Agent core (Cursor-engine)
- **Executor kinds**: `backendHttpMcp`, `cloudAgent`, `agentHost`, `localIde`, `remoteExtensionHost` (config 2449618138) — one agent runtime spanning local IDE, cloud, and remote extension hosts.
- **Temporal workflows**: `temporal-grok-bot/grokbotturnworkflow` and `grokbotsubagentworkflow` (per-route token-bucket rate limits, enforced) — server-orchestrated agent turns.
- **Cloud agents**: "Cloud Agent startup time is currently degraded" service banner config; `background_composer_proxy`, `remote_agent_host_presence`, `listenvironments`; cloud agent PR state polling cadences.
- **Modes**: Plan mode (`/plan`, Shift+Tab cycling), agent mode, `/goal` condition loop (an LLM judge evaluates whether a stated goal condition is satisfied by the transcript — config 3477538629), `/debug` instrumentation, `/run-everything` (skip all approvals), auto-approve toggle (Ctrl+O) with **risk-tiered auto-approval** `auto_approve_risks: [very_low, low, medium]` (config 210955885).
- **Subagents**: parallel subagents ("Use subagents to parallelize work and preserve context"), `send_subagent_message` tool ("Subagent Messaging is here!"), `/in-cloud` cloud subagents (startup tip), `skipSubagentDelegation` flag, subagent commit-outcome sampling.
- **Multi-agent dashboard**: `/dashboard` (Ctrl+\) "see and manage all your agents in one place"; terminal horizontal tabs, sticky singleton tabs, max 32 running (`maxRunning: 32`).
- **Git/worktree UX**: start in fresh worktree with `-w`, resume session `-r <session-id>`; `/compact` context compaction; message queueing/interjection (Ctrl+Enter).
- **Coding tools budget**: editFile max 150k chars / 3.5k lines, readFileV2 up to 200 MB, fileSearch 10 results, dir-listing budgets (config 475765474).
- **User-intent memory mining**: a scheduled agent ("fiercefalcon" model) reads up to 100 past transcripts, extracts repeated corrections/preferences with evidence standards, critiques + synthesizes into an `index.md` injected into all future agents; includes derived "autonomy preference" (config 4183269585). Plus `memory_v2` enabled, `/learn` skill ("learn from your past traces"), slash-command tags `memory: new, learn: new`.
- **Skills**: `/skills` (specialized knowledge), `skillDescription` config, `todoskill` gate (off), hooks (`hooks_ready_timeout_ms`).
- **Workflows**: `/workflows` ("Try out workflows using /workflows").
- **Side-question agent**: template for a lightweight no-tools agent answering side questions mid-run (config 1398599215).
- **Model routing**: 109 compass/routing experiment configs (taxonomy, prompt variants, fallback chains, cost limits, satisfaction thresholds); models referenced: `grok-4.5` (EOL, upgrade path), `grok-4.6`, "Cursor Grok 4.7", `sand-default`, `sand-cua`, `sand-automation`, `composer-2-fast`, `composer-2.5`, `composer-2.5-fast`, `composer-*-training`; `codex_above_opus: true` ranking experiment; auto model switch treatment (`suggested_model: grok-4.6`).
- **Local inference**: `local_loop_inference` telemetry channel, `cinderleaf_quantization`, `vega_mxfp8_arm` (MLX-style quantization flags — local model inference paths exist).

### 2.2 Computer use
- **User gate**: `%USERPROFILE%\.grokbot\local-computer-use-gate.json` = `{"isOn":false}` — separate, explicit opt-in switch for computer use.
- **Sidecar**: Cursor **computer-use-sidecar** distributed from `downloads.cursor.com/computer-use-sidecar/releases/explicit/` (versions 3.24.0-pre.14/.15 and 3.27.0-pre.0 manifests, win32 x64/arm64 + darwin) — a separately-versioned, independently-updated binary that drives the UI.
- **CUA model**: `sand-cua` modelId config — dedicated computer-use agent model.
- **Browser verification**: `ui_browser_verification_prompt_enabled` (in 109 routing configs — likely a shared UI payload) — prompt when the agent drives a browser.
- **Hosted/remote browser**: `novnc_port_token_min_version` (noVNC live view of cloud agent browsers), `min_client_version 0.61.0`, browser **visual editor** (`cursor.com/blog/browser-visual-editor` default URL).
- **In-sheet auth hosts** for the embedded browser: x.ai, x.com, twitter.com, workos.com, authkit.app, cursor.sh, auth.grok.com, auth.grokipedia.com, auth.grokusercontent.com, appleid.apple.com, accounts.google.com (config 3087400316).
- **"forever box"**: `Partitions\sand-forever-box\` — persistent Chromium partition for the agent's browser (survives restarts).

### 2.3 Sandboxing ("box")
- **OS sandbox on**: startup logs `os_sandbox: true`, `hw_accel: true`.
- **Box** = the sandboxed environment: `box_migration_watch` watchdog (3 s cadence, drop after consecutive failures), `mcp-manager install-backfill` + `box-settings-list` edge calls, `sand-forever-box` persistent partition, `.grokbot\.grokbot-data-root-v1` data-root marker file.
- **Egress tunnel**: user setting `egressTunnelEnabled` (false here) — controlled network egress for the box.
- **WebAuthn proxy**: `webauthnProxyEnabled: true` (settings.json) — passkey/WebAuthn requests from the sandbox proxied through the trusted app (lets the agent hit sites requiring passkeys without giving the sandbox authenticator access).

### 2.4 MCP client
- `mcpBoxServers: []` — MCP servers attached to the box, per-user.
- Per-server customization: `mcpCustomInstructions`, `mcpCustomInstructionsByServerId`, `mcpDisabledToolsByServerId` (per-server tool toggles).
- **Hosted MCP OAuth**: `hosted_mcp_oauth_callback_min_version 0.56.0`, OAuth attempt TTL 24 h, refresh/registration locks (configs 926606732, 4241911650).
- **MCP resilience**: full retry/timeout policy — fast retries, network resume reconnect, tool-call bounded timeouts (idle 120 s / total 1 h max), session 404 tombstones, degraded probes (config 612706607).
- **MCP auth UX prompts**: agent-facing prompt templates for "Authenticate this MCP server…", error and needs-auth status messages referencing "Cursor Settings" (config 1042692817 — leftover Cursor branding).
- Executor kind `backendHttpMcp` — remote HTTP MCP servers run backend-side.
- Startup log: `mcp-manager` attempted `box-settings-list` / `install-backfill` (failed while signed out).

### 2.5 Outbound channels / first-party send tools
Config 170940096 ("firstPartySendTools") — the agent can send through:
- **Phone calls**: `place_phone_call`.
- **iMessage**: `SendIMessage` (macOS surface).
- **Email**: `SendEmail` / `agent_email`.
- **Slack**: `slack_send_message`, `slack_schedule_message` via `mcp.slack.com`.
- **Gmail**: `send_message/reply/forward/send_email/send_draft` via `gmailmcp.googleapis.com` (and cursor rest-mcp host).
- **Outlook**: `send_mail/reply/forward` via rest-mcp.
- Safety wrapper: `labelAutoReviewSends`, `autoReviewSendsSampleRate`, `lowStakesReviewedSampleRate` — outbound sends sampled/reviewed; `skipSubagentDelegation` guard.
- **Messages app integration**: user setting `messagesEnabled` (false) — desktop "Messages" surface.

### 2.6 Connectors / plugins marketplace
- **Plugin catalog with role-based onboarding** (configs 2395950393/3474093626/2487602440): recommended plugins + seeded starter prompts per job role (software-engineer, PM, designer, marketer, data, researcher, educator, student, operations): figma, vercel, linear, notion, slack, datadog, supabase, amplitude, databricks, hex, jira, context7, gmail.
- **Enterprise connectors**: workday, whatsapp-business, quickbooks-online, zoho-books, zoho-crm (config 1339983676).
- **Grok-only connectors**: `finance` via `connectors-gateway.grok.com/gateway/v1/finance/mcp`, `sharepoint` via cursor rest-mcp (config 426999964).
- **Zoom** MCP host list (mcp.zoom.us regional), currently disabled (config 786168003).
- **Data sinks**: onedrive, google-drive, gmail enabled; slack disabled (config 1419909461) — agent can export/store to user clouds.
- **SCM/PR integration**: GitHub/GitLab/Bitbucket/GHE forges, PR checks polling with caches/backoffs, PR-for-branch queries, GitLab emoji reactions, CODEOWNERS cache; `scmservice/batchgetpullrequestforbranch|status` Temporal routes; install-repos pagination.
- **Cloud file sync**: S3 multipart upload/download store with presign windows, project notes polling, path sync (config 3536489386) — cloud workspace filesystem.
- `web_mode: on` / `mode: off` config (web search tooling toggle).

### 2.7 Scheduling / proactive behavior
- **Automation model**: `sand-automation` modelId (config 3437584491) — dedicated model for automation/routine runs.
- **Proactive nudges**: rate-limited prompt suggestions — `snooze_duration_hours: 1, max_prompts_per_day: 3, max_prompts_per_version: 5, min_hours_between_prompts: 48` (config 1163396487); quiet periods 24 h after install/first launch.
- **Reconnect/safety poll loop**: `safety_poll_interval_ms: 60000`, `enabled_platforms: ["web"]` (config 414438724).
- **Slack scheduled messages** (above), `/goal` long-running condition loops, background terminal commands (Ctrl+B).
- **Menu-bar/tray presence loop**: config 3453778255 — poll cadences (active 15 s / idle 60 s), `menuCap: 15`, engagement throttling, `enablePower/Poll/Engagement`, main-process cloud refresh — an always-on menubar/tray agent surface.
- App polls "app usage window" (`grok-app_usage_window_server` gate recovered = **true**) — tracks which apps/windows the user is in (context for the agent).

### 2.8 Voice / input
- **TTS experiment**: recovered gate `client_ttsexperiment` (false here).
- Speech dir exists at `%LOCALAPPDATA%\speech` (shared with other apps — weak signal).
- Rich text input: spellcheck en-US, file `@`-attachments incl. `@!` hidden files, **video attachments** (5 per request, 36 MB inline / 15 MB signed-URL caps), docs, images (config 1083287312/2798337684).

### 2.9 Auth model / accounts / team
- WorkOS AuthKit + Google + Apple OAuth in embedded browser; `auth.grok.com` / `auth.grokusercontent.com` (xAI-owned identity + user-content storage domains).
- User scope flags: `isEnterpriseUser`, `isEnterpriseTrialUser`, `isServiceAccount`, `shouldUseNewPricing`, `accountScopes` map in settings.
- **Enterprise team seats**: config 3150319764 — `standardSeatAmountCents: 50000` ($500/seat), trial grant `individualAmountCents: 25000` ($25 credit), grant TTL 7 d, claim window 21 d, launch date 2026-08-11; `included_usage_dollars: 40`, `credit_dollars: 25` launch promos.
- **Usage-limit policies**: policy ids 34/140, API vs Auto+Composer usage bars with separate labels, spend caps `v3_spend` gate, on-demand spend messaging (config 3715035710); upgrade upsells (`render_upsells: true`, "Upgrade to Pro" checkout URL `api/auth/checkoutDeepControl?tier=pro`).
- **Org controls**: `orgs: ["*"]` enrollment w/ UI toggle (config 466924536), repo allowlists (`anysphere/*` example), `honorPublicReads/allowSetPublic: false` (share restrictions).
- **Secrets handling**: `sand-secrets.json` stores machine identity only — keys: `version`, `cursor-machine-id` (value redacted; 137 B file). Chromium os_crypt DPAPI key in Local State (standard Electron; value redacted).

### 2.10 Monitoring / reliability / polish infra
- Structured desktop log spill with delivery acks and replay; dune-reliability heartbeat pid files (`bootOutcome`, `mainFaultSeen`, `childDeaths`); Sentry with heap/loaf profiling, ANR watchdogs (`block_threshold_ms 15000`), CPU/memory agent monitoring (`cpu_high_pct 95`, low-memory thresholds), emergency heap profiling, extension-host kill policies, hang/jank detection (`slow_interactions`, `ui_freezes` ratios in release-hold config).
- Feedback surveys with categories + cooldowns ("How did the agent do?" — wrong answer/bad code/incomplete/too slow), **glass overlay** (`glass_enabled: true`, "Glass Window", TAHOMA product code enabled / CURSOR_SDK code disabled).
- Announcement system: in-app announcements feed (e.g., "New /learn skill!", "Subagent Messaging is here!"), service-degradation banners, marketing banner slots (`banner_url_dark/light`, `start_date`), ad slots (`ad_id_to_show`).
- Onboarding: `onboarding_experience_type: new`, `allow_skip_github`, `data_sharing_new` modal, welcome cards, role-picked starter prompts, install-hints nudge ("Install Cursor CLI?" — leftover), startup tips pools (2 variants), in-app `?` hint system.
- Updates while idle; update check on startup with flags-age correlation.

---

## 3. GA vs experimental (bootstrap assignments)

Rule distribution across 724 configs: **289 launchedGroup (GA)**, 402 default, 15 at 100 %, 5 disabled, 5 at 0 %, 1 at 90 %, 1 at 15 %, 3 override, 3 targeting-gated. Gates: 1578 ON / 1975 OFF for this (signed-out) user; 3258 gates carry non-default rules.

| Capability | Read |
|---|---|
| MCP core, retry/resilience, hosted OAuth | GA (default configs, version-gated floors) |
| First-party send tools (phone/iMessage/email/Slack/Gmail/Outlook) + send review sampling | Default-on payloads, sampled review — GA with safety scaffolding |
| Connectors marketplace + role onboarding | GA (default rule, full catalog shipped) |
| Computer use sidecar | Sidecar manifests pinned but configs **disabled**/pre-versions (3.24-pre/3.27-pre), user gate OFF by default → **experimental/opt-in** |
| Egress tunnel | Off by default, user setting → opt-in/experimental |
| WebAuthn proxy | **On by default** → GA |
| Messages integration | Off by default → opt-in |
| Cloud agents / background composer | GA infrastructure, with degradation-banner config |
| Subagents + subagent messaging | GA (announced as shipped; startup tip) |
| `/learn`, memory_v2, intent-mining (fiercefalcon) | Tagged "new", GA announcement — recent GA |
| `/goal` loops, `/run-everything` | Present in hints (GA surface), risk-gated |
| TTS | Experiment, off (`client_ttsexperiment: false`) |
| Model auto-switch to grok-4.6 | Layer treatment (`treatment: auto_switch`) — **experiment** |
| Effort-first compact models | `control` variants — **experiment** |
| Usage-limit increases (start_usage_limit_group: treatment) | **Live experiment** (treatment vs control across many configs) |
| Local inference (cinderleaf/vega_mxfp8_arm) | Telemetry channels exist; no user-facing default → **internal/experimental** |
| Glass overlay / TAHOMA | `glass_enabled` true in survey config; experiment names tahoma_0629/0703 → **experiment ramping** |
| Zoom connector | Disabled → off |
| Enterprise connectors (workday/quickbooks/zoho/whatsapp) | Default-on config → GA (enterprise-facing) |

---

## 4. "Finished product" signals

- Idle-time **auto-update** with stable/nightly/canary tracks + staged installer.
- **Window state persistence**, menu-bar/tray loop, single-instance pid/heartbeat files, crash watchdogs, ANR + heap + CPU monitors, emergency profiling — real desktop-app reliability plumbing.
- **Structured log spill** with delivery ack/replay counters and per-account rotation — mature telemetry.
- Role-based **onboarding** with seeded starter prompts per job title, data-sharing modal, skip-GitHub, welcome cards, startup tips, `?` hints, in-app announcements, degradation banners.
- **Connectors marketplace** (20+ integrations incl. enterprise: Workday, QuickBooks, Zoho, SharePoint, WhatsApp Business) with role recommendations.
- **Usage meters + upsells** (API vs Auto+Composer bars, policies, upgrade checkout) — monetization built in.
- **Feedback loop**: post-turn categorized surveys with cooldowns; glass overlay.
- Multimodal attachments (video/docs/images) with signed-URL upload pipeline.
- Team/enterprise: seats, org enrollment, repo allowlists, trial credits.
- Accessibility-adjacent polish: spellcheck dictionaries, i18n language resolution in boot telemetry, OS sandbox + hw-accel telemetry.

---

## 5. ORBO comparison hooks

| Grok Bot capability | ORBO equivalent | Status |
|---|---|---|
| Electron desktop app, auto-update | Electron desktop | **HAS** (verify updater track system) |
| Mobile companion (`mobile: true` config) | Expo mobile | **HAS** |
| Cloud agents (Temporal, background) | Bots run server-side | **HAS** (check per-agent orchestration polish) |
| Multi-agent dashboard (/dashboard, 32 concurrent) | Bot management UI | **HAS** (confirm concurrent-agent view) |
| Subagents + subagent messaging | Subagent patterns | **PARTIAL** — inter-agent messaging tool unclear |
| MCP client (box-attached servers, per-server tool toggles, custom instructions) | MCP client | **HAS** — per-server tool toggles/custom instructions to check |
| Hosted MCP OAuth callback | MCP OAuth | **PARTIAL** — verify callback flow + retry/resilience policy |
| Computer use (gated, sidecar-driven OS control) | Computer-use Chromium | **PARTIAL** — browser-only vs full-OS control; needs explicit user gate |
| Hosted browser with noVNC live view | Chromium in cloud | **PARTIAL** — live-view/watch feature unclear |
| Browser verification prompt (agent drives browser) | — | **MISSING** |
| WebAuthn proxy (passkeys from sandbox) | — | **MISSING** |
| Egress tunnel (network egress control for sandbox) | — | **MISSING** |
| Persistent sandbox partition ("forever box") | Sessions | **PARTIAL** |
| First-party send tools: email | Channels | **HAS** (email channel?) |
| First-party send tools: Slack send/schedule | Channels | **PARTIAL** (scheduled sends?) |
| First-party send tools: **phone calls**, **iMessage** | — | **MISSING** (differentiator) |
| Connectors marketplace (20+, role-seeded onboarding prompts) | Connectors/integrations | **PARTIAL** — count + marketplace UX + role-based starters |
| Enterprise connectors (Workday/QuickBooks/Zoho/SharePoint) | — | **MISSING** |
| Data sinks (export to Drive/OneDrive/Gmail) | — | **MISSING** |
| SCM/PR integration (GitHub/GitLab/BB, PR checks polling) | — | **MISSING** (if not code-focused) |
| Routines/automation (sand-automation model) | Routines | **HAS** |
| Proactive nudges (rate-limited, quiet periods) | Routines/proactive | **PARTIAL** — cooldown/quiet-period discipline |
| `/goal` condition loops (LLM-judged completion) | Routine stop conditions | **PARTIAL** |
| Skills system (/skills, /learn) | Skills | **HAS** |
| Auto-mined user memory (transcript → index.md, autonomy preference) | Memory | **PARTIAL** — check if cross-session user memory exists |
| Voice mode / TTS | — | **MISSING** |
| Plan mode / approval tiers / risk-based auto-approve | Approval model | **PARTIAL** — risk-tiered auto-approve unclear |
| Usage meters + plan upsells | Plans/billing | **PARTIAL** — usage-bar UX |
| Teams: seats, org enrollment, repo allowlists | Team features | **PARTIAL** |
| WorkOS AuthKit/Google/Apple SSO | better-auth | **HAS** (different provider, equivalent function) |
| Structured log spill w/ replay, dune heartbeat, Sentry profiling | Logging/telemetry | **PARTIAL** — desktop crash/heartbeat plumbing |
| Worktree-per-agent start (`-w`) + resume (`-r`) | Sessions | **PARTIAL** — worktree isolation for bots |
| Multimodal attachments incl. video | Attachments | **PARTIAL** |
| Onboarding: role-based starter prompts | Onboarding | **PARTIAL** |
| GA: tray/menubar agent surface with poll loop | Tray presence | **PARTIAL** |

---

## Redactions

Values withheld (structure only): `sand-secrets.json` (`version`, `cursor-machine-id`), Chromium `os_crypt.encrypted_key` in Local State, `installId`/machine-id UUIDs, Sentry trace ids. No credential material printed.

## Method notes / limits

- Statsig names are djb2-hashed; 3553 gate names unrecovered except 19 via dictionary attack (`client-invite_test_v3`, `grok-app_usage_window_server`, `client_ttsexperiment`, `enable_windows-runs`, `sand_firstpartysendtools-manager`, `composer_killuserextensionhost_check`, `todoskill`, `v3_spend`, `xai-configmodelid`, etc.). Gate-name inventory is therefore **incomplete**; conclusions lean on readable config values + logs + settings, which are high-fidelity.
- Web search unavailable during analysis (0 results on all queries); vendor attribution (xAI + Cursor engine) rests entirely on on-disk artifacts, which are unambiguous (`grok.com` gateway + literal "Cursor" strings).
- Leftover Cursor strings in shipped configs ("check the MCP status in Cursor Settings", "/skills to give Cursor specialized knowledge") indicate an incompletely-rebranded Cursor fork.
