#![cfg_attr(not(windows), forbid(unsafe_code))]

mod launch;
mod stage_channel;

mod process_supervisor;

#[cfg(windows)]
#[path = "windows/process_job.rs"]
mod process_job;

#[cfg(windows)]
pub mod windows;

pub use launch::*;
pub use process_supervisor::*;
pub use stage_channel::*;
