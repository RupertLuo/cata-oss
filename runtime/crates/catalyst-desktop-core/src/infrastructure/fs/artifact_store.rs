use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::application::artifact_service::{ArtifactServiceError, FinalizeArtifactCommand};
use crate::application::ports::artifact_store::ArtifactStore;
use crate::domain::artifacts::{
    Artifact, ArtifactCaptureKind, ArtifactCompletionStatus, ArtifactContent, ArtifactProvenance,
};

const ARTIFACT_SELECT: &str = "SELECT a.id, a.digest, a.name, o.size, a.mime_type, \
    a.provenance_json, a.created_at FROM artifacts a \
    JOIN artifact_objects o ON o.digest = a.digest";

#[derive(Clone, Debug, Deserialize, Serialize)]
struct StoredArtifactProvenance {
    #[serde(flatten)]
    provenance: ArtifactProvenance,
    #[serde(default)]
    source_relative_path: Option<String>,
    #[serde(default)]
    capture_kind: ArtifactCaptureKind,
    #[serde(default)]
    completion_status: ArtifactCompletionStatus,
    #[serde(default)]
    finalized_at: Option<i64>,
}

pub struct FilesystemArtifactStore<'a> {
    root: PathBuf,
    connection: &'a Connection,
}

impl<'a> FilesystemArtifactStore<'a> {
    pub fn new(root: PathBuf, connection: &'a Connection) -> Result<Self, ArtifactServiceError> {
        fs::create_dir_all(root.join("staging")).map_err(storage)?;
        fs::create_dir_all(root.join("objects")).map_err(storage)?;
        let root = fs::canonicalize(root).map_err(storage)?;
        Ok(Self { root, connection })
    }

    fn staged_path(
        &self,
        run_id: &str,
        relative_name: &str,
    ) -> Result<PathBuf, ArtifactServiceError> {
        if !safe_segment(run_id) || !safe_relative(relative_name) {
            return Err(ArtifactServiceError::InvalidPath);
        }
        Ok(self.root.join("staging").join(run_id).join(relative_name))
    }

    fn read_artifact(
        &self,
        client_request_id: &str,
    ) -> Result<Option<Artifact>, ArtifactServiceError> {
        self.connection
            .query_row(
                &format!("{ARTIFACT_SELECT} WHERE a.client_request_id = ?1"),
                [client_request_id],
                |row| artifact_row(&self.root, row),
            )
            .optional()
            .map_err(|_| ArtifactServiceError::Storage)
    }

    pub fn content(
        &self,
        artifact_id: &str,
        max_bytes: usize,
    ) -> Result<Option<ArtifactContent>, ArtifactServiceError> {
        let artifact = self
            .connection
            .query_row(
                &format!("{ARTIFACT_SELECT} WHERE a.id = ?1"),
                [artifact_id],
                |row| artifact_row(&self.root, row),
            )
            .optional()
            .map_err(|_| ArtifactServiceError::Storage)?;
        let Some(artifact) = artifact else {
            return Ok(None);
        };
        if artifact.size > max_bytes as u64 {
            return Err(ArtifactServiceError::TooLarge);
        }
        let object = self.root.join("objects").join(&artifact.digest);
        let metadata = fs::symlink_metadata(&object).map_err(storage)?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(ArtifactServiceError::InvalidPath);
        }
        let bytes = fs::read(&object).map_err(storage)?;
        if bytes.len() > max_bytes {
            return Err(ArtifactServiceError::TooLarge);
        }
        if hex_digest(&bytes) != artifact.digest {
            return Err(ArtifactServiceError::DigestMismatch);
        }
        Ok(Some(ArtifactContent { artifact, bytes }))
    }
}

