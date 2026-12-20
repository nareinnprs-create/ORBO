# iMessage / Messages surface (G36)

iMessage has no public server API. Apple's only supported sender is the **Messages app on a
signed-in Mac**, driven locally with AppleScript (`osascript`). ORBO therefore splits the surface
in two halves and guards both when the Mac half is absent.

## Server side

- `server/src/parity/imessage.ts` — `createIMessageRoutes` / `createIMessageStore`, mounted at
  `/api/imessage` by `server/src/app.ts` when a database is present:
  - `GET /api/imessage` → `{ available, platform, messages }` (the caller's recent history).
  - `POST /api/imessage/messages` `{ agentId, handle, text }` → sends through the desktop bridge
    when one is configured and the host is macOS; otherwise **503** with `available: false` and a
    sentence naming what is needed.
  - Handles are validated to a phone number or an email address; text is capped at 4000 chars.
- `server/src/sends/imessage.ts` — `createHostIMessageSender` posts `{ to, text }` to the desktop
  host bridge (`ORBO_DESKTOP_IMESSAGE_URL`, **loopback only**, bearer `ORBO_DESKTOP_HOST_TOKEN`).
  Without those two env values the bridge is absent and the tool/route is guarded.
- `imessage_messages` (`server/src/db/schema/parity.ts`) keeps the last messages and their
  outcome (`sent` / `failed` / `unavailable`).

## Desktop (macOS) hook

- `desktop/src-tauri/src/imessage.rs` — the Tauri command `imessage_send(handle, text)`:
  - On **macOS**: runs `osascript` with an escaped `tell application "Messages" … send …` script.
  - On **Windows/Linux**, or when `osascript` is not found: answers
    `{ available: false, sent: false, error }` without spawning anything.
  - The handle rule and AppleScript escaping mirror the server (`is_handle`, `applescript_escape`).
- `desktop/src-tauri/src/main.rs` registers the command in `tauri::generate_handler![…]`.
- **Host bridge** (`imessage::start`, macOS only): a loopback HTTP endpoint (`127.0.0.1:<ephemeral>/imessage`)
  serving the `ORBO_DESKTOP_IMESSAGE_URL` contract — `POST { to, text }` with
  `Authorization: Bearer <ORBO_DESKTOP_HOST_TOKEN>` answers `{ ok: true }` or `{ ok: false, error }`
  (401/404/405/400/503/502 on the failure shapes). The shell logs the URL at startup; point the
  server's `ORBO_DESKTOP_IMESSAGE_URL` at it with the same host token.
- **Inbound** (`imessage::poll_inbound`): reads `~/Library/Messages/chat.db` read-only (override:
  `ORBO_IMESSAGE_DB`) for new messages after a `ROWID` cursor, preferring the `text` column and
  falling back to the readable run in `attributedBody`. Without Full Disk Access the read is an
  empty list, never an error. Row parsing is pure and tested on every platform.

## Enabling it

1. Run the ORBO desktop app on a Mac with Messages signed in (iMessage enabled).
2. Point the server at the desktop bridge: `ORBO_DESKTOP_IMESSAGE_URL=http://127.0.0.1:<port>/imessage`
   and `ORBO_DESKTOP_HOST_TOKEN=<same token the host worker uses>`.
3. The server's `/api/imessage` then reports `available: true` on macOS; every other deployment
   reports `available: false` and refuses sends with 503.

## Tests

- `server/tests/parity-g30-g36.test.ts` — handle validation and the text cap.
- `desktop/src-tauri/src/imessage.rs` `#[cfg(test)]` — handle rule, AppleScript escaping, the
  guarded non-macOS answer.
