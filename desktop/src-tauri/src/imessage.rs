//! G36 - the macOS Messages hook.
//!
//! iMessage has no server API; the only supported sender on a Mac is the Messages app driven by
//! AppleScript. This module is the desktop half of the contract in `docs/imessage-surface.md`
//! (and `server/src/sends/imessage.ts`): one Tauri command, `imessage_send`, that asks
//! `osascript` to send a message and answers `{ available, sent, error }`.
//!
//! GUARDED WHEN UNAVAILABLE. Present only on macOS (`#[cfg(target_os = "macos")]`) and only when
//! `osascript` can be found. On Windows and Linux the command still exists — the server can call
//! it without a cfg mismatch — but it answers `available: false` and `sent: false` without
//! spawning anything. On macOS without `osascript`, or without Messages signed in, the same
//! guarded answer is returned; a refusal from AppleScript is reported as `sent: false` with a
//! fixed sentence (never the raw stderr, which can carry contact names).
//!
//! The AppleScript is built with the handle and text escaped for a double-quoted AppleScript
//! string (`\` and `"`), and the handle is validated first to a phone number or an email, the
//! same rule the server applies (`isIMessageHandle`), so nothing but a safe literal reaches the
//! script.
//!
//! THE HOST BRIDGE. `server/src/sends/imessage.ts` posts `{ to, text }` with
//! `Authorization: Bearer <ORBO_DESKTOP_HOST_TOKEN>` to `ORBO_DESKTOP_IMESSAGE_URL` (a loopback
//! URL) and expects `{ ok: true, id? }` or `{ ok: false, error }`. `serve` below is that HTTP
//! endpoint: it checks the loopback bind and bearer token, calls `send`, and answers in the
//! contract's shape. `start` binds 127.0.0.1 on an ephemeral port and returns the URL for the
//! server's environment. The bridge only answers on macOS; elsewhere `send` is the guarded
//! unavailable answer.
//!
//! INBOUND. `poll_inbound` reads new messages from the Messages SQLite database (`chat.db`) on
//! macOS. The database is opened read-only and is optional: without Full Disk Access the read
//! fails and the caller gets an empty list rather than an error. The row parsing is pure and
//! tested on every platform.

use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use std::process::Command;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(target_os = "macos")]
use std::sync::Arc;

/// What the command answers. `available` false means "this machine cannot send iMessage", which
/// the server turns into the guarded 503 rather than a failed send.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IMessageResult {
    pub available: bool,
    pub sent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl IMessageResult {
    pub fn unavailable(reason: &str) -> Self {
        Self {
            available: false,
            sent: false,
            error: Some(reason.to_string()),
        }
    }
    pub fn sent() -> Self {
        Self {
            available: true,
            sent: true,
            error: None,
        }
    }
    pub fn failed(reason: &str) -> Self {
        Self {
            available: true,
            sent: false,
            error: Some(reason.to_string()),
        }
    }
}

/// The same handle rule as the server: a phone number (digits, optional +, spaces, dashes) or an
/// email address, at most 200 characters. Empty or anything else is refused before a script runs.
pub fn is_handle(handle: &str) -> bool {
    let h = handle.trim();
    if h.is_empty() || h.len() > 200 {
        return false;
    }
    if let Some((local, domain)) = h.split_once('@') {
        return !local.is_empty()
            && !domain.is_empty()
            && domain.contains('.')
            && !h.chars().any(|c| c.is_whitespace());
    }
    let digits = h.chars().filter(|c| c.is_ascii_digit()).count();
    (6..=15).contains(&digits) && h.chars().all(|c| c.is_ascii_digit() || "+- ".contains(c))
}

/// Escape a value for a double-quoted AppleScript string literal. AppleScript strings use `\"`
/// and `\\`; newlines and control characters are refused by the caller (the text is single-line
/// for the script, with newlines turned into `\\n` which AppleScript renders as a line break).
pub fn applescript_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 8);
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => {}
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// The AppleScript that sends one message. `target` is `imessage:<handle>` for an email Apple ID
/// or `sms:<handle>`? No: Messages addresses iMessage by `imessage:<handle>` for both phone
/// numbers and Apple IDs, which is what the contract pins.
pub fn send_script(handle: &str, text: &str) -> String {
    format!(
        "tell application \"Messages\"\n\
         set targetService to 1st service whose service type = iMessage\n\
         set targetBuddy to buddy \"imessage:{}\" of targetService\n\
         send \"{}\" to targetBuddy\n\
         end tell",
        applescript_escape(handle.trim()),
        applescript_escape(text.trim())
    )
}

