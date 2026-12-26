#[cfg(target_os = "macos")]
pub mod beekeeper;
pub mod connection;
pub mod executor;
#[cfg(target_os = "macos")]
mod installation;
#[cfg(target_os = "macos")]
pub mod launch;
#[cfg(target_os = "macos")]
mod local;
#[cfg(target_os = "macos")]
mod opening;
#[cfg(target_os = "macos")]
pub use opening::{watch_agent, watch_group};
pub mod postgres;
#[cfg(target_os = "macos")]
pub mod profiles;
#[cfg(target_os = "macos")]
pub mod service;
#[cfg(target_os = "macos")]
pub mod trust;
#[cfg(target_os = "macos")]
pub mod update;
#[cfg(target_os = "macos")]
pub mod usage;

pub const LOCAL_COMMIT: Option<&str> = option_env!("GATEKEEPER_LOCAL_COMMIT");
