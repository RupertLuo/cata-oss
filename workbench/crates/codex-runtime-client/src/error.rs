use thiserror::Error;

use crate::RemoteErrorDiagnostic;

#[derive(Clone, Debug, Eq, Error, PartialEq)]
pub enum ClientError {
    #[error("Agent Runtime executable is invalid")]
    InvalidExecutable,
    #[error("private Skill Release directory is invalid")]
    InvalidPrivateSkillsRelease,
    #[error("provider catalog file is invalid")]
    InvalidProviderCatalog,
    #[error("Agent Runtime process could not be started")]
    Spawn,
    #[error("Agent Runtime connection closed")]
    Closed,
    #[error("Agent Runtime protocol error")]
    Protocol,
    #[error("Agent Runtime output exceeded the local line limit")]
    OutputLimitExceeded,
    #[error("Agent Runtime request exceeded local admission capacity")]
    LocalAdmissionLimited,
    #[error("Agent Runtime request timed out")]
    Timeout,
    #[error("Agent Runtime server request was already completed or is not pending")]
    AlreadyResponded,
    #[error("Agent Runtime is overloaded")]
    Overloaded { diagnostic: RemoteErrorDiagnostic },
    #[error("Agent Runtime returned error code {rpc_code}")]
    Remote {
        rpc_code: i64,
        diagnostic: RemoteErrorDiagnostic,
    },
}
