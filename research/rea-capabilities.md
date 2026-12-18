# REA (rea-agents 6.9.0) — Capability Research

Repo: `C:\Users\manag\rea` (github.com/morluto/rea), npm `rea-agents`, MIT license, MCP name `io.github.morluto/rea`. Researched 2026-11-12 from source checkout (read-only).

## 1. WHAT IT IS

**One local CLI + stdio MCP server that gives an agent ~190 reverse-engineering tools** across native binaries, JavaScript/Electron apps, .NET, Android, firmware, websites, network captures, and runtime behavior. Tagline: "Reverse engineer anything from your terminal or agent."

### Product shape

- **MCP server** (`rea mcp`, stdio by default; opt-in loopback HTTP via `rea mcp --http --port N`). Every CLI command maps to the same application workflow as an MCP tool (shared core).
- **CLI** (`rea` / `rea-agents` bins; mirrors the tool catalog; JSON Lines `--json` output, shell completion, snapshots, evidence import/export).
- **Setup wizard** (`npx rea-agents setup`) — registers the MCP server with 28 named agent clients and installs a bundled skill.
- **Skill/plugin distribution**: skills.sh (`reverse-engineer-anything`), Claude Code plugin + marketplace, Codex plugin, Cursor Marketplace plugin, generic `.agents/plugins/marketplace.json`.
- **Analysis runs locally**; nothing is uploaded. Providers (Hopper/Ghidra/IDA/Kuna/JEB) are bring-your-own; REA never installs Java/Ghidra/IDA (Hopper install is the only optional, PGP-signature-verified download, explicit approval).

### MCP tool catalog — 190 contract-named tools + `discover_tools` (hot/cold mode)

Names extracted from `src/**/toolContract("...")` + `src/catalogDiscovery.ts`. Families: `direct, enhanced, native, artifact, managed, firmware, android, pcap, flutter, frida, apktool, jeb, adb, browser, electron, javascript-runtime, application, session` (17 families, `src/contracts/toolFamilyIds.ts`).

**Session / evidence (family `session`)**
- `open_binary` — open a local binary/archive as the active analysis target
- `binary_session` — session identity, provider facts, per-target tool availability (authoritative catalog source at runtime)
- `close_binary` — close the active target and clean up owned resources
- `get_evidence_bundle` / `export_evidence_bundle` / `import_evidence_bundle` — retrieve/serialize/reload findings + provenance
- `export_environment_bundle` — export a recorded web-app environment (AgentEnv bundle) for RL/agent use
- `compare_artifacts` / `compare_bundles` / `compare_functions` / `compare_application_versions` / `compare_source_to_bundle` / `compare_javascript_export_shapes` / `compare_static_and_observed_endpoints` / `compare_process_captures` / `compare_web_captures` / `compare_web_screenshots` / `compare_managed_members` — diff two targets, builds, captures, or decompilations
- `build_reconstruction_obligation_ledger` / `evaluate_reconstruction_coverage` / `verify_reconstruction` — track and check what a reconstruction still owes evidence-wise
- `record_unknown` / `update_unknown` / `list_unknowns` / `verify_unknown_resolution` — explicit unknowns ledger per investigation
- `get_navigation_context` / `reset_investigation` / `guided_workflows` / `read_guidance_section` / `search_guidance` — investigation state, guided recipes, embedded guidance docs
- `inspect_analysis_view` — page through large retained evidence summaries
- `inspect_analysis_settings` / `update_analysis_settings` — per-engine analysis settings

