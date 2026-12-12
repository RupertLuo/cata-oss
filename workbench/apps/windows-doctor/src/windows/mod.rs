mod electron_runtime_recovery;
mod health;
mod platform;

pub use electron_runtime_recovery::{is_elevated_repair_argument, run_elevated_repair_child};
pub use health::startup_blocking_support_code;
pub use platform::{WindowsPlatform, run_launcher_smoke_child, show_launcher_failure};
#[cfg(feature = "startup-fault-injection")]
pub use platform::{run_launcher_fault_child, write_startup_test_result};