impl ArtifactStore for FilesystemArtifactStore<'_> {
    fn stage_bytes(
        &self,
        run_id: &str,
        relative_name: &str,
        bytes: &[u8],
    ) -> Result<(), ArtifactServiceError> {
        let path = self.staged_path(run_id, relative_name)?;
        let parent = path.parent().ok_or(ArtifactServiceError::InvalidPath)?;
        fs::create_dir_all(parent).map_err(storage)?;
        let canonical_parent = fs::canonicalize(parent).map_err(storage)?;
        if !canonical_parent.starts_with(self.root.join("staging")) {
            return Err(ArtifactServiceError::InvalidPath);
        }
        let temporary = path.with_extension(format!("{}.partial", std::process::id()));
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)
            .map_err(storage)?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(storage)?;
        fs::rename(&temporary, &path).map_err(storage)
    }

    fn finalize(
        &self,
        command: &FinalizeArtifactCommand,
    ) -> Result<Artifact, ArtifactServiceError> {
        if let Some(existing) = self.read_artifact(&command.client_request_id)? {
            self.ensure_materialized(&existing)?;
            return Ok(existing);
        }
        if command.client_request_id.trim().is_empty()
            || command.mime_type.trim().is_empty()
            || !safe_relative(&command.source_relative_path)
        {
            return Err(ArtifactServiceError::InvalidMetadata);
        }
        let staged = self.staged_path(&command.run_id, &command.relative_name)?;
        let metadata =
            fs::symlink_metadata(&staged).map_err(|_| ArtifactServiceError::MissingStagingInput)?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(ArtifactServiceError::InvalidPath);
        }
        let bytes = fs::read(&staged).map_err(storage)?;
        let digest = hex_digest(&bytes);
        let object = self.root.join("objects").join(&digest);
        if !object.exists() {
            let temporary = self
                .root
                .join("objects")
                .join(format!(".{digest}.partial-{}", std::process::id()));
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temporary)
                .map_err(storage)?;
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(storage)?;
            fs::rename(&temporary, &object).map_err(storage)?;
            let mut permissions = fs::metadata(&object).map_err(storage)?.permissions();
            permissions.set_readonly(true);
            fs::set_permissions(&object, permissions).map_err(storage)?;
        }
        let id = hex_digest(command.client_request_id.as_bytes());
        let materialized_path =
            materialized_path(&self.root, &id, &command.provenance, &command.relative_name);
        write_materialized(&materialized_path, &bytes)?;
        let provenance = serde_json::to_string(&StoredArtifactProvenance {
            provenance: command.provenance.clone(),
            source_relative_path: Some(command.source_relative_path.clone()),
            capture_kind: command.capture_kind,
            completion_status: command.completion_status,
            finalized_at: Some(command.finalized_at),
        })
        .map_err(|_| ArtifactServiceError::InvalidMetadata)?;
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|_| ArtifactServiceError::Storage)?;
        transaction.execute(
            "INSERT INTO artifact_objects(digest, size, ref_count) VALUES (?1, ?2, 1) ON CONFLICT(digest) DO UPDATE SET ref_count = ref_count + 1",
            params![digest, bytes.len() as i64],
        ).map_err(|_| ArtifactServiceError::Storage)?;
        transaction.execute(
            "INSERT INTO artifacts(id, client_request_id, digest, name, mime_type, provenance_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, command.client_request_id, digest, command.relative_name, command.mime_type, provenance, command.created_at],
        ).map_err(|_| ArtifactServiceError::Storage)?;
        transaction
            .commit()
            .map_err(|_| ArtifactServiceError::Storage)?;
        fs::remove_file(&staged).map_err(storage)?;
        if let Some(parent) = staged.parent() {
            let _ = fs::remove_dir_all(parent);
        }
        self.read_artifact(&command.client_request_id)?
            .ok_or(ArtifactServiceError::Storage)
    }

    fn list(&self) -> Result<Vec<Artifact>, ArtifactServiceError> {
        let mut statement = self
            .connection
            .prepare(&format!(
                "{ARTIFACT_SELECT} ORDER BY a.created_at DESC, a.id"
            ))
            .map_err(|_| ArtifactServiceError::Storage)?;
        statement
            .query_map([], |row| artifact_row(&self.root, row))
            .map_err(|_| ArtifactServiceError::Storage)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ArtifactServiceError::Storage)
            .and_then(|artifacts| {
                for artifact in &artifacts {
                    self.ensure_materialized(artifact)?;
                }
                Ok(artifacts)
            })
    }

    fn delete(&self, artifact_id: &str) -> Result<(), ArtifactServiceError> {
        let artifact = self
            .list()?
            .into_iter()
            .find(|artifact| artifact.id == artifact_id);
        let Some(artifact) = artifact else {
            return Ok(());
        };
        let digest = artifact.digest.clone();
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|_| ArtifactServiceError::Storage)?;
        transaction
            .execute("DELETE FROM artifacts WHERE id = ?1", [artifact_id])
            .map_err(|_| ArtifactServiceError::Storage)?;
        let ref_count: i64 = transaction
            .query_row(
                "SELECT ref_count FROM artifact_objects WHERE digest = ?1",
                [&digest],
                |row| row.get(0),
            )
            .map_err(|_| ArtifactServiceError::Storage)?;
        let remains = ref_count > 1;
        if remains {
            transaction
                .execute(
                    "UPDATE artifact_objects SET ref_count = ref_count - 1 WHERE digest = ?1",
                    [&digest],
                )
                .map_err(|_| ArtifactServiceError::Storage)?;
        } else {
            transaction
                .execute("DELETE FROM artifact_objects WHERE digest = ?1", [&digest])
                .map_err(|_| ArtifactServiceError::Storage)?;
        }
        transaction
            .commit()
            .map_err(|_| ArtifactServiceError::Storage)?;
        if !remains {
            let object = self.root.join("objects").join(digest);
            if object.exists() {
                make_writable_for_delete(&object)?;
                fs::remove_file(object).map_err(storage)?;
            }
        }
        if let Some(parent) = artifact.materialized_path.parent()
            && parent.exists()
        {
            fs::remove_dir_all(parent).map_err(storage)?;
        }
        Ok(())
    }

    fn cleanup_staging(&self, active_run_ids: &[String]) -> Result<(), ArtifactServiceError> {
        let active = active_run_ids.iter().collect::<BTreeSet<_>>();
        for entry in fs::read_dir(self.root.join("staging")).map_err(storage)? {
            let entry = entry.map_err(storage)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if active.contains(&name) {
                continue;
            }
            if entry.file_type().map_err(storage)?.is_symlink() {
                return Err(ArtifactServiceError::InvalidPath);
            }
            fs::remove_dir_all(entry.path()).map_err(storage)?;
        }
        Ok(())
    }
}

