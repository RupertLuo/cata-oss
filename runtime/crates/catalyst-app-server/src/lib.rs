#![recursion_limit = "256"]

mod application;
mod artifact_capture_extension;
pub mod background_usage;
mod bootstrap;
pub mod cli;
pub mod debug_prompt;
mod infrastructure;
mod rpc;
mod schema;
mod turn_context_extension;

pub use infrastructure::usage::{UsageSubmissionApi, UsageSubmissionFuture};
pub use rpc::CatalystRpcExtension;
pub use rpc::router::CatalystRpcFuture;
pub use rpc::router::CatalystRpcHandler;
pub use rpc::router::CatalystRpcRouter;
pub use rpc::router::CatalystRpcRouterError;
pub use rpc::usage_controller::UsageController;
/// Compatibility name; new code uses the role-bearing Controller name.
pub use rpc::usage_controller::UsageController as UsageRpcHandler;
pub use schema::ExportKind;
pub use schema::export_all;

pub use bootstrap::app_server::process_overrides;