/// Whether this platform can run the hook at all. The command still exists everywhere so the
/// server's call site needs no cfg; only macOS can answer `available: true`.
pub fn platform_available() -> bool {
    cfg!(target_os = "macos")
}

/// Run the hook. On a non-macOS platform, or without `osascript`, this is the guarded answer.
pub fn send(handle: &str, text: &str) -> IMessageResult {
    if !is_handle(handle) {
        return IMessageResult::failed("A handle must be a phone number or an email address.");
    }
    if text.trim().is_empty() {
        return IMessageResult::failed("The message is empty.");
    }
    if text.chars().count() > 4000 {
        return IMessageResult::failed("A message can be at most 4000 characters.");
    }
    if !platform_available() {
        return IMessageResult::unavailable(
            "iMessage is only available on macOS with Messages signed in.",
        );
    }
    #[cfg(target_os = "macos")]
    {
        let script = send_script(handle, text);
        match Command::new("osascript").arg("-e").arg(&script).output() {
            Ok(output) if output.status.success() => IMessageResult::sent(),
            Ok(_) => IMessageResult::failed("Messages could not send the message."),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                IMessageResult::unavailable("osascript was not found on this Mac.")
            }
            Err(_) => IMessageResult::failed("The Messages hook could not run."),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        IMessageResult::unavailable("iMessage is only available on macOS with Messages signed in.")
    }
}

// ---------------------------------------------------------------------------------------------
// Inbound: reading Messages' SQLite database (`chat.db`)
// ---------------------------------------------------------------------------------------------

/// One inbound message read from `chat.db`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InboundMessage {
    /// The `message.ROWID` (the Apple database's stable id for a message).
    pub id: i64,
    /// The sender's handle (phone number or email) as Messages stores it.
    pub handle: String,
    pub text: String,
    /// Seconds since the Apple epoch (2001-01-01) divided by 1e9, i.e. unix seconds as Messages
    /// stores them.
    pub sent_at: i64,
    pub is_from_me: bool,
}

/// The message text column in recent macOS releases is `attributedBody` (an archived
/// `NSAttributedString`), not `text`. This extracts the first readable run of text from that
/// binary plist blob without depending on a plist crate: it finds the `NSString`-style payload by
/// scanning for the printable UTF-8 run between control bytes. Returns `None` when the blob has
/// no readable run.
pub fn extract_attributed_body(blob: &[u8]) -> Option<String> {
    // The typedstream wraps the string with a length prefix and a `+` marker; the payload is the
    // longest printable run of at least one byte. Bound it so a malformed blob cannot scan
    // megabytes.
    let window = &blob[..blob.len().min(64 * 1024)];
    // The typedstream header ends with the literal `NSAttributedString`; the payload follows it.
    // Prefer the run after that marker so the class name itself is never mistaken for the text.
    const MARKER: &[u8] = b"NSAttributedString";
    let payload_start = window
        .windows(MARKER.len())
        .position(|candidate| candidate == MARKER)
        .map(|position| position + MARKER.len())
        .unwrap_or(0);
    let payload = &window[payload_start..];
    let mut best: Option<(usize, usize)> = None;
    let mut start: Option<usize> = None;
    for (index, byte) in payload.iter().enumerate() {
        // Printable ASCII, tab/newline, or the lead byte of a UTF-8 multibyte sequence.
        let printable =
            *byte == b'\n' || *byte == b'\t' || (0x20..=0x7e).contains(byte) || *byte >= 0xc2;
        match (printable, start) {
            (true, None) => start = Some(index),
            (false, Some(begin)) => {
                let length = index - begin;
                if best.map_or(true, |(_, best_len)| length > best_len) {
                    best = Some((begin, length));
                }
                start = None;
            }
            _ => {}
        }
    }
    if let Some(begin) = start {
        let length = payload.len() - begin;
        if best.map_or(true, |(_, best_len)| length > best_len) {
            best = Some((begin, length));
        }
    }
    let (begin, length) = best?;
    let run = &payload[begin..begin + length];
    let text = String::from_utf8_lossy(run).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// Parse a `chat.db` row into an [`InboundMessage`]. The text is the `text` column when present,
/// otherwise the readable run from `attributedBody`; a row with neither is skipped.
pub fn inbound_from_row(
    rowid: i64,
    handle: Option<&str>,
    text: Option<&str>,
    attributed_body: Option<&[u8]>,
    sent_at: i64,
    is_from_me: bool,
) -> Option<InboundMessage> {
    let handle = handle?.trim();
    if handle.is_empty() {
        return None;
    }
    let body = text
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| attributed_body.and_then(extract_attributed_body))?;
    Some(InboundMessage {
        id: rowid,
        handle: handle.to_string(),
        text: body,
        sent_at,
        is_from_me,
    })
}

