# Owner slots — current status (S3-1)

Counted 2026-12-19 on HEAD `edb807b` (branch `wave-1-2`) by scanning every tracked
first-party file for owner-confirm and owner-comment markers (excluding
`node_modules/`, `_sources/`, `bun.lock`, `.git/`). No slot was filled in; this
file is a read-only status summary.

This supersedes the line numbers in `docs/planning/owner-inputs.md` where they
differ: `owner-inputs.md` was verified 2026-11-14 and its line references have
drifted as the docs were edited. The slot **set** and the owner decisions are
unchanged; the table below lists the current line of every marker.

## Totals

| File | owner-confirm marker | owner-comment marker | Notes |
|---|---|---|---|
| `docs/privacy.md` | 12 (+1 convention line 5) | 12 (+1 convention line 5) | lines 4–5 are the slot-convention example; the first real slot is line 11 |
| `docs/terms.md` | 10 (+1 convention line 5) | 10 (+1 convention line 5) | lines 4–5 are the slot-convention example; the first real slot is line 10 |
| `SECURITY.md` | 6 | 5 | line 55 comment is the bounty line, paired with marker |
| `docs/backup-restore.md` | 3 | 3 | |
| `docs/versioning.md` | 2 | 2 | |
| `CONTRIBUTING.md` | 2 | 1 | line 7 pairs one comment with the marker |
| `docs/mobile-release.md` | 9 | 0 | uses inline `[OWNER: …]` placeholders, not comments |
| `docs/desktop-updater.md` | 8 | 0 | uses inline `[OWNER: …]` placeholders, not comments |
| `mobile/eas.json` | 4 | 0 | submit-profile placeholders (`appleId`, `ascAppId`, `appleTeamId`, `serviceAccountKeyPath`) |
| **Total** | **56** | **33** | 52 of the 56 are the `owner-inputs.md` set (rows 1–52); the 4 `mobile/eas.json` slots were not listed there |

`docs/planning/owner-inputs.md` itself is the checklist and is not counted.

## Markers by file (current lines)

### `docs/privacy.md` — 12 slots

| Line | Slot |
|---|---|
| 11 | Counsel review before first customer deployment |
| 70 | Desktop telemetry opt-out vs opt-in; endpoint/processor named in the notice |
| 82 | Fixed retention period in days for hosted/customer deployments |
| 106 | Backup schedule and retention for hosted/customer deployments |
| 112 | Account-deletion timeline for hosted/customer deployments |
| 138 | Operator runbook and support contact for data-subject requests |
| 148 | Intelligence DPA/subprocessor terms for the managed default |
| 156 | Registered address |
| 158 | Privacy contact email |
| 160 | Support URL and data-request procedure |
| 162 | Governing law / jurisdiction |
| 164 | Effective date and change history |

### `docs/terms.md` — 10 slots

| Line | Slot |
|---|---|
| 10 | Counsel review before first customer deployment |
| 22 | Commercial license / subscription agreement name and how to request it |
| 67 | Age requirements, regional and use-case restrictions |
| 83 | Links to each provider's terms/DPA |
| 107 | Paid support/SLA — URL and response targets, or confirm none |
| 118 | How the terms may change and how users are notified |
| 124 | Suspension / termination policy |
| 126 | Governing law and dispute venue |
| 128 | Contact email for licensing and legal inquiries |
| 130 | Effective date and version history |

### `SECURITY.md` — 6 slots

| Line | Slot |
|---|---|
| 12 | Support window and backport policy (aligns `docs/versioning.md:73`) |
| 23 | Security mailbox email |
| 24 | Published `/.well-known/security.txt` URL |
| 33 | Acknowledgement, update, and coordinated-disclosure timelines |
| 53 | Scope confirmation, including any deployed demo/bounty-host infrastructure |
| 55 | Bounty-program line (delete only if a program launches) |

### `docs/backup-restore.md` — 3 slots

| Line | Slot |
|---|---|
| 49 | Off-site location, backup encryption, RPO, and RTO |
| 170 | Who may run a restore, and the expected recovery time |
| 180 | Whether agent workspaces are backed up in this deployment |

### `docs/versioning.md` — 2 slots

| Line | Slot |
|---|---|
| 27 | Bump guidance (major/minor/patch) |
| 73 | Support window, backport scope, who may cut a release |

### `CONTRIBUTING.md` — 2 slots

| Line | Slot |
|---|---|
| 7 | Contribution agreement / licensing contact for external contributors |
| 95 | Issue-filing location and where to ask questions before writing code |

### `docs/desktop-updater.md` — 8 slots (inline `[OWNER: …]`)

| Line | Slot |
|---|---|
| 9 | Release domain serving the app and update manifests |
| 11 | Where the minisign private key lives |
| 27 | `pubkey` — contents of `ORBO.key.pub` |
| 29 | `endpoints` URL built on the release domain |
| 67 | Private-key storage location (flow §2) |
| 78 | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` |
| 110 | Checklist gate: release domain chosen, HTTPS, DNS live |
| 112 | Checklist gate: private key and password in the vault path |

### `docs/mobile-release.md` — 9 slots (inline `[OWNER: …]`)

| Line | Slot |
|---|---|
| 19 | Expo account email + org name |
| 21 | Apple Developer team ID + Apple ID |
| 24 | Google Play service-account key file |
| 28 | Google Cloud project for FCM |
| 30 | Store listing copy + privacy-policy URL |
| 42 | `eas login` with the Expo account |
| 47 | `owner` org name in `app.config.ts` |
| 69 | iOS submit slots: `appleId` / `ascAppId` / `appleTeamId` |
| 76 | Keystore backup storage decision |

### `mobile/eas.json` — 4 slots (inline `[OWNER: …]`)

| Line | Slot |
|---|---|
| 29 | `appleId` — Apple ID email for App Store Connect |
| 30 | `ascAppId` — App Store Connect app ID (10-digit) |
| 31 | `appleTeamId` — Apple Developer team ID (10-character) |
| 34 | `serviceAccountKeyPath` — absolute path to the Google Play service-account JSON key |

## How to close a slot

Each doc slot is a pair: an owner comment saying what to fill in and a visible
owner-confirm or inline owner marker at the spot (the exact marker syntax is in
`docs/planning/owner-inputs.md`). Closing a slot means replacing the marked
text with the real answer and deleting the comment. Do not publish any of these
files as final while its marker remains.
