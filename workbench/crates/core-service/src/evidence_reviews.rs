//! Account-owned human evidence attestation; artifact/model metadata cannot create a review.
use super::*;
use catalyst_local_api::{EvidenceReviewOperation, EvidenceReviewResource};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::fs::{self, OpenOptions};
use std::path::Path;
use std::time::Duration;

impl LocalBackendCommandPort {
    pub(super) async fn execute_evidence_review(
        &self,
        thread_id: &str,
        artifact_id: &str,
        digest: &str,
        operation: EvidenceReviewOperation,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        if ![thread_id, artifact_id].iter().all(|id| {
            !id.is_empty()
                && id.len() <= 256
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        }) || digest.len() != 64
            || !digest
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        {
            return Err(invalid_request("Invalid evidence identity."));
        }
        let writing = matches!(operation, EvidenceReviewOperation::Write { .. });
        let access = if writing {
            self.require_owned_thread(thread_id)?
        } else {
            self.require_read_owner_access()?
        }
        .ok_or_else(unavailable)?;
        if !access
            .registry
            .verify_owner(RUNTIME_THREAD_OWNER_KIND, thread_id, &access.scope())
            .map_err(map_owner_registry_error)?
        {
            return Err(artifact_not_found());
        }
        self.ensure_read_epoch(access.epoch)?;
        // Reuse the authorized catalog, including foreign artifact-owner rejection and legacy binding.
        let ApiCommandResult::Artifacts(catalog) =
            Box::pin(self.execute_catalog_command(ApiCommand::ArtifactCatalog)).await?
        else {
            return Err(unavailable());
        };
        if !catalog.data.iter().any(|artifact| {
            artifact.id == artifact_id
                && artifact.digest == digest
                && artifact.provenance.thread_id == thread_id
                && artifact.completion_status == "complete"
        }) {
            return Err(artifact_not_found());
        }
        let root = access.registry.path().parent().ok_or_else(unavailable)?;
        let key = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(
                    access.owner.owner_namespace_id(),
                    thread_id,
                    artifact_id,
                    digest
                ))
                .map_err(|_| unavailable())?
            )
        );
        let path = root.join("evidence-reviews-v1.sqlite3");
        let result = if let Some(mut connection) = open_store(&path, writing)? {
            match operation {
                EvidenceReviewOperation::Read => {
                    read_review(&connection, &key, artifact_id, digest)?
                }
                EvidenceReviewOperation::Write {
                    request_id,
                    expected_revision,
                    reviewed,
                } => {
                    self.ensure_active_epoch(access.epoch)?;
                    write_review(
                        &mut connection,
                        &key,
                        artifact_id,
                        digest,
                        &request_id,
                        expected_revision,
                        reviewed,
                        owner_registry_time_ms().map_err(map_owner_registry_error)?,
                    )?
                }
            }
        } else {
            empty_review(artifact_id, digest)
        };
        self.ensure_read_epoch(access.epoch)?;
        Ok(ApiCommandResult::EvidenceReview(result))
    }
}