/// Where the Messages database lives on this Mac. `ORBO_IMESSAGE_DB` overrides it (a test or a
/// relocated Messages library).
pub fn chat_db_path() -> std::path::PathBuf {
    if let Ok(overridden) = std::env::var("ORBO_IMESSAGE_DB") {
        if !overridden.trim().is_empty() {
            return std::path::PathBuf::from(overridden);
        }
    }
    let home = std::env::var("HOME").unwrap_or_default();
    std::path::PathBuf::from(home)
        .join("Library")
        .join("Messages")
        .join("chat.db")
}

/// New inbound messages since `after_rowid`, oldest first. Reads `chat.db` read-only; a missing
/// database, a denied Full Disk Access read, or a query error all answer an empty list — inbound
/// polling is optional and must never break the bridge.
pub fn poll_inbound(after_rowid: i64, limit: usize) -> Vec<InboundMessage> {
    #[cfg(target_os = "macos")]
    {
        let path = chat_db_path();
        let Ok(connection) = rusqlite::Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            return Vec::new();
        };
        let limit = limit.clamp(1, 500) as i64;
        // Join the handle, newest rows after the cursor, oldest first in the result.
        let Ok(mut statement) = connection.prepare(
            "select m.ROWID, h.id, m.text, m.attributedBody, m.date, m.is_from_me \
             from message m left join handle h on h.ROWID = m.handle_id \
             where m.ROWID > ?1 and m.is_from_me = 0 order by m.ROWID asc limit ?2",
        ) else {
            return Vec::new();
        };
        let Ok(rows) = statement.query_map(rusqlite::params![after_rowid, limit], |row| {
            let rowid: i64 = row.get(0)?;
            let handle: Option<String> = row.get(1)?;
            let text: Option<String> = row.get(2)?;
            let attributed: Option<Vec<u8>> = row.get(3)?;
            let date: Option<i64> = row.get(4)?;
            let is_from_me: Option<i64> = row.get(5)?;
            Ok((
                rowid,
                handle,
                text,
                attributed,
                date.unwrap_or(0),
                is_from_me.unwrap_or(0),
            ))
        }) else {
            return Vec::new();
        };
        rows.filter_map(|row| row.ok())
            .filter_map(|(rowid, handle, text, attributed, date, from_me)| {
                // Messages stores the date in nanoseconds since the Apple epoch (2001-01-01).
                let unix = date / 1_000_000_000 + 978_307_200;
                inbound_from_row(
                    rowid,
                    handle.as_deref(),
                    text.as_deref(),
                    attributed.as_deref(),
                    unix,
                    from_me != 0,
                )
            })
            .collect()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (after_rowid, limit);
        Vec::new()
    }
}

// ---------------------------------------------------------------------------------------------
// Host bridge: the loopback HTTP endpoint the server posts to
// ---------------------------------------------------------------------------------------------

/// The JSON body the server posts to the bridge.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BridgeRequest {
    pub to: String,
    pub text: String,
}

/// The JSON body the bridge answers. `ok` true means the message was sent; false carries the
/// fixed sentence `send` returned (never raw stderr).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BridgeResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl BridgeResponse {
    pub fn ok() -> Self {
        Self {
            ok: true,
            id: None,
            error: None,
        }
    }
    pub fn failed(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            id: None,
            error: Some(error.into()),
        }
    }
}