impl FilesystemArtifactStore<'_> {
    fn ensure_materialized(&self, artifact: &Artifact) -> Result<(), ArtifactServiceError> {
        if artifact.materialized_path.exists() {
            let metadata = fs::symlink_metadata(&artifact.materialized_path).map_err(storage)?;
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err(ArtifactServiceError::InvalidPath);
            }
            return Ok(());
        }
        let object = self.root.join("objects").join(&artifact.digest);
        let metadata = fs::symlink_metadata(&object).map_err(storage)?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(ArtifactServiceError::InvalidPath);
        }
        let bytes = fs::read(object).map_err(storage)?;
        if hex_digest(&bytes) != artifact.digest {
            return Err(ArtifactServiceError::DigestMismatch);
        }
        write_materialized(&artifact.materialized_path, &bytes)
    }
}

fn artifact_row(root: &Path, row: &rusqlite::Row<'_>) -> rusqlite::Result<Artifact> {
    let provenance_json: String = row.get(5)?;
    let stored: StoredArtifactProvenance =
        serde_json::from_str(&provenance_json).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                5,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?;
    let id: String = row.get(0)?;
    let name: String = row.get(2)?;
    if !safe_relative(&name) {
        return Err(rusqlite::Error::FromSqlConversionFailure(
            2,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "artifact name is not a safe relative path",
            )),
        ));
    }
    let source_relative_path = stored.source_relative_path.unwrap_or_else(|| name.clone());
    if !safe_relative(&source_relative_path) {
        return Err(invalid_artifact_column(
            5,
            "artifact source path is not a safe relative path",
        ));
    }
    let created_at: i64 = row.get(6)?;
    let finalized_at = stored.finalized_at.unwrap_or(created_at);
    Ok(Artifact {
        materialized_path: materialized_path(root, &id, &stored.provenance, &name),
        id,
        digest: row.get(1)?,
        name,
        size: row.get::<_, i64>(3)? as u64,
        mime_type: row.get(4)?,
        source_relative_path,
        capture_kind: stored.capture_kind,
        completion_status: stored.completion_status,
        provenance: stored.provenance,
        created_at,
        finalized_at,
    })
}

fn invalid_artifact_column(index: usize, message: &'static str) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        index,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            message,
        )),
    )
}

fn materialized_path(
    root: &Path,
    artifact_id: &str,
    provenance: &ArtifactProvenance,
    relative_name: &str,
) -> PathBuf {
    root.join("conversations")
        .join(storage_segment(&provenance.thread_id))
        .join(storage_segment(&provenance.turn_id))
        .join(storage_segment(artifact_id))
        .join(relative_name)
}

fn storage_segment(value: &str) -> String {
    if safe_segment(value) {
        value.to_string()
    } else {
        hex_digest(value.as_bytes())
    }
}

fn write_materialized(path: &Path, bytes: &[u8]) -> Result<(), ArtifactServiceError> {
    let parent = path.parent().ok_or(ArtifactServiceError::InvalidPath)?;
    fs::create_dir_all(parent).map_err(storage)?;
    let temporary = parent.join(format!(".artifact-{}.partial", std::process::id()));
    if temporary.exists() {
        fs::remove_file(&temporary).map_err(storage)?;
    }
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .map_err(storage)?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(storage)?;
    fs::rename(temporary, path).map_err(storage)
}

fn safe_segment(value: &str) -> bool {
    !value.is_empty()
        && Path::new(value).components().count() == 1
        && matches!(
            Path::new(value).components().next(),
            Some(Component::Normal(_))
        )
}

fn safe_relative(value: &str) -> bool {
    !value.is_empty()
        && !Path::new(value).is_absolute()
        && Path::new(value)
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

fn hex_digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn storage(_: std::io::Error) -> ArtifactServiceError {
    ArtifactServiceError::Storage
}

#[cfg(windows)]
#[allow(clippy::permissions_set_readonly_false)]
fn make_writable_for_delete(path: &Path) -> Result<(), ArtifactServiceError> {
    let mut permissions = fs::metadata(path).map_err(storage)?.permissions();
    permissions.set_readonly(false);
    fs::set_permissions(path, permissions).map_err(storage)
}

#[cfg(unix)]
fn make_writable_for_delete(path: &Path) -> Result<(), ArtifactServiceError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(storage)
}