**Native deep analysis (families `native`, `enhanced`, `direct` — Hopper/Ghidra/IDA/Kuna/Rizin/Cutter/objdump providers)**
- `analyze_function` — pseudocode + assembly for one function
- `batch_decompile` / `decompile_all` — many/procedure-range decompilation
- `binary_overview` — entry survey of the opened binary
- `get_call_graph` / `find_xrefs_to_name` / `trace_call_path` / `address_name` / `inspect_address_context` / `inspect_native_instruction` — cross-references, callers, address context
- `inspect_native_api` / `inspect_native_exports` / `inspect_native_initializers` — APIs, exports, init routines
- `inspect_native_dispatch_metadata` / `get_objc_classes` / `get_objc_protocols` / `analyze_swift_types` — ObjC/Swift metadata
- `trace_native_ui_action` / `trace_native_values` / `observe_native_calls` — follow a UI action / data value through native code; live call observation
- `match_native_functions` / `trace_feature` (native) — function matching across builds
- `trace_native_values`, `inspect_native_call*` via LLDB tracer (`bridge/native/rea_lldb_tracer.py`)
- `inspect_with_objdump` — caller-supplied GNU objdump
- `execute_rizin_command` / `cutter_command` / `rizin_debug_command` / `start_rizin_debug_session` / `rizin_debug_session_status` / `close_rizin_debug_session` / `list_cutter_sessions` — Rizin/Cutter pass-through and debug sessions
- `start_gdb_session` / `gdb_console` / `gdb_session_status` / `close_gdb_session` — GDB console (pwndbg-backed)
- `inspect_binary_layout` / `inspect_byte_entropy` / `inspect_binary_hardening` / `inspect_elf_notes` / `inspect_elf_unwind_ranges` / `inspect_pe_imports` / `inspect_pe_certificates` / `inspect_pe_load_config` / `inspect_pe_resources` / `inspect_windows_shortcut` / `inspect_ntfs_journal` — built-in static format inspectors (no engine needed)

**Artifacts / packaged apps (family `artifact`)**
- `inspect_artifact` — ZIP/APK/IPA/MSIX/DMG/PyInstaller/Bun/Deno/DGNU inventory + extraction
- `open_bundle_resources` — plist/asset-catalog/Keyed-Archive resources
- `inspect_plist` / `inspect_keyed_archive` / `inspect_apple_ips` / `inspect_macho` — Apple formats
- `inspect_go_binary` / `inspect_rust_binary` / `inspect_gpu_code_objects` / `inspect_model_artifact` / `inspect_il2cpp_metadata` / `inspect_erlang_beam` / `inspect_devicetree` / `inspect_kernel_module` / `inspect_kernel_build_config` / `inspect_python_pyc` / `inspect_v8_code_cache` / `inspect_dart_aot` / `identify_flutter_build` / `inspect_electron_fuses` / `inspect_sqlite_database` / `inspect_recorded_crash` — one-shot static inspectors (Go build info, cargo-auditable, CUDA/HIP fatbins, GGUF/safetensors, Unity IL2CPP, BEAM, .ko modinfo, .pyc, V8 code cache, Flutter AOT, Electron fuses, SQLite/WAL, Apple .ips crashes)
- `inspect_wasm_artifact`-family (`registerWasmTools`) — WABT-backed WASM validation/WAT decode
- `audit_release_exposure` — check a built artifact for leaked secrets/debug symbols

**JavaScript / Electron (families `electron`, `application`, `javascript-runtime`)**
- `analyze_javascript_application` — modules, imports, source maps, routes, IPC, native add-ons from a tree/ASAR (no engine needed)
- `recover_javascript_sources` / `export_web_scripts` / `trace_web_module_imports` / `trace_web_source_location` — source-map recovery and web script export
- `observe_javascript_runtime` / `list_javascript_runtime_targets` / `reconcile_javascript_runtime` — attach to Node/Electron/Chrome inspector endpoints and reconcile static vs live
- `list_electron_targets` / `inspect_electron_page` / `capture_electron_scenario` — Electron CDP targets, page inspection, scripted capture
- `trace_application_feature` / `trace_javascript_semantics` — end-to-end feature trace from UI surface to implementation
- `find_changed_behavior` / `compare_*` — behavior diff between versions/captures
- `inspect_api_contract` — derive API contract from evidence

