//! G41 - desktop always-on: app-usage context, idle auto-update and starter prompts.
//!
//! Three small, pure pieces of the "always-on" half of the tray application. They are pure
//! functions and tiny state machines with injected clocks/transports so tests drive them without
//! a runtime, a window or a network; `main.rs` wires the real implementations.
//!
//! - `UsageContext`: what the desktop reports as "app usage" - how long the window has been
//!   visible this session, whether the app is in the foreground, and how many turns the person
//!   has asked for. A snapshot (`UsageContext::snapshot`) is what the tray tooltip / about line
//!   and the server's `/api/desktop/usage` (future) read. The numbers are deliberately coarse:
//!   this is a context line, not analytics.
//! - `IdleUpdate`: auto-update *when idle*. An update check may run at any time, but the install
//!   step must wait until the person is not mid-turn and the window has been quiet for a while;
//!   `IdleUpdate::should_install` is the one predicate that says "now is a safe moment".
//! - `starter_prompts`: the role-seeded first sentences shown after setup, mirroring the web
//!   app's `starterPromptsFor` so the desktop wizard and the web onboarding agree.

use std::time::{Duration, Instant};

/// A coarse snapshot of what the desktop is doing, for the tray/about context line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UsageSnapshot {
    /// Seconds the window has been visible this session.
    pub visible_seconds: u64,
    /// Whether the window is in the foreground right now.
    pub foreground: bool,
    /// How many turns the person has sent this session.
    pub turns: u32,
}

/// Tracks app-usage context. `mark_visible` / `mark_hidden` are called from the window's
/// focus/visibility events; `record_turn` when the person sends a message.
#[derive(Debug)]
pub struct UsageContext {
    visible_since: Option<Instant>,
    visible_total: Duration,
    foreground: bool,
    turns: u32,
}

impl Default for UsageContext {
    fn default() -> Self {
        Self::new()
    }
}

impl UsageContext {
    pub fn new() -> Self {
        Self {
            visible_since: None,
            visible_total: Duration::ZERO,
            foreground: false,
            turns: 0,
        }
    }

    pub fn mark_visible(&mut self, now: Instant) {
        if self.visible_since.is_none() {
            self.visible_since = Some(now);
        }
        self.foreground = true;
    }

    pub fn mark_hidden(&mut self, now: Instant) {
        if let Some(since) = self.visible_since.take() {
            self.visible_total += now.saturating_duration_since(since);
        }
        self.foreground = false;
    }

    pub fn record_turn(&mut self) {
        self.turns = self.turns.saturating_add(1);
    }

    pub fn snapshot(&self, now: Instant) -> UsageSnapshot {
        let live = self
            .visible_since
            .map(|since| now.saturating_duration_since(since))
            .unwrap_or(Duration::ZERO);
        UsageSnapshot {
            visible_seconds: (self.visible_total + live).as_secs(),
            foreground: self.foreground,
            turns: self.turns,
        }
    }
}

/// The one-line context the tray tooltip shows alongside the presence label.
pub fn usage_line(snapshot: UsageSnapshot) -> String {
    let minutes = snapshot.visible_seconds / 60;
    let state = if snapshot.foreground {
        "in use"
    } else {
        "in tray"
    };
    format!(
        "ORBO - {state} - {minutes}m visible - {} {}",
        snapshot.turns,
        if snapshot.turns == 1 { "turn" } else { "turns" }
    )
}

/// How long the window must have been quiet (no turn in flight, not foreground) before an
/// available update may be installed. Five minutes: long enough not to interrupt somebody who
/// just alt-tabbed, short enough that an idle tray installs the same day.
pub const IDLE_BEFORE_UPDATE: Duration = Duration::from_secs(5 * 60);

/// Auto-update when idle: a tiny state machine. `note_activity` is called on any user action
/// (a turn sent, the window focused); `should_install` answers whether an update that is already
/// downloaded may be installed right now.
#[derive(Debug)]
pub struct IdleUpdate {
    last_activity: Instant,
    in_flight_turns: u32,
    foreground: bool,
    pending: bool,
}

impl IdleUpdate {
    pub fn new(now: Instant) -> Self {
        Self {
            last_activity: now,
            in_flight_turns: 0,
            foreground: false,
            pending: false,
        }
    }

    pub fn note_activity(&mut self, now: Instant) {
        self.last_activity = now;
    }

    pub fn set_foreground(&mut self, foreground: bool, now: Instant) {
        self.foreground = foreground;
        if foreground {
            self.last_activity = now;
        }
    }

    pub fn turn_started(&mut self, now: Instant) {
        self.in_flight_turns = self.in_flight_turns.saturating_add(1);
        self.last_activity = now;
    }

    pub fn turn_finished(&mut self, now: Instant) {
        self.in_flight_turns = self.in_flight_turns.saturating_sub(1);
        self.last_activity = now;
    }

