use std::fs;
use std::path::{Path, PathBuf};

use catalyst_meeting::{MeetingError, MeetingId, MeetingLifecycle, MeetingRecord};

use super::{MeetingJobError, MeetingJobSupervisor};

struct StagedDirectory {
    original: PathBuf,
    staged: PathBuf,
    remove_empty_parent: bool,
}

impl MeetingJobSupervisor {
    pub async fn permanently_delete(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<catalyst_meeting::MeetingDetail, MeetingJobError> {
        let (thread_id, workspace, record, record_staging, meeting_root) = {
            let service = self.inner.service.lock().await;
            let detail = service.detail(account_id, meeting_id)?;
            if detail.meeting.lifecycle != MeetingLifecycle::Trashed {
                return Err(MeetingError::InvalidTransition.into());
            }
            if detail.active_job.is_some() {
                return Err(MeetingError::ActiveJob.into());
            }
            (
                detail.meeting.thread_id,
                detail.meeting.workspace_path,
                service.record_directory(meeting_id),
                service.record_delete_directory(meeting_id),
                service.root().to_path_buf(),
            )
        };
        let record = prepare_record_staging(&meeting_root, record, record_staging)?;
        let workspace = match workspace {
            Some(workspace) => match prepare_workspace_staging(
                self.inner.workspace_store.root(),
                workspace,
                meeting_id,
            ) {
                Ok(staged) => staged,
                Err(error) => {
                    if let Some(record) = &record {
                        restore_after_failed_delete(record, meeting_id, "record");
                    }
                    return Err(error);
                }
            },
            None => None,
        };
        let deleted = match self
            .inner
            .service
            .lock()
            .await
            .permanently_delete(account_id, meeting_id)
        {
            Ok(detail) => detail,
            Err(error) => {
                if let Some(record) = &record {
                    restore_after_failed_delete(record, meeting_id, "record");
                }
                if let Some(workspace) = &workspace {
                    restore_after_failed_delete(workspace, meeting_id, "workspace");
                }
                return Err(error.into());
            }
        };
        if let Some(thread_id) = thread_id
            && let Err(error) = self.inner.conversation.delete_thread(thread_id).await
        {
            tracing::warn!(
                meeting_id = meeting_id.as_str(),
                internal_error = ?error,
                "meeting thread cleanup failed after permanent delete",
            );
        }
        if let Some(record) = record {
            cleanup_after_success(&record, meeting_id, "record");
        }
        if let Some(workspace) = workspace {
            cleanup_after_success(&workspace, meeting_id, "workspace");
        }
        Ok(deleted)
    }

    pub async fn recover_deletions(&self) -> Result<(), MeetingJobError> {
        self.recover_record_deletions().await?;
        self.recover_workspace_deletions().await
    }

    async fn recover_record_deletions(&self) -> Result<(), MeetingJobError> {
        let root = self.inner.service.lock().await.root().join(".delete");
        for entry in fs::read_dir(root)? {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    tracing::warn!(
                        internal_error = ?error,
                        "meeting delete recovery could not read a record staging entry",
                    );
                    continue;
                }
            };
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name == "sources" {
                continue;
            }
            let Ok(meeting_id) = MeetingId::parse(&name) else {
                tracing::warn!(
                    staging_name = name,
                    "meeting delete recovery left an unknown record staging entry",
                );
                continue;
            };
            if let Err(error) = self
                .recover_record_deletion(&meeting_id, &entry.path())
                .await
            {
                tracing::warn!(
                    meeting_id = meeting_id.as_str(),
                    internal_error = ?error,
                    "meeting delete recovery isolated an invalid record staging entry",
                );
            }
        }
        Ok(())
    }

    async fn recover_record_deletion(
        &self,
        meeting_id: &MeetingId,
        staging_root: &Path,
    ) -> Result<(), MeetingJobError> {
        require_regular_directory(staging_root)?;
        let (meeting, original, staged) = {
            let service = self.inner.service.lock().await;
            (
                service.meeting_by_id(meeting_id)?,
                service.record_directory(meeting_id),
                service.record_delete_directory(meeting_id),
            )
        };
        if staged.parent() != Some(staging_root) {
            return Err(MeetingError::InvalidRecord.into());
        }
        match meeting {
            Some(_) => restore_staging_if_needed(&staged, &original)?,
            None => remove_staging_if_present(staging_root)?,
        }
        let _ = fs::remove_dir(staging_root);
        Ok(())
    }

    async fn recover_workspace_deletions(&self) -> Result<(), MeetingJobError> {
        let Some(root) = existing_regular_root(self.inner.workspace_store.root())? else {
            return Ok(());
        };
        let staging_root = root.join(".meeting-delete");
        let Some(staging_root) = existing_regular_root(&staging_root)? else {
            return Ok(());
        };
        for entry in fs::read_dir(&staging_root)? {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    tracing::warn!(
                        internal_error = ?error,
                        "meeting delete recovery could not read a workspace staging entry",
                    );
                    continue;
                }
            };
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Ok(meeting_id) = MeetingId::parse(&name) else {
                tracing::warn!(
                    staging_name = name,
                    "meeting delete recovery left an unknown workspace staging entry",
                );
                continue;
            };
            if let Err(error) = self
                .recover_workspace_deletion(&root, &meeting_id, &entry.path())
                .await
            {
                tracing::warn!(
                    meeting_id = meeting_id.as_str(),
                    internal_error = ?error,
                    "meeting delete recovery isolated an invalid workspace staging entry",
                );
            }
        }
        Ok(())
    }

    async fn recover_workspace_deletion(
        &self,
        workspace_root: &Path,
        meeting_id: &MeetingId,
        staged: &Path,
    ) -> Result<(), MeetingJobError> {
        require_regular_directory(staged)?;
        let meeting = self.inner.service.lock().await.meeting_by_id(meeting_id)?;
        match meeting {
            Some(meeting) => {
                let original = trusted_workspace(&meeting, workspace_root)?;
                restore_staging_if_needed(staged, &original)?;
            }
            None => remove_staging_if_present(staged)?,
        }
        Ok(())
    }
}