/// The bearer token the bridge requires: the same `ORBO_DESKTOP_HOST_TOKEN` the host worker uses.
/// An empty or unset token means the bridge refuses every request (a bridge without a token is
/// an open door on loopback).
pub fn bridge_token(env: &std::collections::BTreeMap<String, String>) -> Option<String> {
    env.get("ORBO_DESKTOP_HOST_TOKEN")
        .map(|token| token.trim().to_string())
        .filter(|token| token.len() >= 16)
}

/// Whether `Authorization: Bearer <token>` matches the configured token. Compared without a
/// short-circuit on the first differing byte.
pub fn authorized(header: Option<&str>, expected: &str) -> bool {
    let Some(value) = header.and_then(|value| value.strip_prefix("Bearer ")) else {
        return false;
    };
    let value = value.trim();
    if value.len() != expected.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in value.bytes().zip(expected.bytes()) {
        difference |= left ^ right;
    }
    difference == 0
}

/// The pure request handler behind the bridge: given the method, path, Authorization header and
/// body, answer a status and JSON body. Kept free of sockets so it is tested on every platform.
pub fn handle_bridge_request(
    method: &str,
    path: &str,
    authorization: Option<&str>,
    body: &[u8],
    token: Option<&str>,
    send: &dyn Fn(&str, &str) -> IMessageResult,
) -> (u16, BridgeResponse) {
    let Some(token) = token else {
        return (
            503,
            BridgeResponse::failed("The iMessage bridge has no host token configured."),
        );
    };
    if !authorized(authorization, token) {
        return (401, BridgeResponse::failed("Unauthorized."));
    }
    if path != "/imessage" {
        return (404, BridgeResponse::failed("Not found."));
    }
    if method != "POST" {
        return (405, BridgeResponse::failed("Use POST."));
    }
    let Ok(request) = serde_json::from_slice::<BridgeRequest>(body) else {
        return (400, BridgeResponse::failed("Supply { to, text }."));
    };
    let result = send(&request.to, &request.text);
    if result.sent {
        (200, BridgeResponse::ok())
    } else if !result.available {
        (
            503,
            BridgeResponse::failed(
                result
                    .error
                    .unwrap_or_else(|| "iMessage is not available on this Mac.".into()),
            ),
        )
    } else {
        (
            502,
            BridgeResponse::failed(
                result
                    .error
                    .unwrap_or_else(|| "Messages could not send the message.".into()),
            ),
        )
    }
}

/// A running bridge: its loopback URL and a stop flag.
#[cfg(target_os = "macos")]
pub struct RunningBridge {
    pub url: String,
    stop: Arc<AtomicBool>,
}

