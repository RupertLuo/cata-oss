use std::path::{Component, Path};

use crate::application::ports::artifact_copy::{ArtifactCopyFilesystem, ArtifactCopyRepository};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ArtifactConflictStrategy {
    Fail,
    Rename,
    Overwrite,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CopyArtifactCommand {
    pub client_request_id: String,
    pub artifact_id: String,
    pub project_id: String,
    pub relative_destination: String,
    pub conflict: ArtifactConflictStrategy,
    pub copied_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ArtifactCopyResult {
    pub artifact_id: String,
    pub project_id: String,
    pub relative_path: String,
}

/// Coordinates idempotent copies. Filesystem policy and persistence belong to the adapters.
pub struct ArtifactCopyService<'a> {
    repository: &'a dyn ArtifactCopyRepository,
    files: &'a dyn ArtifactCopyFilesystem,
}

impl<'a> ArtifactCopyService<'a> {
    pub fn new(
        repository: &'a dyn ArtifactCopyRepository,
        files: &'a dyn ArtifactCopyFilesystem,
    ) -> Self {
        Self { repository, files }
    }

    pub fn copy(
        &self,
        command: CopyArtifactCommand,
    ) -> Result<ArtifactCopyResult, ArtifactCopyError> {
        // Replay precedes validation: an accepted request retains its original result.
        if let Some(existing) = self.repository.existing(&command.client_request_id)? {
            return Ok(existing);
        }
        if command.client_request_id.trim().is_empty()
            || !safe_relative(&command.relative_destination)
        {
            return Err(ArtifactCopyError::InvalidDestination);
        }
        let project_root = self
            .repository
            .project_root(&command.project_id)?
            .ok_or(ArtifactCopyError::UnknownProject)?;
        let project_root = self.files.canonical_project_root(&project_root)?;
        let digest = self
            .repository
            .artifact_digest(&command.artifact_id)?
            .ok_or(ArtifactCopyError::UnknownArtifact)?;
        self.repository.begin(&command)?;
        let relative_path = match self.files.copy_object(
            &digest,
            &project_root,
            &command.relative_destination,
            command.conflict,
        ) {
            Ok(path) => path,
            Err(
                error @ (ArtifactCopyError::InvalidSource
                | ArtifactCopyError::InvalidDestination
                | ArtifactCopyError::Conflict),
            ) => {
                self.repository.abandon(&command.client_request_id)?;
                return Err(error);
            }
            Err(_) => return Err(ArtifactCopyError::OutcomeUnknown),
        };
        // Registration and claim removal are atomic. A failed registration leaves
        // the durable claim in place so a retry cannot duplicate or overwrite files.
        self.repository
            .record(&command, &relative_path)
            .map_err(|_| ArtifactCopyError::OutcomeUnknown)?;
        self.repository
            .existing(&command.client_request_id)?
            .ok_or(ArtifactCopyError::Storage)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ArtifactCopyError {
    #[error("artifact copy destination is invalid")]
    InvalidDestination,
    #[error("artifact copy destination already exists")]
    Conflict,
    #[error("artifact does not exist")]
    UnknownArtifact,
    #[error("project is not open")]
    UnknownProject,
    #[error("artifact source is invalid")]
    InvalidSource,
    #[error("artifact copy I/O failed")]
    Io,
    #[error("artifact copy storage failed")]
    Storage,
    #[error("artifact copy outcome is unknown; verify the destination before another copy")]
    OutcomeUnknown,
}

fn safe_relative(value: &str) -> bool {
    !value.is_empty()
        && !Path::new(value).is_absolute()
        && Path::new(value)
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::PathBuf;

    #[derive(Default)]
    struct Repository {
        events: RefCell<Vec<&'static str>>,
        existing: RefCell<Option<ArtifactCopyResult>>,
    }

    impl ArtifactCopyRepository for Repository {
        fn existing(&self, _: &str) -> Result<Option<ArtifactCopyResult>, ArtifactCopyError> {
            self.events.borrow_mut().push("existing");
            Ok(self.existing.borrow().clone())
        }
        fn project_root(&self, _: &str) -> Result<Option<PathBuf>, ArtifactCopyError> {
            self.events.borrow_mut().push("project");
            Ok(Some(PathBuf::from("project")))
        }
        fn artifact_digest(&self, _: &str) -> Result<Option<String>, ArtifactCopyError> {
            self.events.borrow_mut().push("artifact");
            Ok(Some("digest".to_string()))
        }
        fn begin(&self, _: &CopyArtifactCommand) -> Result<(), ArtifactCopyError> {
            self.events.borrow_mut().push("begin");
            Ok(())
        }
        fn abandon(&self, _: &str) -> Result<(), ArtifactCopyError> {
            self.events.borrow_mut().push("abandon");
            Ok(())
        }
        fn record(
            &self,
            command: &CopyArtifactCommand,
            relative_path: &str,
        ) -> Result<(), ArtifactCopyError> {
            self.events.borrow_mut().push("record");
            *self.existing.borrow_mut() = Some(ArtifactCopyResult {
                artifact_id: command.artifact_id.clone(),
                project_id: command.project_id.clone(),
                relative_path: relative_path.to_string(),
            });
            Ok(())
        }
    }

    struct Files<'a> {
        events: &'a RefCell<Vec<&'static str>>,
        fail: bool,
    }

    impl ArtifactCopyFilesystem for Files<'_> {
        fn canonical_project_root(&self, root: &Path) -> Result<PathBuf, ArtifactCopyError> {
            self.events.borrow_mut().push("canonicalize");
            Ok(root.to_owned())
        }
        fn copy_object(
            &self,
            _: &str,
            _: &Path,
            _: &str,
            _: ArtifactConflictStrategy,
        ) -> Result<String, ArtifactCopyError> {
            self.events.borrow_mut().push("copy");
            if self.fail {
                Err(ArtifactCopyError::Io)
            } else {
                Ok("memo (1).md".to_string())
            }
        }
    }

    fn command() -> CopyArtifactCommand {
        CopyArtifactCommand {
            client_request_id: "copy".to_string(),
            artifact_id: "artifact".to_string(),
            project_id: "project".to_string(),
            relative_destination: "memo.md".to_string(),
            conflict: ArtifactConflictStrategy::Rename,
            copied_at: 1,
        }
    }

    #[test]
    fn records_resolved_destination_only_after_successful_copy() {
        let repository = Repository::default();
        let files = Files {
            events: &repository.events,
            fail: false,
        };
        let result = ArtifactCopyService::new(&repository, &files)
            .copy(command())
            .unwrap();
        assert_eq!(result.relative_path, "memo (1).md");
        assert_eq!(
            *repository.events.borrow(),
            [
                "existing",
                "project",
                "canonicalize",
                "artifact",
                "begin",
                "copy",
                "record",
                "existing"
            ]
        );
    }

    #[test]
    fn failed_copy_does_not_record_success() {
        let repository = Repository::default();
        let files = Files {
            events: &repository.events,
            fail: true,
        };
        assert!(matches!(
            ArtifactCopyService::new(&repository, &files).copy(command()),
            Err(ArtifactCopyError::OutcomeUnknown)
        ));
        assert_eq!(
            *repository.events.borrow(),
            [
                "existing",
                "project",
                "canonicalize",
                "artifact",
                "begin",
                "copy"
            ]
        );
        assert!(repository.existing.borrow().is_none());
    }

    #[test]
    fn replay_returns_original_result_before_validating_changed_input() {
        let repository = Repository::default();
        let original = ArtifactCopyResult {
            artifact_id: "original".to_string(),
            project_id: "first-project".to_string(),
            relative_path: "memo.md".to_string(),
        };
        *repository.existing.borrow_mut() = Some(original.clone());
        let files = Files {
            events: &repository.events,
            fail: true,
        };
        let result = ArtifactCopyService::new(&repository, &files)
            .copy(CopyArtifactCommand {
                relative_destination: "../invalid".to_string(),
                ..command()
            })
            .unwrap();
        assert_eq!(result, original);
        assert_eq!(*repository.events.borrow(), ["existing"]);
    }

    #[test]
    fn invalid_destination_does_not_access_project_or_files() {
        let repository = Repository::default();
        let files = Files {
            events: &repository.events,
            fail: false,
        };
        assert!(matches!(
            ArtifactCopyService::new(&repository, &files).copy(CopyArtifactCommand {
                relative_destination: "../invalid".to_string(),
                ..command()
            }),
            Err(ArtifactCopyError::InvalidDestination)
        ));
        assert_eq!(*repository.events.borrow(), ["existing"]);
    }
}