fn unavailable() -> ApiCommandError {
    ApiCommandError::stable(
        503,
        "evidence_review_unavailable",
        "The saved human review state is unavailable.",
        None,
    )
}
fn conflict() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "evidence_review_conflict",
        "The human review changed. Reload before changing it.",
        None,
    )
}
fn empty_review(artifact_id: &str, digest: &str) -> EvidenceReviewResource {
    EvidenceReviewResource {
        artifact_id: artifact_id.to_owned(),
        digest: digest.to_owned(),
        revision: 0,
        reviewed: false,
        updated_at: None,
    }
}
fn open_store(path: &Path, writing: bool) -> Result<Option<Connection>, ApiCommandError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
            return Err(unavailable());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !writing => return Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(path) {
                Ok(file) => file.sync_all().map_err(|_| unavailable())?,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(unavailable()),
            }
        }
        Err(_) => return Err(unavailable()),
    }
    let mode = if writing {
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let mut connection =
        Connection::open_with_flags(path, mode | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW)
            .map_err(|_| unavailable())?;
    connection
        .busy_timeout(Duration::from_secs(2))
        .map_err(|_| unavailable())?;
    if writing {
        let tx = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| unavailable())?;
        let version: u32 = tx
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|_| unavailable())?;
        match version {
            0 => tx.execute_batch("CREATE TABLE reviews (identity TEXT PRIMARY KEY, revision INTEGER NOT NULL, reviewed INTEGER NOT NULL CHECK(reviewed IN (0,1)), updated_at INTEGER NOT NULL) STRICT; CREATE TABLE receipts (identity TEXT NOT NULL, request_hash TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(identity,request_hash)) STRICT; PRAGMA user_version=1;").map_err(|_| unavailable())?,
            1 => {}, _ => return Err(unavailable()),
        }
        tx.commit().map_err(|_| unavailable())?;
    } else {
        let version: u32 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|_| unavailable())?;
        if version != 1 {
            return Err(unavailable());
        }
    }
    Ok(Some(connection))
}
fn read_review(
    connection: &Connection,
    key: &str,
    artifact_id: &str,
    digest: &str,
) -> Result<EvidenceReviewResource, ApiCommandError> {
    connection
        .query_row(
            "SELECT revision,reviewed,updated_at FROM reviews WHERE identity=?1",
            [key],
            |row| {
                Ok(EvidenceReviewResource {
                    artifact_id: artifact_id.to_owned(),
                    digest: digest.to_owned(),
                    revision: u64::try_from(row.get::<_, i64>(0)?)
                        .map_err(|_| rusqlite::Error::InvalidQuery)?,
                    reviewed: row.get(1)?,
                    updated_at: Some(row.get(2)?),
                })
            },
        )
        .optional()
        .map_err(|_| unavailable())
        .map(|value| value.unwrap_or_else(|| empty_review(artifact_id, digest)))
}
#[allow(clippy::too_many_arguments)]
fn write_review(
    connection: &mut Connection,
    key: &str,
    artifact_id: &str,
    digest: &str,
    request_id: &str,
    expected_revision: u64,
    reviewed: bool,
    now: i64,
) -> Result<EvidenceReviewResource, ApiCommandError> {
    if request_id.is_empty()
        || request_id.len() > 128
        || !request_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return Err(invalid_request("Invalid review request ID."));
    }
    let request_hash = format!("{:x}", Sha256::digest(request_id));
    let fingerprint = format!("{expected_revision}:{reviewed}");
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| unavailable())?;
    let receipt = tx
        .query_row(
            "SELECT fingerprint,result FROM receipts WHERE identity=?1 AND request_hash=?2",
            params![key, request_hash],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|_| unavailable())?;
    if let Some((previous, result)) = receipt {
        if previous != fingerprint {
            return Err(conflict());
        }
        let result: EvidenceReviewResource =
            serde_json::from_str(&result).map_err(|_| unavailable())?;
        if result.artifact_id != artifact_id || result.digest != digest {
            return Err(unavailable());
        }
        return Ok(result);
    }
    let current = read_review(&tx, key, artifact_id, digest)?;
    if current.revision != expected_revision {
        return Err(conflict());
    }
    let result = EvidenceReviewResource {
        revision: current.revision.checked_add(1).ok_or_else(unavailable)?,
        reviewed,
        updated_at: Some(now),
        ..current
    };
    tx.execute("INSERT INTO reviews VALUES (?1,?2,?3,?4) ON CONFLICT(identity) DO UPDATE SET revision=excluded.revision,reviewed=excluded.reviewed,updated_at=excluded.updated_at", params![key, i64::try_from(result.revision).map_err(|_| unavailable())?, reviewed, now]).map_err(|_| unavailable())?;
    tx.execute(
        "INSERT INTO receipts VALUES (?1,?2,?3,?4)",
        params![
            key,
            request_hash,
            fingerprint,
            serde_json::to_string(&result).map_err(|_| unavailable())?
        ],
    )
    .map_err(|_| unavailable())?;
    tx.commit().map_err(|_| unavailable())?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reviews_are_durable_replay_safe_and_bound_to_the_full_snapshot_identity() {
        let temp = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(temp.path())
            .unwrap()
            .join("reviews.sqlite3");
        assert!(open_store(&path, false).unwrap().is_none());
        assert!(!path.exists());
        let mut connection = open_store(&path, true).unwrap().unwrap();
        let first = write_review(
            &mut connection,
            "owner-a/thread/snapshot/hash",
            "snapshot",
            "a",
            "request-1",
            0,
            true,
            100,
        )
        .unwrap();
        assert_eq!(
            first,
            write_review(
                &mut connection,
                "owner-a/thread/snapshot/hash",
                "snapshot",
                "a",
                "request-1",
                0,
                true,
                200
            )
            .unwrap()
        );
        assert!(
            write_review(
                &mut connection,
                "owner-a/thread/snapshot/hash",
                "snapshot",
                "a",
                "request-1",
                0,
                false,
                200
            )
            .is_err()
        );
        assert!(
            write_review(
                &mut connection,
                "owner-a/thread/snapshot/hash",
                "snapshot",
                "a",
                "request-2",
                0,
                false,
                200
            )
            .is_err()
        );
        for other in [
            "owner-b/thread/snapshot/hash",
            "owner-a/other/snapshot/hash",
            "owner-a/thread/other/hash",
            "owner-a/thread/snapshot/new-hash",
        ] {
            assert!(
                !read_review(&connection, other, "snapshot", "a")
                    .unwrap()
                    .reviewed
            );
        }
        drop(connection);
        let connection = open_store(&path, false).unwrap().unwrap();
        assert_eq!(
            read_review(&connection, "owner-a/thread/snapshot/hash", "snapshot", "a").unwrap(),
            first
        );
        drop(connection);
        let mut connection = open_store(&path, true).unwrap().unwrap();
        let undone = write_review(
            &mut connection,
            "owner-a/thread/snapshot/hash",
            "snapshot",
            "a",
            "request-2",
            1,
            false,
            300,
        )
        .unwrap();
        assert_eq!(
            (undone.revision, undone.reviewed, undone.updated_at),
            (2, false, Some(300))
        );
        assert_eq!(
            first,
            write_review(
                &mut connection,
                "owner-a/thread/snapshot/hash",
                "snapshot",
                "a",
                "request-1",
                0,
                true,
                400
            )
            .unwrap()
        );
        assert_eq!(
            read_review(&connection, "owner-a/thread/snapshot/hash", "snapshot", "a").unwrap(),
            undone
        );
    }
    #[cfg(unix)]
    #[test]
    fn review_storage_rejects_symlinks_and_unknown_schema() {
        let temp = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(temp.path())
            .unwrap()
            .join("reviews.sqlite3");
        let connection = open_store(&path, true).unwrap().unwrap();
        connection.execute_batch("PRAGMA user_version=99").unwrap();
        drop(connection);
        assert!(open_store(&path, false).is_err());
        assert!(open_store(&path, true).is_err());
        let link = path.with_extension("link");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(open_store(&link, false).is_err());
        assert!(open_store(&link, true).is_err());
    }
}
