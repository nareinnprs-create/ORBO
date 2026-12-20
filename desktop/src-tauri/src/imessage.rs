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

use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use std::process::Command;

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
    digits >= 6 && digits <= 15 && h.chars().all(|c| c.is_ascii_digit() || "+- ".contains(c))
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
        IMessageResult::unavailable(
            "iMessage is only available on macOS with Messages signed in.",
        )
    }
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
        assert_eq!(send("bad handle", "hi").sent, false);
        assert_eq!(send("+15551234567", "   ").sent, false);
    }
}