    /// An update is downloaded and waiting for a quiet moment.
    pub fn update_ready(&mut self) {
        self.pending = true;
    }

    /// Whether the pending update may be installed now: nothing in flight, not foreground, and
    /// the last activity is at least `idle` ago. An update that is not ready is never installed.
    pub fn should_install(&self, now: Instant, idle: Duration) -> bool {
        self.pending
            && self.in_flight_turns == 0
            && !self.foreground
            && now.saturating_duration_since(self.last_activity) >= idle
    }

    /// Take the pending update (clears the flag) if it is safe to install now.
    pub fn take_install(&mut self, now: Instant, idle: Duration) -> bool {
        if self.should_install(now, idle) {
            self.pending = false;
            true
        } else {
            false
        }
    }
}

/// Role-seeded starter prompts, mirroring the web app's `starterPromptsFor` so the desktop and
/// the web onboarding agree on what a new person is offered.
pub fn starter_prompts(role: Option<&str>) -> &'static [&'static str] {
    match role {
        Some("admin") => &[
            "Which of my Bots need something from me right now?",
            "Draft a short update for my team about this week's work.",
            "Plan my day: what should I look at first?",
            "Remember that our all-hands is every Thursday at 10.",
        ],
        Some("user") => &[
            "What can you help me with?",
            "Plan my day: what should I look at first?",
            "Remember that I prefer short answers with next steps.",
            "Help me draft a message I've been putting off.",
        ],
        _ => &[],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_context_accumulates_visible_time_and_turns() {
        let base = Instant::now();
        let mut usage = UsageContext::new();
        usage.mark_visible(base);
        usage.record_turn();
        usage.record_turn();
        let snap = usage.snapshot(base + Duration::from_secs(125));
        assert_eq!(snap.visible_seconds, 125);
        assert!(snap.foreground);
        assert_eq!(snap.turns, 2);

        usage.mark_hidden(base + Duration::from_secs(125));
        let snap = usage.snapshot(base + Duration::from_secs(400));
        assert_eq!(snap.visible_seconds, 125);
        assert!(!snap.foreground);
    }

    #[test]
    fn usage_line_says_in_tray_when_hidden() {
        let line = usage_line(UsageSnapshot {
            visible_seconds: 185,
            foreground: false,
            turns: 1,
        });
        assert!(line.contains("in tray"));
        assert!(line.contains("3m visible"));
        assert!(line.contains("1 turn"));
        assert!(!line.contains("1 turns"));
    }

    #[test]
    fn idle_update_waits_for_a_quiet_tray_moment() {
        let base = Instant::now();
        let mut update = IdleUpdate::new(base);
        assert!(!update.should_install(base, IDLE_BEFORE_UPDATE));

        update.update_ready();
        // Foreground: not yet.
        update.set_foreground(true, base);
        assert!(!update.should_install(base + IDLE_BEFORE_UPDATE, IDLE_BEFORE_UPDATE));
        // Background again; the quiet clock starts at the moment the person last acted, which
        // was when they focused the window at `base`.
        update.set_foreground(false, base + Duration::from_secs(1));
        let almost = base + IDLE_BEFORE_UPDATE;
        assert!(!update.should_install(almost - Duration::from_secs(1), IDLE_BEFORE_UPDATE));
        assert!(update.should_install(almost, IDLE_BEFORE_UPDATE));
        assert!(update.take_install(almost, IDLE_BEFORE_UPDATE));
        // Taken once.
        assert!(!update.should_install(almost, IDLE_BEFORE_UPDATE));
    }

    #[test]
    fn a_turn_in_flight_blocks_the_idle_update() {
        let base = Instant::now();
        let mut update = IdleUpdate::new(base);
        update.update_ready();
        update.turn_started(base + Duration::from_secs(2));
        assert!(!update.should_install(
            base + Duration::from_secs(10_000),
            IDLE_BEFORE_UPDATE
        ));
        update.turn_finished(base + Duration::from_secs(10_000));
        // The quiet clock restarts when the turn finishes.
        assert!(!update.should_install(
            base + Duration::from_secs(10_001),
            IDLE_BEFORE_UPDATE
        ));
        assert!(update.should_install(
            base + Duration::from_secs(10_000) + IDLE_BEFORE_UPDATE,
            IDLE_BEFORE_UPDATE
        ));
    }

    #[test]
    fn starter_prompts_match_the_web_app_by_role() {
        assert_eq!(starter_prompts(Some("admin")).len(), 4);
        assert_eq!(starter_prompts(Some("user")).len(), 4);
        assert!(starter_prompts(None).is_empty());
        assert!(starter_prompts(Some("guest")).is_empty());
        assert_eq!(
            starter_prompts(Some("user"))[0],
            "What can you help me with?"
        );
    }
}
