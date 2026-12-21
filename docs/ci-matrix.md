# CI platform matrix

ORBO ships as a desktop app on Linux, Windows, Intel Macs and Apple silicon Macs. The full
test suite runs on all four in `.github/workflows/ci.yml` (`test` job), and the desktop shell is
built natively on all four in `.github/workflows/desktop.yml` (`app` job).

## `ci.yml` — `test` job

| matrix entry | runner label | architecture | what runs |
| --- | --- | --- | --- |
| `linux-x64` | `ubuntu-latest` | x86_64 | full suite; the **required** leg on every PR |
| `windows-x64` | `windows-latest` | x86_64 | full suite |
| `macos-x64` | `macos-13` | x86_64 (Intel) | full suite |
| `macos-arm64` | `macos-latest` | arm64 (Apple silicon) | full suite |

Each leg runs the same steps: install root + `agent-orbo-bot`, `agent-orbo-langgraph`,
`agent-orbo-mastra`, `desktop`, `agent-orbo-computer`; install Playwright's Chromium in
`agent-orbo-computer` (`bunx playwright install --with-deps chromium` on Linux,
`bunx playwright install chromium` on macOS/Windows); `drizzle-kit migrate` against the
`pgvector/pgvector:pg17` service on `localhost:5432`; `python -m pip install` of the LangGraph AG-UI
requirements (pinned `actions/setup-python` 3.12); `bun run test:ci` (full suite, test/file floors,
coverage tripwire); and `bun scripts/eval/run.ts --fail-below 1`.

### Computer browser suites

`agent-orbo-computer/tests/*.test.ts` is discovered by the root `bun test` and its 12 real-browser
suites (`live-screen`, `reset-run`, `browser-close-announcement`, `sign-in`, `session-cookies`,
`follows-popup`, `webrtc-proxy`, `control-http`, `file-download-http`, `demonstration-live`,
`headed-browser`, `profile-launch-options`) **run by default with no env flags**. They need
`agent-orbo-computer/node_modules/playwright` and its Chromium; a machine without them fails loudly
with the install command (`cd agent-orbo-computer && bun install && bunx playwright install chromium`)
instead of skipping. On Linux the `test` job runs `bun run test:ci` under `xvfb-run -a`, and the
Chromium `--with-deps` install pulls in Xvfb and the system libraries: `headed-browser.test.ts`
starts a headed Chromium, and the Ubuntu runner has no display of its own. macOS and Windows have a
desktop session, so their legs run `bun run test:ci` directly.

The separate `computer-browser` job runs the same 12 browser suites on `ubuntu-latest` (under
`xvfb-run -a`). It duplicates the `test` matrix but keeps the browser suites visible as their own
check; its `ORBO_COMPUTER_BROWSER` / `ORBO_DEMONSTRATION_LIVE` env vars are harmless leftovers.

`fail-fast: false`, so one red platform does not hide another. `verify` lists `test` once and
treats the whole matrix as one check; a skipped leg counts as passing.

### Cost gating

| trigger | `linux-x64` | `windows-x64` / `macos-x64` / `macos-arm64` |
| --- | --- | --- |
| `pull_request` without `full-ci` label | runs | skipped |
| `pull_request` with `full-ci` label | runs | runs |
| push to `main` | runs | runs |
| `workflow_call` (release) | runs | runs |
| `workflow_dispatch` | runs | runs |

The same `full-ci` gate applies to the `image`, `component-dockerfiles` and `deployment-installs`
jobs in `ci.yml`.

### Triggering full CI

- **On a PR:** add the `full-ci` label (or remove and re-add it to re-run).
- **On main:** every push runs the full matrix.
- **Manually:** Actions → CI → Run workflow (`workflow_dispatch`).
- **From a release:** `workflow_call` from `release.yml` / `publish-release.yml`.

## `desktop.yml` — `app` job

| matrix entry | runner label | architecture | bundles |
| --- | --- | --- | --- |
| `macos-arm64` | `macos-latest` | arm64 | `dmg` |
| `macos-x64` | `macos-13` | x86_64 | `dmg` |
| `windows` | `windows-latest` | x86_64 | `msi` |
| `linux` | `ubuntu-latest` | x86_64 | `appimage`, `deb` |

Each macOS leg builds its own architecture natively (`tauri build`, no cross-compile), verifies
the dmg's version fields, ad-hoc signature and `lipo -archs` (arm64 on `macos-latest`, x86_64 on
`macos-13`), runs `cargo test --locked --lib --bins` on that architecture, and uploads
`orbo-desktop-<name>`. `fail-fast: false`.

## Runner availability

`macos-13` is GitHub's last Intel (x86_64) hosted runner. GitHub has announced its retirement;
when it goes, the `macos-x64` legs fail to schedule. Options then: keep building Intel with
`--target x86_64-apple-darwin` from `macos-latest` (as the desktop job did before) or move to a
larger x64 runner. `macos-latest` is arm64.

## Browser suites on runners (risk notes)

- **Xvfb availability:** `bunx playwright install --with-deps chromium` installs Xvfb on Linux
  (`xvfb-run` is then on PATH). If Playwright's dependency list ever drops it, the Linux `test`
  and `computer-browser` legs fail at `xvfb-run`; add `sudo apt-get install -y xvfb` before the run.
- **Headed Chromium on runners:** the Linux legs rely on `xvfb-run`; macOS and Windows runners have
  a desktop session, which is what the headed test uses there.
- **WebRTC suite:** `webrtc-proxy.test.ts` needs a non-loopback IPv4 interface. Hosted runners have
  one; a machine without a network fails that test with a message rather than skipping.
