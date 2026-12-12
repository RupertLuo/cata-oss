use std::path::PathBuf;

use catalyst_codex_runtime_client::{ClientError, CodexRuntimeCommand};
use catalyst_release_runtime::{
    ReleaseInstallError, RuntimePlatform, RuntimeReleaseLock, SkillReleaseLock, prepare_runtime,
};
use thiserror::Error;

#[derive(Debug)]
pub enum RuntimeSelection {
    Local {
        codex_runtime: PathBuf,
        provider_catalog: PathBuf,
        private_skills_release: PathBuf,
    },
    Managed {
        runtime_lock: PathBuf,
        skill_lock: PathBuf,
        cache_root: PathBuf,
    },
}

#[derive(Debug, Eq, Error, PartialEq)]
pub enum RuntimeSelectionError {
    #[error(
        "local Runtime override requires Agent Runtime, provider catalog, and private Skill Release"
    )]
    IncompleteLocalOverride,
    #[error("release lock could not be read or parsed")]
    InvalidLock,
    #[error("signed Runtime installation failed: {0}")]
    Install(ReleaseInstallError),
    #[error("resolved Runtime paths are invalid")]
    InvalidResolvedRuntime,
}

impl RuntimeSelectionError {
    pub const fn exit_code(&self) -> i32 {
        match self {
            Self::IncompleteLocalOverride | Self::InvalidLock | Self::InvalidResolvedRuntime => 2,
            Self::Install(_) => 4,
        }
    }
}

pub fn select_runtime(
    codex_runtime: Option<PathBuf>,
    provider_catalog: Option<PathBuf>,
    private_skills_release: Option<PathBuf>,
    runtime_lock: PathBuf,
    skill_lock: PathBuf,
    cache_root: PathBuf,
) -> Result<RuntimeSelection, RuntimeSelectionError> {
    match (codex_runtime, provider_catalog, private_skills_release) {
        (Some(codex_runtime), Some(provider_catalog), Some(private_skills_release)) => {
            Ok(RuntimeSelection::Local {
                codex_runtime,
                provider_catalog,
                private_skills_release,
            })
        }
        (None, None, None) => Ok(RuntimeSelection::Managed {
            runtime_lock,
            skill_lock,
            cache_root,
        }),
        _ => Err(RuntimeSelectionError::IncompleteLocalOverride),
    }
}

impl RuntimeSelection {
    pub async fn resolve(self) -> Result<CodexRuntimeCommand, RuntimeSelectionError> {
        let (codex_runtime, provider_catalog, private_skills_release) = match self {
            Self::Local {
                codex_runtime,
                provider_catalog,
                private_skills_release,
            } => (
                codex_runtime,
                Some(provider_catalog),
                private_skills_release,
            ),
            Self::Managed {
                runtime_lock,
                skill_lock,
                cache_root,
            } => {
                let runtime_lock: RuntimeReleaseLock = read_lock(runtime_lock).await?;
                let skill_lock: SkillReleaseLock = read_lock(skill_lock).await?;
                let platform =
                    RuntimePlatform::current().map_err(RuntimeSelectionError::Install)?;
                let prepared = prepare_runtime(&runtime_lock, &skill_lock, platform, &cache_root)
                    .await
                    .map_err(RuntimeSelectionError::Install)?;
                (
                    prepared.app_server,
                    prepared.provider_catalog,
                    prepared.private_skills_release,
                )
            }
        };
        let command = CodexRuntimeCommand::new(codex_runtime).map_err(map_client_error)?;
        let command = match provider_catalog {
            Some(provider_catalog) => command
                .with_provider_catalog(provider_catalog)
                .map_err(map_client_error)?,
            None => command,
        };
        command
            .with_private_skills_release(private_skills_release)
            // A developer pointing the desktop at a plaintext Skills tree means to
            // run those rather than the signed bundle the vendor happens to hold.
            .map(CodexRuntimeCommand::with_development_skills_source)
            .map_err(map_client_error)
    }
}

async fn read_lock<T: serde::de::DeserializeOwned>(
    path: PathBuf,
) -> Result<T, RuntimeSelectionError> {
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|_| RuntimeSelectionError::InvalidLock)?;
    serde_json::from_slice(&bytes).map_err(|_| RuntimeSelectionError::InvalidLock)
}

fn map_client_error(_error: ClientError) -> RuntimeSelectionError {
    RuntimeSelectionError::InvalidResolvedRuntime
}