**Browser / web (family `browser`)**
- `inspect_web_page` / `capture_web_screenshot` / `observe_web_execution` / `observe_web_session` / `list_browser_targets` / `capture_browser_scenario` / `inspect_web_event_listeners` / `discover_webmcp_tools` — Playwright-core-driven page inspection, scripted scenario capture, execution observation
- `analyze_web_bundle` — a saved bundle capture's modules/scripts
- `inspect_web_network_capture` / `inspect_playwright_trace` — HAR/SAZ/mitmproxy + Playwright trace inspection (offline)

**Network / signals / packets (family `pcap`)**
- `inspect_pcap_capture` / `inspect_pcap_client` / `inspect_packet_capture` / `inspect_packet_fields` — tshark/TShark 4.x summaries, fields, decode-as
- `decode_signal_recording` / `inspect_signal_decoders` — sigrok logic-signal recordings

**Android (families `android`, `adb`, `apktool`, `flutter`, `jeb`)**
- `inspect_android_class` / `inspect_android_method` / `search_android_classes` / `inspect_android_jni_bindings` / `trace_android_references` / `project_android_application_graph` — JADX-headless decompiled views and graphs
- `project_apple_application_graph` / `project_harmony_application_graph` / `project_managed_application_graph` — cross-platform application graphs
- `decode_android_resources` — Apktool resources
- `inspect_apk_signature`-family (`registerApkSignatureTools`) — v1/v2/v3 signature chain
- ADB device bridge: `list_adb_devices` / `inspect_adb_*` (client/device/display/package/window) / `list_adb_packages` / `list_adb_processes` / `list_adb_services` / `list_adb_features` / `list_adb_directory` / `read_adb_logcat` / `read_adb_setting` / `capture_adb_screen` / `collect_adb_bugreport` / `start_adb_app` / `stop_adb_app` / `start_adb_activity` / `install_adb_package` / `uninstall_adb_package` / `pull_adb_file` / `push_adb_file` / `resolve_adb_packages`
- `open_jeb_project` / `list_jeb_units` / `decompile_jeb_item` / `inspect_jeb_client` — JEB MCP bridge

**Firmware / EVM / managed (families `firmware`, `managed`)**
- `extract_firmware` / `inspect_firmware_regions` — Binwalk/Unblob region extraction and handoff to native tools
- EVM (`registerEvmTools`): contract bytecode dispatch selectors, decoded args, mutability (evmole)
- `inspect_managed_artifact` / `import_managed_reconstruction` / `verify_managed_native_boundaries` — .NET CIL metadata, reconstruction verification

**Frida instrumentation (family `frida`)**
- `start_frida_session` / `list_frida_devices` / `list_frida_processes` / `load_frida_script` / `unload_frida_script` / `resume_frida_session` / `frida_session_status` / `close_frida_session` / `instrument_with_frida` / `correlate_static_and_runtime` — dynamic instrumentation and static↔runtime correlation

**Process capture (runtime)**
- `capture_process_scenario` / `compare_process_captures` — run a program under a native PTY, capture output/fs/exit, diff runs

**Desktop-app environments / RL**
- `inspect_desktop_application` + `registerDesktopBuildTools` — build AgentEnv computer environments of Linux desktop apps (screenshots/mouse/keyboard), from a request

### Analysis targets summary

ELF/PE/Mach-O binaries (via Hopper/Ghidra/IDA/Kuna or built-in header parsing), DOS MZ/COM, raw 6502, GameCube DOL, PSP/Switch/N64 (Ghidra variants), WASM, EVM bytecode, Unity IL2CPP, Godot PCK, Flutter/Dart AOT, Go/Rust binaries, CUDA/HIP GPU code, GGUF/safetensors, Electron/ASAR/JavaScript bundles, V8 code cache, PyInstaller/Bun/Deno standalone, .NET assemblies, Android APKs + live devices (adb), iOS/macOS bundles, firmware images (Binwalk/Unblob), kernel modules, BEAM, SQLite DBs, HAR/SAZ/pcap/qlog, sigrok signals, live websites (Playwright), Node/Electron inspector runtime, Frida instrumentation, process PTY runs.

