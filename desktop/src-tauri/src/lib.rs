//! The parts of the shell that are worth testing without a window around them.
pub mod acquire;
pub mod always_on;
pub mod ask;
pub mod deployment;
pub mod deployment_release;
pub mod engine;
pub mod env;
pub mod guard;
pub mod harness;
pub mod host_access;
pub mod imessage;
pub mod install;
pub mod intelligence;
pub mod organization_auth;
pub mod plan;
pub mod presence;
pub mod preparation;
pub mod problem;
pub mod provider;
pub mod provider_oauth;
pub mod pull_metrics;
pub mod quiet;
pub mod saved_intent;
pub mod self_hosted_intelligence;
pub mod stack;
pub mod supervise;
pub mod telemetry;
pub mod tray;
pub mod update;
pub mod vault;
pub mod windows;

#[cfg(test)]
pub(crate) mod test_support;
