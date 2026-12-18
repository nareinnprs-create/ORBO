# Desktop updater — pipeline state (UNTRACKED, never commit)

Written 2026-11-14 by the wave-1-2 updater subagent. This file stays untracked like
`deploy/cloudflare-infra.md`. Private-key material never goes in the repo.

## 1. Minisign keypair (Tauri updater signing)

| Item | Value |
|---|---|
| Key ID | `4A38783C36225F2E` |
| Private key | `C:\Users\manag\.orbo-updater\ORBO.key` (348 B, ACL restricted to this user; NOT in repo) |
| Public key | `C:\Users\manag\.orbo-updater\ORBO.key.pub` (also committed in docs/desktop-updater.md) |
| Key password | `<stored in .secrets/desktop-updater-password.txt>` |
| Generated | 2026-11-14 via `bunx tauri signer generate` |

OWNER ACTION: move `ORBO.key` + the password into the owner secret store now; the key exists
only on this machine. Losing it means re-keying (new pubkey in a signed release).

## 2. Public key (paste verbatim into tauri.conf.json)

```
dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDRBMzg3ODNDMzYyMjVGMkUKUldRdVh5STJQSGc0U3FvS2xGWWtpMWhlWkVjUW9JMmZGYmNLa2cwU3FjUE5Vem5lSHV1QXRhY2cK
```

## 3. Exact `tauri.conf.json` snippet for the owner

Inside `"plugins": {}` (replace the empty object), and add the bundle key:

```json
"plugins": {
  "updater": {
    "active": true,
    "dialog": true,
    "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDRBMzg3ODNDMzYyMjVGMkUKUldRdVh5STJQSGc0U3FvS2xGWWtpMWhlWkVjUW9JMmZGYmNLa2cwU3FjUE5Vem5lSHV1QXRhY2cK",
    "endpoints": [
      "https://dl.orbo.opraiz.com/latest.json"
    ],
    "windows": {
      "installMode": "passive"
    }
  }
},
"bundle": {
  "...": "existing bundle keys stay",
  "createUpdaterArtifacts": true
}
```

Endpoint rationale: R2 is static, so we use ONE static `latest.json` with a `platforms` map
(keyed `windows-x86_64`, etc.). The plugin does client-side semver compare against
`version`; no `{{current_version}}` placeholder needed (that pattern is for dynamic 204
servers).

Config alone is inert in Tauri v2 — the re-add must land together with the crates + init +
capabilities per `docs/desktop-updater.md` §4 (`tauri-plugin-updater`, plugin Builder init,
`updater:default` capability).

## 4. Artifacts published to R2 (`orbo-artifacts`, dl.orbo.opraiz.com)

| Object | Size | Origin |
|---|---|---|
| `ORBO_0.1.0_x64_en-US.msi` | 6,742,016 B | pre-existing local build (2026-10-18), signed manually |
| `ORBO_0.1.0_x64_en-US.msi.sig` | 412 B | `tauri signer sign` over the MSI |
| `latest.json` | 719 B | manifest below |

```json
{
  "version": "0.1.0",
  "notes": "ORBO Desktop 0.1.0 - first updater-pipeline release (signed MSI, Windows x64).",
  "pub_date": "2026-11-14T01:44:35Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<contents of ORBO_0.1.0_x64_en-US.msi.sig, verbatim>",
      "url": "https://dl.orbo.opraiz.com/ORBO_0.1.0_x64_en-US.msi"
    }
  }
}
```

Version is `0.1.0` because that is the artifact's real version (repo is at 0.1.6 — see build
blocker below). Manifest version always matches the published artifact.

## 5. Why no fresh 0.1.6 build

One build attempt made (`bunx tauri build --config <override>` with
`createUpdaterArtifacts:true`, msi target; tauri.conf.json NOT touched). Failed in
**owner-WIP** `desktop/src-tauri/src/windows.rs` — pre-existing compile errors, not caused by
this task:

- `windows.rs:254:31`, `286:26`, `291:27` — `character literal may only contain one codepoint`
  (`split_once([':', '<fullwidth colon>'])` — the fullwidth `：` got mojibake'd to a broken
  char; owner should use `"\u{FF1A}"` or a `&str`).

Fix belongs to the owner's WIP. Next build will emit `.sig` files automatically if env
`TAURI_SIGNING_PRIVATE_KEY_PATH=C:\Users\manag\.orbo-updater\ORBO.key` +
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD=<password>` is set and
`createUpdaterArtifacts:true` is in effect.

## 6. Verification results (2026-11-14)

- `https://dl.orbo.opraiz.com/latest.json` → HTTP 200, `application/json`, parses, body =
  manifest above; edge revalidated and now serves the new body (`cf-cache-status: HIT`).
- `https://dl.orbo.opraiz.com/ORBO_0.1.0_x64_en-US.msi` → HTTP 200, `Content-Length: 6742016`
  (matches local file).
- Cache purge for `latest.json` verified working:
  `POST /zones/{zone}/purge_cache {"files":["https://dl.orbo.opraiz.com/latest.json"]}`
  → `success: true`. Use this after every future `latest.json` overwrite.
- Upload method (recorded, reused from cloudflare-infra.md):
  `PUT /accounts/4e15812ef9050c3973a906ff4dbc386a/r2/buckets/orbo-artifacts/objects/{key}`
  with `Authorization: Bearer <token>`, `Content-Type: application/json|octet-stream`,
  `--data-binary @file`.

## 7. Owner actions remaining

1. Move `C:\Users\manag\.orbo-updater\ORBO.key` + the key password (section 1) to the owner
   secret store; restrict access. Key ID `4A38783C36225F2E`.
2. Fix `windows.rs` fullwidth-colon compile errors, then rebuild 0.1.6 with signing env +
   `createUpdaterArtifacts:true`, re-upload + new `latest.json` entry (purge cache).
3. Paste the section-3 snippet into `tauri.conf.json` together with the crates/capabilities
   per `docs/desktop-updater.md` §4 (config alone is inert).
4. Rotate the Cloudflare API token (was passed through chat/session logs).
5. End-to-end updater test once the crate is wired (docs/desktop-updater.md §5 checklist).
