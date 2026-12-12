#![forbid(unsafe_code)]

mod account;
mod analysis;
mod connection;
mod conversation;
mod diagnostic;
mod error;
mod integrations;
mod message;
mod observation;
mod process;
mod provider;
mod schedule;
mod session;
mod usage;
mod windows_sandbox;
mod workspace;

pub use connection::RpcClient;
pub use connection::RpcConnection;
pub use connection::RpcEvents;
#[doc(hidden)]
pub use connection::RuntimeClientConfig;
pub use diagnostic::RemoteErrorDiagnostic;
pub use error::ClientError;
pub use integrations::LocalSkillCatalogSnapshot;
pub use integrations::LocalSkillSnapshot;
pub use integrations::McpConfigWriteOutcome;
pub use integrations::PluginInstallOutcome;
pub use message::RpcId;
pub use message::ServerNotification;
pub use message::ServerRequest;
pub use observation::RuntimeRequestLossReader;
pub use observation::RuntimeRequestLossSnapshot;
pub use observation::RuntimeRequestObservation;
pub use observation::RuntimeRequestObserver;
pub use observation::RuntimeRequestOperation;
pub use observation::RuntimeRequestResult;
pub use process::CodexRuntimeCommand;
pub use process::CodexRuntimeProcess;
pub use process::LOCAL_ACCOUNT_ID_ENV;
pub use process::PRIVATE_SKILLS_SOURCE_ENV;
pub use process::ProcessGuard;
pub use process::ProcessStatus;
pub use session::CodexRuntimeSession;
pub use session::SessionConfig;
pub use session::SessionError;
pub use usage::*;

pub const MANAGED_BROWSER_MCP_NAME: &str = "cata_browser";
pub use windows_sandbox::decode_windows_sandbox_setup_completed;
