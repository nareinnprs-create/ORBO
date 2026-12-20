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
`agent-orbo-mastra`, `desktop`; `drizzle-kit migrate` against the `pgvector/pgvector:pg17` service
on `localhost:5432`; `python -m pip install` of the LangGraph AG-UI requirements (pinned
`actions/setup-python` 3.12); `bun run test:ci` (full suite, test/file floors, coverage tripwire);
and `bun scripts/eval/run.ts --fail-below 1`.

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
