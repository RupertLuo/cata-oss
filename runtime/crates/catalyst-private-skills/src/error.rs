use std::path::PathBuf;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum PrivateSkillError {
    #[error("failed to {action} `{path}`: {source}")]
    Io {
        action: &'static str,
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("invalid private Skill manifest: {0}")]
    Manifest(String),

    #[error("invalid public Skill metadata: {0}")]
    PublicMetadata(String),

    #[error("invalid private Skill path `{path}`: {reason}")]
    InvalidPath { path: String, reason: &'static str },

    #[error("failed to build private Skill archive: {0}")]
    Archive(String),

    #[error("private Skill cryptographic operation failed: {0}")]
    Crypto(&'static str),

    #[error("invalid private Skill bundle: {0}")]
    Bundle(String),

    #[error("private Skill release key operation failed: {0}")]
    ReleaseKey(&'static str),
}

impl PrivateSkillError {
    pub(crate) fn io(action: &'static str, path: PathBuf, source: std::io::Error) -> Self {
        Self::Io {
            action,
            path,
            source,
        }
    }
}