#[cfg(target_os = "macos")]
impl RunningBridge {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// Bind the bridge on `127.0.0.1:0` (ephemeral port) and serve it in a background thread. The
/// returned URL is what the server's `ORBO_DESKTOP_IMESSAGE_URL` should point at. Loopback only.
#[cfg(target_os = "macos")]
pub fn start(
    token: String,
    on_inbound: Option<Arc<dyn Fn(InboundMessage) + Send + Sync>>,
) -> std::io::Result<RunningBridge> {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    let stop = Arc::new(AtomicBool::new(false));
    let stop_for_thread = Arc::clone(&stop);
    std::thread::Builder::new()
        .name("orbo-imessage-bridge".into())
        .spawn(move || {
            let mut cursor = 0i64;
            let mut tick = 0u32;
            for stream in listener.incoming() {
                if stop_for_thread.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut stream) = stream else { continue };
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                // Read headers then the Content-Length body; bounded so a bad client cannot
                // exhaust memory.
                let mut header_end = None;
                while buffer.len() < 64 * 1024 {
                    let Ok(read) = stream.read(&mut chunk) else { break };
                    if read == 0 {
                        break;
                    }
                    buffer.extend_from_slice(&chunk[..read]);
                    if let Some(position) = buffer
                        .windows(4)
                        .position(|window| window == b"\r\n\r\n")
                    {
                        header_end = Some(position + 4);
                        break;
                    }
                }
                let Some(header_end) = header_end else { continue };
                let head = String::from_utf8_lossy(&buffer[..header_end]).to_string();
                let mut lines = head.split("\r\n");
                let request_line = lines.next().unwrap_or("");
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let path = parts.next().unwrap_or("").to_string();
                let mut content_length = 0usize;
                let mut authorization = None;
                for line in lines {
                    let Some((name, value)) = line.split_once(':') else { continue };
                    let name = name.trim().to_ascii_lowercase();
                    let value = value.trim();
                    if name == "content-length" {
                        content_length = value.parse().unwrap_or(0).min(16 * 1024);
                    }
                    if name == "authorization" {
                        authorization = Some(value.to_string());
                    }
                }
                let mut body = buffer[header_end..].to_vec();
                while body.len() < content_length {
                    let Ok(read) = stream.read(&mut chunk) else { break };
                    if read == 0 {
                        break;
                    }
                    body.extend_from_slice(&chunk[..read]);
                }
                body.truncate(content_length);
                let (status, response) = handle_bridge_request(
                    &method,
                    &path,
                    authorization.as_deref(),
                    &body,
                    Some(&token),
                    &send,
                );
                let payload = serde_json::to_vec(&response).unwrap_or_else(|_| b"{}".to_vec());
                let reason = match status {
                    200 => "OK",
                    400 => "Bad Request",
                    401 => "Unauthorized",
                    404 => "Not Found",
                    405 => "Method Not Allowed",
                    503 => "Service Unavailable",
                    _ => "Error",
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = stream.write_all(&payload);
                tick += 1;
                if tick % 20 == 0 {
                    if let Some(handler) = &on_inbound {
                        for message in poll_inbound(cursor, 50) {
                            cursor = message.id;
                            handler(message);
                        }
                    }
                }
            }
        })?;
    Ok(RunningBridge {
        url: format!("http://127.0.0.1:{}/imessage", address.port()),
        stop,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_follow_the_server_rule() {
        assert!(is_handle("+15551234567"));
        assert!(is_handle("555 123 4567"));
        assert!(is_handle("person@icloud.com"));
        assert!(!is_handle("not a handle"));
        assert!(!is_handle("a@b"));
        assert!(!is_handle(""));
        assert!(!is_handle(&"x".repeat(201)));
    }

    #[test]
    fn apple_script_strings_escape_quotes_backslashes_and_newlines() {
        assert_eq!(applescript_escape("a\"b\\c"), "a\\\"b\\\\c");
        assert_eq!(applescript_escape("line1\nline2"), "line1\\nline2");
        let script = send_script("+15551234567", "hi \"there\"");
        assert!(script.contains("buddy \"imessage:+15551234567\""));
        assert!(script.contains("send \"hi \\\"there\\\"\" to targetBuddy"));
        assert!(script.contains("service type = iMessage"));
    }

    #[test]
    fn non_macos_answers_the_guarded_unavailable_shape() {
        if !platform_available() {
            let result = send("+15551234567", "hello");
            assert!(!result.available);
            assert!(!result.sent);
            assert!(result.error.is_some());
        }
    }

    #[test]
    fn bad_handle_or_empty_text_is_a_failed_send_before_any_script() {
        assert!(!send("bad handle", "hi").sent);
        assert!(!send("+15551234567", "   ").sent);
    }

    #[test]
    fn inbound_rows_read_the_text_column_or_the_attributed_body() {
        let message = inbound_from_row(
            42,
            Some("+15551234567"),
            Some("  Hello there  "),
            None,
            1_700_000_000,
            false,
        )
        .unwrap();
        assert_eq!(
            message,
            InboundMessage {
                id: 42,
                handle: "+15551234567".into(),
                text: "Hello there".into(),
                sent_at: 1_700_000_000,
                is_from_me: false,
            }
        );
        // No text column: the readable run after the `NSAttributedString` header is the message.
        let blob = b"\x04\x0bstreamtyped\x81\xe0\x03\x84\x01@\x84\x84\x84\x19NSAttributedString\x00\x84\x01\x94\x84\x01+\x05Hello from body\x86";
        let from_body =
            inbound_from_row(43, Some("a@icloud.com"), None, Some(blob), 0, false).unwrap();
        assert_eq!(from_body.text, "Hello from body");
        // No handle, no text: skipped rather than half-filled.
        assert!(inbound_from_row(44, None, Some("hi"), None, 0, false).is_none());
        assert!(inbound_from_row(45, Some("+15551234567"), None, None, 0, false).is_none());
        assert!(inbound_from_row(
            46,
            Some("+15551234567"),
            Some("   "),
            Some(b"\x00\x01\x02"),
            0,
            false
        )
        .is_none());
    }

    #[test]
    fn the_bridge_checks_the_token_the_path_the_method_and_the_body() {
        let token = "host-token-1234567890";
        let send_ok = |_handle: &str, _text: &str| IMessageResult::sent();
        let body = br#"{"to":"+15551234567","text":"hi"}"#;
        let auth = format!("Bearer {token}");
        // No token configured: the bridge refuses (an open loopback door is not acceptable).
        assert_eq!(
            handle_bridge_request("POST", "/imessage", Some(&auth), body, None, &send_ok).0,
            503
        );
        // Wrong or missing bearer token.
        assert_eq!(
            handle_bridge_request("POST", "/imessage", None, body, Some(token), &send_ok).0,
            401
        );
        assert_eq!(
            handle_bridge_request(
                "POST",
                "/imessage",
                Some("Bearer wrong-token-0000000000"),
                body,
                Some(token),
                &send_ok
            )
            .0,
            401
        );
        // Wrong path and wrong method.
        assert_eq!(
            handle_bridge_request("POST", "/other", Some(&auth), body, Some(token), &send_ok).0,
            404
        );
        assert_eq!(
            handle_bridge_request("GET", "/imessage", Some(&auth), body, Some(token), &send_ok).0,
            405
        );
        // Malformed body.
        assert_eq!(
            handle_bridge_request(
                "POST",
                "/imessage",
                Some(&auth),
                b"nope",
                Some(token),
                &send_ok
            )
            .0,
            400
        );
        // Success.
        let (status, response) = handle_bridge_request(
            "POST",
            "/imessage",
            Some(&auth),
            body,
            Some(token),
            &send_ok,
        );
        assert_eq!(status, 200);
        assert!(response.ok);
        assert_eq!(response.error, None);
        // A guarded unavailable result is a 503, a failed send is a 502; both carry the sentence.
        let unavailable =
            |_: &str, _: &str| IMessageResult::unavailable("iMessage is only available on macOS.");
        let (status, response) = handle_bridge_request(
            "POST",
            "/imessage",
            Some(&auth),
            body,
            Some(token),
            &unavailable,
        );
        assert_eq!(status, 503);
        assert!(!response.ok);
        assert_eq!(
            response.error.as_deref(),
            Some("iMessage is only available on macOS.")
        );
        let failed =
            |_: &str, _: &str| IMessageResult::failed("Messages could not send the message.");
        let (status, response) =
            handle_bridge_request("POST", "/imessage", Some(&auth), body, Some(token), &failed);
        assert_eq!(status, 502);
        assert_eq!(
            response.error.as_deref(),
            Some("Messages could not send the message.")
        );
    }

    #[test]
    fn the_bridge_token_must_be_a_real_secret() {
        let mut env = std::collections::BTreeMap::new();
        assert_eq!(bridge_token(&env), None);
        env.insert("ORBO_DESKTOP_HOST_TOKEN".into(), "short".into());
        assert_eq!(bridge_token(&env), None);
        env.insert(
            "ORBO_DESKTOP_HOST_TOKEN".into(),
            "  a-long-enough-token  ".into(),
        );
        assert_eq!(bridge_token(&env).as_deref(), Some("a-long-enough-token"));
    }

    #[test]
    fn inbound_polling_is_empty_off_macos_and_never_panics_on_a_missing_database() {
        // The override points at a file that does not exist; a missing chat.db is "no messages".
        let missing =
            std::env::temp_dir().join(format!("orbo-no-chat-{}.db", rand::random::<u64>()));
        std::env::set_var("ORBO_IMESSAGE_DB", &missing);
        assert!(poll_inbound(0, 10).is_empty());
        std::env::remove_var("ORBO_IMESSAGE_DB");
        if !platform_available() {
            assert!(poll_inbound(0, 10).is_empty());
        }
    }
}
