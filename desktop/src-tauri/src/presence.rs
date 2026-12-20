//! G30 - the always-on presence loop and its status line.
//!
//! An ORBO desktop is a tray application: closing the window hides it and the stack keeps running
//! (`main.rs`'s `CloseRequested` handler). "Always-on presence" is the other half of that: while
//! the app sits in the tray, a background loop asks the local server whether it is still
//! answering and puts the answer where the person looks — the tray tooltip and menu-bar status
//! line ("ORBO · running", "ORBO · stopped", "ORBO · unreachable") — so a stack that died while
//! the window was hidden is visible without opening it.
//!
//! The loop is deliberately tiny and testable: `PresenceProbe` is a pure function from a
//! probe result to a status, and `run_presence_loop` takes the probe and the sleep as closures so
//! tests drive it without a runtime or a network. `main.rs` wires the real probe (an HTTP GET to
//! the local `/health`) and `tauri::async_runtime::spawn` for the loop, and the tray item
//! "Open ORBO" stays the way back to the window.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// What the tray/menu-bar line says about the stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Presence {
    /// The local server answered its health probe.
    Running,
    /// The person pressed Stop, or the stack never started; the server is not expected to answer.
    Stopped,
    /// The person did not stop it, yet the probe failed: the stack died or is wedged.
    Unreachable,
}

impl Presence {
    /// The one-line status the tray tooltip and the menu-bar item show.
    pub fn label(self) -> &'static str {
        match self {
            Presence::Running => "ORBO · running",
            Presence::Stopped => "ORBO · stopped",
            Presence::Unreachable => "ORBO · unreachable",
        }
    }
}

/// The probe result, kept as a tiny enum so the decision is pure: the caller only says whether
/// the server answered and whether the person had stopped the stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProbeResult {
    pub answered: bool,
    pub stopped_by_person: bool,
}

pub fn presence_from(result: ProbeResult) -> Presence {
    if result.stopped_by_person {
        return Presence::Stopped;
    }
    if result.answered {
        Presence::Running
    } else {
        Presence::Unreachable
    }
}

/// How often the presence loop probes. Fifteen seconds: quick enough that a stopped stack is
/// noticed while the person is still looking at the tray, slow enough to be free.
pub const PRESENCE_INTERVAL: Duration = Duration::from_secs(15);

/// Run the loop until `stop` is set. `probe` answers one check; `publish` receives each status
/// (the caller updates the tray tooltip with it); `sleep` waits one interval (injected so tests
/// run instantly). Returns when `stop` is set or `max_rounds` is reached (None = forever).
pub fn run_presence_loop(
    stop: Arc<AtomicBool>,
    mut probe: impl FnMut() -> ProbeResult,
    mut publish: impl FnMut(Presence),
    mut sleep: impl FnMut(Duration),
    max_rounds: Option<usize>,
) {
    let mut rounds = 0usize;
    while !stop.load(Ordering::SeqCst) {
        let presence = presence_from(probe());
        publish(presence);
        rounds += 1;
        if max_rounds.is_some_and(|max| rounds >= max) {
            break;
        }
        sleep(PRESENCE_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stopped_stack_is_stopped_even_if_the_probe_fails() {
        assert_eq!(
            presence_from(ProbeResult {
                answered: false,
                stopped_by_person: true
            }),
            Presence::Stopped
        );
    }

    #[test]
    fn answering_is_running_and_a_failed_probe_is_unreachable() {
        assert_eq!(
            presence_from(ProbeResult {
                answered: true,
                stopped_by_person: false
            }),
            Presence::Running
        );
        assert_eq!(
            presence_from(ProbeResult {
                answered: false,
                stopped_by_person: false
            }),
            Presence::Unreachable
        );
        assert_eq!(Presence::Running.label(), "ORBO · running");
        assert_eq!(Presence::Unreachable.label(), "ORBO · unreachable");
        assert_eq!(Presence::Stopped.label(), "ORBO · stopped");
    }

    #[test]
    fn the_loop_publishes_each_round_and_stops_when_asked() {
        let stop = Arc::new(AtomicBool::new(false));
        let published = std::cell::RefCell::new(Vec::new());
        let mut probes = 0;
        run_presence_loop(
            Arc::clone(&stop),
            || {
                probes += 1;
                ProbeResult {
                    answered: probes % 2 == 1,
                    stopped_by_person: false,
                }
            },
            |p| published.borrow_mut().push(p),
            |_| {},
            Some(3),
        );
        assert_eq!(
            *published.borrow(),
            vec![
                Presence::Running,
                Presence::Unreachable,
                Presence::Running
            ]
        );
        // A stop already set runs no rounds at all.
        let stopped = Arc::new(AtomicBool::new(true));
        let mut called = false;
        run_presence_loop(
            stopped,
            || {
                called = true;
                ProbeResult {
                    answered: true,
                    stopped_by_person: false,
                }
            },
            |_| {},
            |_| {},
            Some(1),
        );
        assert!(!called);
    }
}