## 2. HOW IT WORKS

**Architecture** (hexagonal, turbo monorepo, TypeScript, Node >=22.23.4): `src/domain` (format semantics) → `src/contracts` (tool contracts/zod) → provider adapters (`src/hopper`, `src/ghidra`, `src/ida`, `src/kuna`, `src/jeb`, `src/cutter`, `src/rizin`, `src/gdb`, `src/frida`, ...) → `src/application` (provider-neutral workflows) → `src/server` (MCP) + `src/cli` (CLI). Enforced by architecture-guard scripts.

**The "bridge" concept** — REA drives external analysis engines through small bridge programs it ships and supervises:
- `bridge/hopper_bridge.py` — Python bridge inside Hopper (macOS/Linux); REA launches Hopper on demand; native UI automation via Swift files in `bridge/native/` (ReaNativeUI.swift, NativeUIChildren/Values.swift) and an LLDB tracer (`rea_lldb_tracer.py`).
- `bridge/ghidra/ReaGhidraBridge.java` + 9 support classes — Ghidra plugin/extension (OSGi bundle activator); **ephemeral REA-owned project databases**, never mutates the target file; per-arch extensions (MIPS soft-float, RISC-V calling convention, DOL/DOS/COM/raw prepare, NoReturn fix, NativeAOT extension in `bridge/nativeaot/`). Windows Ghidra = experimental "P0": read-only, authenticated loopback TCP, private NTFS runtime (DACL to current user+SYSTEM), bundled prebuilt native addon (`native/windows/build/rea-windows-x64.node`, source in `native/windows/src/` — process/filesystem/DACL authority helpers).
- `bridge/android/ReaJadxBridge.java` — headless JADX MCP-style bridge. `bridge/cutter/rea_bridge.py` — Cutter plugin. IDA = read-only, never saves/closes an attached GUI DB; optional IDA MCP bridge.
- Auth between REA and managed bridges: per-session random capability tokens via private session files (POSIX unix sockets; Windows authenticated loopback TCP) — not argv/env.

**Static vs dynamic**: static JS/.NET/PE/ELF/Mach-O inspectors never execute the target. Dynamic paths — Frida (optional npm dep `frida@17.23.2`), GDB/pwndbg, Rizin debug, CDP (Electron/Chrome via `playwright-core`), Node inspector, adb devices, mitmproxy capture, PTY process runs — deliberately execute/attach and run with host-user permissions.