fn prepare_record_staging(
    meeting_root: &Path,
    original: PathBuf,
    staged: PathBuf,
) -> Result<Option<StagedDirectory>, MeetingJobError> {
    let staging_root = staged.parent().ok_or(MeetingError::InvalidRecord)?;
    match fs::symlink_metadata(staging_root) {
        Ok(_) => return Err(MeetingError::InvalidRecord.into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let root = canonical_regular_root(meeting_root)?;
    let original = match existing_regular_root(&original)? {
        Some(original) => {
            if original == root || !original.starts_with(&root) {
                return Err(MeetingError::InvalidRecord.into());
            }
            original
        }
        None => return Ok(None),
    };
    prepare_staging(original, staged, Some(&root), true)
}

fn prepare_workspace_staging(
    workspace_root: &Path,
    original: PathBuf,
    meeting_id: &MeetingId,
) -> Result<Option<StagedDirectory>, MeetingJobError> {
    let root = canonical_regular_root(workspace_root)?;
    let original = canonical_controlled_directory(&original, &root)?;
    prepare_staging(
        original,
        root.join(".meeting-delete").join(meeting_id.as_str()),
        Some(&root),
        false,
    )
}

fn prepare_staging(
    original: PathBuf,
    staged: PathBuf,
    controlled_root: Option<&Path>,
    remove_empty_parent: bool,
) -> Result<Option<StagedDirectory>, MeetingJobError> {
    let Some(original) = existing_regular_root(&original)? else {
        return Ok(None);
    };
    if let Some(root) = controlled_root
        && (original == root || !original.starts_with(root))
    {
        return Err(MeetingError::InvalidRecord.into());
    }
    match fs::symlink_metadata(&staged) {
        Ok(_) => return Err(MeetingError::InvalidRecord.into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let staging_parent = staged
        .parent()
        .ok_or(MeetingError::InvalidRecord)?
        .to_path_buf();
    fs::create_dir_all(&staging_parent)?;
    require_regular_directory(&staging_parent)?;
    fs::rename(&original, &staged)?;
    let directory = StagedDirectory {
        original,
        staged,
        remove_empty_parent,
    };
    let sync_result = sync_directory(
        directory
            .original
            .parent()
            .ok_or(MeetingError::InvalidRecord)?,
    )
    .and_then(|()| sync_directory(&staging_parent));
    if let Err(error) = sync_result {
        if let Err(rollback_error) =
            restore_staging_if_needed(&directory.staged, &directory.original)
        {
            tracing::warn!(
                internal_error = ?rollback_error,
                "meeting delete staging sync failed and rollback also failed",
            );
        } else {
            remove_empty_staging_parent(&directory);
        }
        return Err(error);
    }
    Ok(Some(directory))
}

fn trusted_workspace(
    meeting: &MeetingRecord,
    workspace_root: &Path,
) -> Result<PathBuf, MeetingJobError> {
    let workspace = meeting
        .workspace_path
        .as_ref()
        .ok_or(MeetingError::InvalidRecord)?;
    match fs::symlink_metadata(workspace) {
        Ok(_) => canonical_controlled_directory(workspace, workspace_root),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = workspace.parent().ok_or(MeetingError::InvalidRecord)?;
            require_regular_directory(parent)?;
            let parent = fs::canonicalize(parent)?;
            if parent != workspace_root && !parent.starts_with(workspace_root) {
                return Err(MeetingError::InvalidRecord.into());
            }
            let name = workspace.file_name().ok_or(MeetingError::InvalidRecord)?;
            let destination = parent.join(name);
            if destination == workspace_root || !destination.starts_with(workspace_root) {
                return Err(MeetingError::InvalidRecord.into());
            }
            Ok(destination)
        }
        Err(error) => Err(error.into()),
    }
}

fn canonical_controlled_directory(path: &Path, root: &Path) -> Result<PathBuf, MeetingJobError> {
    require_regular_directory(path)?;
    let canonical = fs::canonicalize(path)?;
    if canonical == root || !canonical.starts_with(root) {
        return Err(MeetingError::InvalidRecord.into());
    }
    Ok(canonical)
}

fn canonical_regular_root(path: &Path) -> Result<PathBuf, MeetingJobError> {
    require_regular_directory(path)?;
    Ok(fs::canonicalize(path)?)
}

fn existing_regular_root(path: &Path) -> Result<Option<PathBuf>, MeetingJobError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.file_type().is_symlink() && metadata.is_dir() => {
            Ok(Some(fs::canonicalize(path)?))
        }
        Ok(_) => Err(MeetingError::InvalidRecord.into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn require_regular_directory(path: &Path) -> Result<(), MeetingJobError> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(MeetingError::InvalidRecord.into());
    }
    Ok(())
}

fn restore_staging_if_needed(staged: &Path, original: &Path) -> Result<(), MeetingJobError> {
    let Some(staged) = existing_regular_root(staged)? else {
        return Ok(());
    };
    if fs::symlink_metadata(original).is_ok() {
        return Err(MeetingError::InvalidRecord.into());
    }
    let original_parent = original.parent().ok_or(MeetingError::InvalidRecord)?;
    fs::create_dir_all(original_parent)?;
    require_regular_directory(original_parent)?;
    fs::rename(&staged, original)?;
    sync_directory(original_parent)?;
    sync_directory(staged.parent().ok_or(MeetingError::InvalidRecord)?)?;
    Ok(())
}

fn remove_staging_if_present(path: &Path) -> Result<(), MeetingJobError> {
    let Some(path) = existing_regular_root(path)? else {
        return Ok(());
    };
    let parent = path.parent().ok_or(MeetingError::InvalidRecord)?;
    fs::remove_dir_all(&path)?;
    sync_directory(parent)?;
    Ok(())
}

fn restore_after_failed_delete(
    directory: &StagedDirectory,
    meeting_id: &MeetingId,
    kind: &'static str,
) {
    if let Err(error) = restore_staging_if_needed(&directory.staged, &directory.original) {
        tracing::warn!(
            meeting_id = meeting_id.as_str(),
            staging_kind = kind,
            internal_error = ?error,
            "meeting delete rollback could not restore staged directory",
        );
    } else {
        remove_empty_staging_parent(directory);
    }
}

fn cleanup_after_success(directory: &StagedDirectory, meeting_id: &MeetingId, kind: &'static str) {
    if let Err(error) = remove_staging_if_present(&directory.staged) {
        tracing::warn!(
            meeting_id = meeting_id.as_str(),
            staging_kind = kind,
            internal_error = ?error,
            "meeting delete tail cleanup left staging for startup recovery",
        );
    } else {
        remove_empty_staging_parent(directory);
    }
}

fn remove_empty_staging_parent(directory: &StagedDirectory) {
    if directory.remove_empty_parent
        && let Some(parent) = directory.staged.parent()
    {
        let _ = fs::remove_dir(parent);
    }
}

fn sync_directory(path: &Path) -> Result<(), MeetingJobError> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