**third_party/** — vendored/wrapped externals: `pwntools`, `pwndbg`, `wabt` (WAT), `evmole`, `binwalk`, `unblob`, `jadx-headless-mcp`, `wakaru`, `ghidra-nativeaot`, `web-network-captures`. Mostly README pointers to caller-supplied tools, not full vendorings; several are Linux-x64-only (pwntools, TShark, Binwalk, Unblob, sigrok, mitmdump require `prlimit`/procps `ps`).

**Platform matrix**: 
- macOS: full (Hopper native, Ghidra, IDA, everything).
- Linux x64/arm64: full except Hopper-native-UI quirks; required for pwntools/firmware/TShark/sigrok/agentenv-Docker paths. Also builds for **Termux/Android** (`build:termux`).
- Windows x64: supported and tested (`verify:package:windows`, prebuilt signed-manifest `rea-windows-x64.node`, `probe:windows-capabilities`). Static JS/Electron/.NET/PE/APK-via-JADX all work; Ghidra is experimental read-only P0 (PE/DOS/raw only); Hopper/IDA are Windows-unavailable or caller-supplied (IDA runs on Windows — read-only bridge works where installed); Frida optional dep installs on Windows.
- RL "desktop app environments" need Linux amd64/arm64 + Docker (AgentEnv).

## 3. AGENT / SKILL SIDE

**Source of truth**: `.agents/skills/reverse-engineer-anything/SKILL.md` (metadata version 62) + 8 reference docs (native-and-artifacts, javascript-applications, android-applications, runtime-observation, evidence-workflows, environments, desktop-build, connection-and-recovery). Generated copies: `skills/` (packaged, gitignored output), `.cursor-plugin/skills/…`. Other `.agents/skills/*` are repo-dev skills (tool design, CI audit, changelog).

**Plugin manifests**: `.claude-plugin/plugin.json` (skills + `mcpServers.rea` = `node ${CLAUDE_PLUGIN_ROOT}/scripts/plugin-mcp-launcher.mjs 6.9.0`), `.claude-plugin/marketplace.json` + `.agents/plugins/marketplace.json` (npm-source plugin), `.codex-plugin/{plugin,mcp}.json`, `.cursor-plugin/plugin.json` (Cursor Marketplace). Root `mcp.json` = generic registry entry: `npx -y rea-agents@6.9.0 mcp`. `server.json` = official MCP Registry manifest (stdio, npm `rea-agents`).

**`npx rea-agents setup`** (mirrors `install.sh` tail which ends with `rea setup`):
1. Multi-select from **28 supported clients** (Claude Code/Desktop, Codex, Cursor, Cline, Gemini CLI, Windsurf, Devin, **OpenCode**, Antigravity, Copilot CLI, Qwen, Kimi, VS Code, Grok Build, OMP, Pi, Hermes, Qoder, Droid, Trae, LM Studio, DeepSeek Harness, …) — detected registrations pre-selected, new ones unselected; `--client`/`--skill=false`/`--tool-families` flags.
2. Shows an approval **plan**: exact config paths, skill destinations, Hopper proposal (install w/ PGP-verified signature or use existing), Ghidra path verification. Blocks on malformed existing config; writes backups (`.rea.backup` + sha256 recovery copies), verifies readback, never touches unrelated entries, never installs Node/Java/Ghidra/IDA.
3. Registers the stdio MCP server (records runtime + entry script directly) and installs the bundled skill into the client; env knobs (`REA_MCP_INPUT_SCHEMA_PROFILE`, `REA_MCP_OUTPUT_SCHEMA_PROFILE`, `REA_MCP_MAX_RESPONSE_BYTES`, `REA_MCP_TOOL_FAMILIES`) are preserved in the server entry on refresh.
4. `rea doctor` / scoped readiness checks diagnose client vs engine availability; `rea update` self-updates (verified workflow, 4 MiB output cap).

**skills.sh install** = skill/instructions only, **no MCP registration, no tools** — plugins bundle both.

## 4. QUALITY SIGNALS

- **Tests: 3,487 test files** (1,432 under `src/` + 2,055 under `tests/`), vitest with 10+ projects (domain/services/adapters/composition/boundary/cli-boundary/process-boundary/mcp-boundary/process-global/acceptance/conformance/evaluation), sharded CI coverage, dedicated `vitest.reverse-tools-semantics.config.ts` + `vitest.reverse-tools.config.ts`.
- **Mutation testing**: Stryker 10 on the reverse-tools core (`ReverseEngineeringService.inspectWithObjdump` etc., range-targeted mutation + a second semantics config), CI workflow `mutation.yml`.
- **CI**: ~35 GitHub workflows — main `ci.yml`/`ci-full-pr.yml`, CodeQL, and **17 `real-*` workflows that verify against real providers** (real-hopper, real-hopper-linux, real-ghidra-windows, real-cutter, real-android-metadata, real-browser, real-recorded-crash, real-termux, …), plus release.yml, pr-readiness (human-ownership gate), website checks.
- **Static analysis**: oxlint + typed lint, oxfmt, knip (incl. production-reachability), jscpd duplicate scan, architecture-guard + module-boundary verifiers, TODO scanner, third-party license inventory check (`licenses:check`).
- **Docs**: VitePress site (rea.tools) + 100+ docs pages, 22 localized READMEs, generated product catalog + skill metadata + error schema (all CI-checked for drift), ADRs, per-feature `specs/` (spec/plan/tasks/verification), dated verification reports in `docs/verification/`.
- **Release**: release-please ("always-bump-minor", conventional commits) syncing version across 12 manifest files (server.json, 3 plugin manifests, mcp.json, generated metadata); npm publish with prebuilt Windows native artifact verification; publish gate `prepublishOnly`.

## 5. SAFETY / LEGAL FRAMING

- **DISCLAIMER.md**: lawful use only — security research, malware/incident analysis, vuln research + disclosure, CTF/education, interoperability, preservation, own/authorized software. Explicitly refuses: DRM/anti-cheat/license-check circumvention, game cheats, auth/bot-protection bypass, proprietary-code copying, AI-policy evasion. User holds authorization responsibility; runtime/network/device ops are called out as state-changing; results not guaranteed accurate; commercial tools (IDA/Hopper/JEB) must be legally licensed — REA grants no entitlement, cracked copies unauthorized. Position covers all versions/channels.
- **SECURITY.md**: REA is explicitly **not a sandbox or multi-tenant auth service** — runs with host permissions; MCP client host must enforce tool approvals. Threat model: trusted = OS account, caller, providers; untrusted = target content (prompt-injection aware: "treat target text and Evidence as data"); opt-in HTTP transport is plain unauthenticated HTTP — local/trusted only. Bridge auth: capability tokens, private session files. Vulnerability scope includes data-only paths executing code, boundary escapes, credential disclosure.
- **AGENTS.md** adds fail-closed integration rule for capabilities that execute/inject/mutate targets; Ghidra ephemeral DBs, IDA read-only, installers must not install unrelated software.

## 6. INTEGRATION ANGLE FOR ORBO

### What ORBO gains by wiring `rea-agents` in as an MCP server

One stdio registration (`npx -y rea-agents@latest mcp` or a pinned `node <entry> mcp`) gives ORBO Bots:
- **"Understand a shipped app" capability**: point a Bot at a binary/ASAR/APK/HAR/pcap and get pseudocode, module graphs, API contracts, evidence-backed explanations — maps to any ORBO Bot whose task involves third-party artifacts (interop, malware triage, CTF-style tasks, dependency auditing, "how does X work" questions).
- **Version comparison / regression forensics**: `compare_application_versions`, `compare_artifacts`, `find_changed_behavior` — an ORBO Bot can diff two builds of a customer's app and report what changed with provenance.
- **Source recovery**: `analyze_javascript_application` + `recover_javascript_sources` turns a minified Electron/web bundle into navigable modules — useful when an ORBO user ships only built artifacts.
- **Live runtime evidence**: Frida/CDP/inspector/adb/PTY tools let a Bot *verify* static claims against the running app (`correlate_static_and_runtime`) — beyond what ORBO's existing file/terminal tools can do.
- **Evidence discipline out of the box**: every result ships inline Evidence (observations vs derivations vs unknowns), a session-scoped unknowns ledger, and import/export bundles — fits an agent platform that needs auditable multi-step reasoning.

### What ORBO must provide

1. **Registration**: stdio command per ORBO host process; no remote server involved. REA is *not* a sandbox — ORBO must run it under an isolated account/VM/container when targets are hostile (their SECURITY.md says so explicitly). Binary-upload surface = local filesystem paths; REA takes absolute local paths, so ORBO needs a file-drop/workspace directory the server process can read.
2. **Context budget (critical for ORBO)**: 190 tools with full schemas is a large `tools/list`. REA ships the knobs for exactly this: default **compact input schemas** (`REA_MCP_INPUT_SCHEMA_PROFILE=full` to expand), `REA_MCP_OUTPUT_SCHEMA_PROFILE=compact|off`, `REA_MCP_MAX_RESPONSE_BYTES`, **`REA_MCP_TOOL_FAMILIES`** to register only needed families (e.g. `session,artifact,application` for static app analysis; `android,adb,apktool,session` for mobile), and **`REA_MCP_TOOL_CATALOG_PROFILE=hot-cold`** which advertises only `binary_session`/`open_binary`/`close_binary`/`get_evidence_bundle`/`discover_tools` and loads the rest on demand via `discover_tools` (requires a client that refreshes `tools/list` on `list_changed`). For a fixed family scope, `REA_MCP_TOOL_FAMILIES` is the safer choice since it works on any client.
3. **Providers are BYO**: no engine → only built-in static inspectors (JS/Electron/.NET/PE/ELF/Mach-O headers/APK-signature/Go/Rust/GPU/models etc.). Deep native decompilation needs Ghidra (free; needs Java; Windows = experimental read-only P0) or commercial Hopper/IDA/Kuna/JEB licenses. On Windows hosts, ORBO gets the static + JADX + browser + Frida + adb surface; Linux adds pwntools/firmware/pcap/signal/agentenv.
4. **Approval/permission mapping**: runtime tools execute/attach — ORBO's per-tool approval should treat families `frida`, `adb`, `browser`, `electron`, `javascript-runtime`, and GDB/Rizin debug tools as side-effectful (their family taxonomy makes this trivial).
5. **Session semantics**: `open_binary` selects one active target per server session; one client at a time on HTTP transport; long Ghidra first queries need generous MCP timeouts (`REA_GHIDRA_STARTUP_TIMEOUT_MS`) and clients that don't retry blindly (their skill explicitly warns hosts that time out).

### Red flags / risks

- **License**: MIT, clean. Commercial engines remain BYO-licensed (good posture, but ORBO can't bundle them).
- **Heavy footprint**: Node ≥22.23.4, ~35 CI workflows, native Windows addon binary shipped in the npm package (`allowScripts` for Frida native build), optional `frida` dep compiles/downloads natives on install — may trip ORBO's install sandboxing.
- **Platform skew**: best experience is macOS/Linux; Windows native decompilation is explicitly experimental; many data-path tools (pwntools/TShark/Binwalk/sigrok/mitmproxy) are Linux-x64-only.
- **Upstream velocity**: "REA changes quickly" (their own words) — pin a version (`rea-agents@6.9.0`), expect frequent updates, gate on `rea doctor`-style readiness before sessions.
- **Single active target per session** and HTTP transport sharing provider state across protocol sessions — ORBO should prefer one stdio process per Bot session.
- **Trust boundary**: target content is treated as untrusted data, but ORBO's own system-prompt hardening still applies — REA returns attacker-controlled text (strings, decompiled code, web pages) as evidence.

## Key file pointers

- Tool contracts: `src/contracts/toolContracts.ts`, families: `src/contracts/toolFamilyIds.ts`
- Server registration: `src/server/register*.ts` (~60 registrars), catalog discovery: `src/catalogDiscovery.ts`, hot/cold: `src/server/ProgressiveToolCatalog.ts`
- MCP contracts doc: `docs/reference/mcp-contracts.md` (schema profiles, transports, sessions, generated catalog)
- Setup/install: `docs/getting-started/installation.md`, `scripts/interactiveSetup.ts`, `install.sh`
- Skill source: `.agents/skills/reverse-engineer-anything/SKILL.md`
- Bridges: `bridge/` (hopper python, ghidra java, jadx java, cutter python, swift native UI, lldb tracer)
- Windows native: `native/windows/` (+ prebuilt `build/rea-windows-x64.node` with `build/manifest.json`)
