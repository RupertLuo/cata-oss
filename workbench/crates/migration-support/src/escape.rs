//! Recovery primitives for local data that cannot be opened.
//!
//! The normal open path records an unavailable store without mutation. Only an explicitly approved
//! recovery moves the complete unreadable artifacts into
//! `<data_root>/.quarantined-data/<domain>-<timestamp>/` and retries the open once. This lets the
//! desktop continue when the module is optional while preserving the original customer data.
//!
//! Quarantined data lives outside `.schema-backups/` on purpose: backup rotation
//! ([`crate::backup::cleanup_old_backups`]) must never delete the only copy of customer data.

use std::path::{Path, PathBuf};
use std::{collections::HashSet, fs};

use chrono::Utc;

use crate::MigrationError;
use crate::manifest::{self, DatabaseState};

/// Directory name holding quarantined customer data, relative to the data root.
const QUARANTINE_DIR: &str = ".quarantined-data";

/// Where a store's unreadable data was moved so the customer can retrieve it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuarantinedStore {
    pub domain: String,
    pub path: PathBuf,
}

/// Return the quarantine root for a data root.
pub fn quarantine_root(data_root: &Path) -> PathBuf {
    data_root.join(QUARANTINE_DIR)
}

/// Opens a store, and when the first attempt fails moves `artifacts` aside and retries once.
///
/// `artifacts` are the paths the store owns (a database file plus its `-wal`/`-shm` siblings, a
/// JSON file, or a whole store directory). Paths that do not exist are ignored. Nothing is
/// deleted: artifacts are renamed into the quarantine directory, which is reported back so the
/// caller can tell the customer where the original data went.
///
/// The second attempt's error is returned when quarantine cannot make the store openable, so
/// callers still decide how to degrade.
pub fn open_or_quarantine<T, E: std::fmt::Display>(
    data_root: &Path,
    domain: &str,
    artifacts: &[PathBuf],
    open: impl FnMut() -> Result<T, E>,
) -> Result<(T, Option<QuarantinedStore>), E> {
    open_or_quarantine_if(data_root, domain, artifacts, open, |_| true)
}

/// Approved recovery still excludes failures that cannot be repaired by a fresh store.
pub fn open_or_quarantine_if<T, E: std::fmt::Display>(
    data_root: &Path,
    domain: &str,
    artifacts: &[PathBuf],
    mut open: impl FnMut() -> Result<T, E>,
    should_quarantine: impl FnOnce(&E) -> bool,
) -> Result<(T, Option<QuarantinedStore>), E> {
    let first = match open() {
        Ok(value) => return Ok((value, None)),
        Err(error) => error,
    };
    if !should_quarantine(&first) {
        return Err(first);
    }
    let quarantined = quarantine_for_retry(data_root, domain, artifacts, &first).ok_or(first)?;
    match open() {
        Ok(value) => Ok((value, Some(quarantined))),
        Err(error) => {
            try_record_quarantined_unavailable(data_root, &quarantined);
            Err(error)
        }
    }
}

/// [`open_or_quarantine`] for stores whose open is asynchronous.
pub async fn open_or_quarantine_async<T, E, F, Fut>(
    data_root: &Path,
    domain: &str,
    artifacts: &[PathBuf],
    open: F,
) -> Result<(T, Option<QuarantinedStore>), E>
where
    E: std::fmt::Display,
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, E>>,
{
    open_or_quarantine_async_if(data_root, domain, artifacts, open, |_| true).await
}

/// Asynchronous recovery with explicit error eligibility.
pub async fn open_or_quarantine_async_if<T, E, F, Fut>(
    data_root: &Path,
    domain: &str,
    artifacts: &[PathBuf],
    mut open: F,
    should_quarantine: impl FnOnce(&E) -> bool,
) -> Result<(T, Option<QuarantinedStore>), E>
where
    E: std::fmt::Display,
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, E>>,
{
    let first = match open().await {
        Ok(value) => return Ok((value, None)),
        Err(error) => error,
    };
    if !should_quarantine(&first) {
        return Err(first);
    }
    let quarantined = quarantine_for_retry(data_root, domain, artifacts, &first).ok_or(first)?;
    match open().await {
        Ok(value) => Ok((value, Some(quarantined))),
        Err(error) => {
            try_record_quarantined_unavailable(data_root, &quarantined);
            Err(error)
        }
    }
}

/// Move `artifacts` aside so a second open attempt can succeed, reporting what was quarantined.
fn quarantine_for_retry(
    data_root: &Path,
    domain: &str,
    artifacts: &[PathBuf],
    first: &dyn std::fmt::Display,
) -> Option<QuarantinedStore> {
    let Some(path) = quarantine_artifacts(data_root, domain, artifacts) else {
        tracing::error!(
            code = "local_store_quarantine_unavailable",
            domain,
            internal_error = %first,
            "local data could not be opened and could not be moved aside",
        );
        return None;
    };
    tracing::warn!(
        code = "local_store_quarantined",
        domain,
        quarantine_path = %path.display(),
        internal_error = %first,
        "local data could not be opened and was moved aside so startup can continue",
    );
    Some(QuarantinedStore {
        domain: domain.to_owned(),
        path,
    })
}

/// Move every existing artifact into a fresh quarantine directory.
///
/// Returns `None` when the domain/path boundary cannot be proven, there is nothing to move, or the
/// complete recovery unit cannot be moved. A failed multi-file move is rolled back before return.
fn quarantine_artifacts(data_root: &Path, domain: &str, artifacts: &[PathBuf]) -> Option<PathBuf> {
    if domain.is_empty()
        || !domain
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return None;
    }
    let data_root_metadata = data_root.symlink_metadata().ok()?;
    if !data_root_metadata.is_dir() || data_root_metadata.file_type().is_symlink() {
        return None;
    }
    let canonical_data_root = data_root.canonicalize().ok()?;
    let mut names = HashSet::new();
    let mut present = Vec::new();
    for artifact in artifacts {
        let metadata = match artifact.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        if metadata.file_type().is_symlink() {
            return None;
        }
        let parent = artifact.parent()?;
        let canonical_parent = parent.canonicalize().ok()?;
        let name = artifact.file_name()?;
        if !canonical_parent.starts_with(&canonical_data_root) || !names.insert(name.to_os_string())
        {
            return None;
        }
        present.push(artifact);
    }
    if present.is_empty() {
        return None;
    }

    let quarantine_root = quarantine_root(data_root);
    if let Err(error) = fs::create_dir_all(&quarantine_root) {
        tracing::warn!(
            domain,
            path = %quarantine_root.display(),
            error = %error,
            "quarantine root could not be created",
        );
        return None;
    }
    let quarantine_metadata = quarantine_root.symlink_metadata().ok()?;
    if !quarantine_metadata.is_dir() || quarantine_metadata.file_type().is_symlink() {
        return None;
    }
    let canonical_quarantine_root = quarantine_root.canonicalize().ok()?;
    if canonical_quarantine_root.parent() != Some(canonical_data_root.as_path()) {
        return None;
    }

    let timestamp = Utc::now().format("%Y-%m-%dT%H_%M_%S_%6fZ");
    let mut directory = None;
    for attempt in 0..100 {
        let suffix = if attempt == 0 {
            String::new()
        } else {
            format!("-{attempt}")
        };
        let candidate = quarantine_root.join(format!("{domain}-{timestamp}{suffix}"));
        match fs::create_dir(&candidate) {
            Ok(()) => {
                directory = Some(candidate);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                tracing::warn!(
                    domain,
                    path = %candidate.display(),
                    error = %error,
                    "quarantine directory could not be created",
                );
                return None;
            }
        }
    }
    let directory = directory?;
    let mut moved = Vec::new();
    for artifact in present {
        let name = artifact.file_name().expect("validated artifact name");
        let destination = directory.join(name);
        // Rename keeps the move atomic and never copies customer data; the quarantine directory is
        // inside the same data root, so it is on the same filesystem.
        match fs::rename(artifact, &destination) {
            Ok(()) => moved.push((artifact, destination)),
            Err(error) => {
                tracing::warn!(
                    domain,
                    artifact = %artifact.display(),
                    error = %error,
                    "artifact could not be moved into quarantine; rolling back the recovery unit",
                );
                for (source, moved_path) in moved.into_iter().rev() {
                    if let Err(rollback_error) = fs::rename(&moved_path, source) {
                        tracing::error!(
                            domain,
                            source = %source.display(),
                            quarantine_path = %moved_path.display(),
                            error = %rollback_error,
                            "quarantine rollback failed; manual recovery is required",
                        );
                    }
                }
                let _ = fs::remove_dir(&directory);
                return None;
            }
        }
    }
    Some(directory)
}

/// Record quarantined stores in the schema manifest so the data health panel can show the path.
///
/// The manifest is advisory: failures are logged and never block startup.
pub fn try_record_quarantine(data_root: &Path, quarantined: &[QuarantinedStore]) {
    if quarantined.is_empty() {
        return;
    }
    let result = (|| -> Result<(), MigrationError> {
        manifest::update_manifest(data_root, env!("CARGO_PKG_VERSION"), |manifest| {
            for store in quarantined {
                manifest.set_database(
                    store.domain.clone(),
                    0,
                    DatabaseState::Rebuilt,
                    Some(format!(
                        "数据无法读取，原数据已完整保留在 {}",
                        store.path.display()
                    )),
                );
            }
        })
    })();
    if let Err(error) = result {
        tracing::warn!(error = %error, "quarantine manifest update failed");
    }
}

/// Record an unreadable store without moving it. The UI can then request an explicit,
/// user-confirmed quarantine while every artifact remains at its original absolute path.
pub fn try_record_unavailable(data_root: &Path, domain: &str, artifacts: &[PathBuf]) {
    if manifest::read_manifest(data_root)
        .ok()
        .flatten()
        .and_then(|manifest| manifest.databases.get(domain).cloned())
        .is_some_and(|entry| {
            entry.status == DatabaseState::Unavailable
                && entry
                    .reason
                    .as_deref()
                    .is_some_and(|reason| reason.starts_with("重建失败，原数据已完整保留在 "))
        })
    {
        return;
    }
    let locations = artifacts
        .iter()
        .filter(|artifact| artifact.symlink_metadata().is_ok())
        .map(|artifact| artifact.display().to_string())
        .collect::<Vec<_>>();
    let reason = if locations.is_empty() {
        "数据无法读取，原数据仍保留在模块目录。".to_owned()
    } else {
        format!("数据无法读取，原数据仍保留在 {}", locations.join("、"))
    };
    let result = (|| -> Result<(), MigrationError> {
        manifest::update_manifest(data_root, env!("CARGO_PKG_VERSION"), |manifest| {
            manifest.set_database(
                domain.to_owned(),
                0,
                DatabaseState::Unavailable,
                Some(reason),
            );
        })
    })();
    if let Err(error) = result {
        tracing::warn!(domain, error = %error, "unavailable store manifest update failed");
    }
}

fn try_record_quarantined_unavailable(data_root: &Path, store: &QuarantinedStore) {
    let result = manifest::update_manifest(data_root, env!("CARGO_PKG_VERSION"), |manifest| {
        manifest.set_database(
            store.domain.clone(),
            0,
            DatabaseState::Unavailable,
            Some(format!(
                "重建失败，原数据已完整保留在 {}",
                store.path.display()
            )),
        );
    });
    if let Err(error) = result {
        tracing::warn!(domain = store.domain, error = %error, "failed recovery manifest update failed");
    }
}

/// Return the database file plus its WAL/SHM siblings, which must be quarantined together.
pub fn sqlite_artifacts(db_path: &Path) -> Vec<PathBuf> {
    let mut artifacts = vec![db_path.to_path_buf()];
    if let Some(name) = db_path.file_name().and_then(|name| name.to_str()) {
        for suffix in ["-wal", "-shm", "-journal"] {
            artifacts.push(db_path.with_file_name(format!("{name}{suffix}")));
        }
    }
    artifacts
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn rejected_recovery_preserves_source_and_never_retries() {
        let tmp = TempDir::new().unwrap();
        let artifact = tmp.path().join("store.sqlite3");
        fs::write(&artifact, b"valid customer data").unwrap();
        let mut attempts = 0;
        let result = open_or_quarantine_if(
            tmp.path(),
            "store",
            std::slice::from_ref(&artifact),
            || {
                attempts += 1;
                Err::<(), _>(MigrationError::BackupFailed("blocked".to_owned()))
            },
            |error| !matches!(error, MigrationError::BackupFailed(_)),
        );
        assert!(matches!(result, Err(MigrationError::BackupFailed(_))));
        assert_eq!(attempts, 1);
        assert_eq!(fs::read(&artifact).unwrap(), b"valid customer data");
        assert!(!quarantine_root(tmp.path()).exists());
    }

    #[test]
    fn ordinary_failure_replaces_previous_upgrade_block_reason() {
        let tmp = TempDir::new().unwrap();
        let reason = "数据升级已停止：备份失败，源数据保留。";
        manifest::update_manifest(tmp.path(), "test", |manifest| {
            manifest.set_database(
                "meeting",
                3,
                DatabaseState::Unavailable,
                Some(reason.to_owned()),
            );
        })
        .unwrap();
        try_record_unavailable(tmp.path(), "meeting", &[]);
        let manifest = manifest::read_manifest(tmp.path()).unwrap().unwrap();
        assert_ne!(
            manifest.databases["meeting"].reason.as_deref(),
            Some(reason)
        );
        assert!(
            manifest.databases["meeting"]
                .reason
                .as_deref()
                .unwrap()
                .starts_with("数据无法读取")
        );
        crate::envelope::try_update_manifest(tmp.path(), "meeting", 4, DatabaseState::Ready);
        assert_eq!(
            manifest::read_manifest(tmp.path())
                .unwrap()
                .unwrap()
                .databases["meeting"]
                .status,
            DatabaseState::Ready
        );
    }

    #[test]
    fn successful_open_does_not_quarantine() {
        let tmp = TempDir::new().unwrap();
        let artifact = tmp.path().join("store.json");
        std::fs::write(&artifact, b"good").unwrap();

        let (value, quarantined) =
            open_or_quarantine(tmp.path(), "store", std::slice::from_ref(&artifact), || {
                Ok::<_, String>("opened")
            })
            .unwrap();

        assert_eq!(value, "opened");
        assert_eq!(quarantined, None);
        assert!(artifact.exists());
        assert!(!quarantine_root(tmp.path()).exists());
    }

    #[test]
    fn failed_open_moves_artifacts_aside_and_retries() {
        let tmp = TempDir::new().unwrap();
        let artifact = tmp.path().join("store.json");
        std::fs::write(&artifact, b"corrupt").unwrap();
        let mut attempts = 0;

        let (value, quarantined) =
            open_or_quarantine(tmp.path(), "store", std::slice::from_ref(&artifact), || {
                attempts += 1;
                if artifact.exists() {
                    Err("corrupt store".to_owned())
                } else {
                    Ok("rebuilt")
                }
            })
            .unwrap();

        assert_eq!(attempts, 2);
        assert_eq!(value, "rebuilt");
        assert!(!artifact.exists());
        let quarantined = quarantined.expect("store was quarantined");
        assert_eq!(quarantined.domain, "store");
        assert_eq!(
            std::fs::read(quarantined.path.join("store.json")).unwrap(),
            b"corrupt"
        );
    }

    #[test]
    fn failed_retry_records_the_actual_quarantine_location() {
        let tmp = TempDir::new().unwrap();
        let artifact = tmp.path().join("store.json");
        std::fs::write(&artifact, b"corrupt").unwrap();

        let mut attempts = 0;
        let error =
            open_or_quarantine(tmp.path(), "store", std::slice::from_ref(&artifact), || {
                attempts += 1;
                if attempts == 2 {
                    std::fs::write(&artifact, b"failed rebuild").unwrap();
                }
                Err::<(), _>("cannot open".to_owned())
            })
            .unwrap_err();
        try_record_unavailable(tmp.path(), "store", std::slice::from_ref(&artifact));

        assert_eq!(error, "cannot open");
        assert_eq!(std::fs::read(&artifact).unwrap(), b"failed rebuild");
        let manifest = manifest::read_manifest(tmp.path()).unwrap().unwrap();
        let entry = manifest.databases.get("store").expect("recorded");
        assert_eq!(entry.status, DatabaseState::Unavailable);
        assert!(
            entry
                .reason
                .as_deref()
                .unwrap()
                .contains(".quarantined-data/store-")
        );
    }

    #[test]
    fn missing_artifacts_keep_the_original_error() {
        let tmp = TempDir::new().unwrap();
        let error = open_or_quarantine(
            tmp.path(),
            "store",
            &[tmp.path().join("absent.json")],
            || Err::<(), _>("cannot open".to_owned()),
        )
        .unwrap_err();

        assert_eq!(error, "cannot open");
        assert!(!quarantine_root(tmp.path()).exists());
    }

    #[test]
    fn path_escape_domain_keeps_the_source_in_place() {
        let tmp = TempDir::new().unwrap();
        let source = tmp.path().join("settings-v1.json");
        fs::write(&source, b"not-json").unwrap();

        let error = open_or_quarantine(
            tmp.path(),
            "../../outside",
            std::slice::from_ref(&source),
            || Err::<(), _>("cannot open".to_owned()),
        )
        .unwrap_err();

        assert_eq!(error, "cannot open");
        assert!(source.exists());
        assert!(!quarantine_root(tmp.path()).exists());
    }

    #[test]
    fn duplicate_artifact_keeps_the_complete_unit_in_place() {
        let tmp = TempDir::new().unwrap();
        let source = tmp.path().join("automations-v1.sqlite3");
        fs::write(&source, b"not-sqlite").unwrap();

        let error = open_or_quarantine(
            tmp.path(),
            "automations",
            &[source.clone(), source.clone()],
            || Err::<(), _>("cannot open".to_owned()),
        )
        .unwrap_err();

        assert_eq!(error, "cannot open");
        assert!(source.exists());
        assert!(!quarantine_root(tmp.path()).exists());
    }

    #[test]
    fn artifact_outside_data_root_keeps_the_complete_unit_in_place() {
        let tmp = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let inside_source = tmp.path().join("automations-v1.sqlite3");
        let outside_source = outside.path().join("automations-v1.sqlite3-wal");
        fs::write(&inside_source, b"not-sqlite").unwrap();
        fs::write(&outside_source, b"not-wal").unwrap();

        let error = open_or_quarantine(
            tmp.path(),
            "automations",
            &[inside_source.clone(), outside_source.clone()],
            || Err::<(), _>("cannot open".to_owned()),
        )
        .unwrap_err();

        assert_eq!(error, "cannot open");
        assert!(inside_source.exists());
        assert!(outside_source.exists());
        assert!(!quarantine_root(tmp.path()).exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_artifact_keeps_the_complete_unit_in_place() {
        use std::os::unix::fs::symlink;

        let tmp = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let database = tmp.path().join("automations-v1.sqlite3");
        let wal = tmp.path().join("automations-v1.sqlite3-wal");
        let outside_wal = outside.path().join("wal");
        fs::write(&database, b"not-sqlite").unwrap();
        fs::write(&outside_wal, b"not-wal").unwrap();
        symlink(&outside_wal, &wal).unwrap();

        let error = open_or_quarantine(
            tmp.path(),
            "automations",
            &[database.clone(), wal.clone()],
            || Err::<(), _>("cannot open".to_owned()),
        )
        .unwrap_err();

        assert_eq!(error, "cannot open");
        assert!(database.exists());
        assert!(wal.symlink_metadata().unwrap().file_type().is_symlink());
        assert!(!quarantine_root(tmp.path()).exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_quarantine_root_keeps_the_source_in_place() {
        use std::os::unix::fs::symlink;

        let tmp = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let source = tmp.path().join("settings-v1.json");
        fs::write(&source, b"not-json").unwrap();
        symlink(outside.path(), quarantine_root(tmp.path())).unwrap();

        let error = open_or_quarantine(
            tmp.path(),
            "settings",
            std::slice::from_ref(&source),
            || Err::<(), _>("cannot open".to_owned()),
        )
        .unwrap_err();

        assert_eq!(error, "cannot open");
        assert!(source.exists());
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    }

    #[test]
    fn sqlite_artifacts_cover_wal_and_shm() {
        let artifacts = sqlite_artifacts(Path::new("/data/meeting-v1.sqlite3"));
        assert_eq!(
            artifacts,
            vec![
                PathBuf::from("/data/meeting-v1.sqlite3"),
                PathBuf::from("/data/meeting-v1.sqlite3-wal"),
                PathBuf::from("/data/meeting-v1.sqlite3-shm"),
                PathBuf::from("/data/meeting-v1.sqlite3-journal"),
            ]
        );
    }

    #[test]
    fn quarantine_is_recorded_in_the_manifest() {
        let tmp = TempDir::new().unwrap();
        let quarantined = QuarantinedStore {
            domain: "meeting".to_owned(),
            path: tmp
                .path()
                .join(".quarantined-data/meeting-2026-09-04T00_00_00Z"),
        };

        try_record_quarantine(tmp.path(), std::slice::from_ref(&quarantined));

        let manifest = manifest::read_manifest(tmp.path()).unwrap().unwrap();
        let entry = manifest.databases.get("meeting").expect("recorded");
        assert_eq!(entry.status, DatabaseState::Rebuilt);
        assert!(
            entry
                .reason
                .as_deref()
                .unwrap()
                .contains("meeting-2026-09-04")
        );
    }

    #[test]
    fn unavailable_store_is_recorded_without_moving_source_data() {
        let tmp = TempDir::new().unwrap();
        let source = tmp.path().join("settings-v1.json");
        fs::write(&source, b"not-json").unwrap();

        try_record_unavailable(tmp.path(), "settings", std::slice::from_ref(&source));

        assert_eq!(fs::read(&source).unwrap(), b"not-json");
        assert!(!quarantine_root(tmp.path()).exists());
        let manifest = manifest::read_manifest(tmp.path()).unwrap().unwrap();
        let entry = manifest.databases.get("settings").expect("recorded");
        assert_eq!(entry.status, DatabaseState::Unavailable);
        assert!(
            entry
                .reason
                .as_deref()
                .unwrap()
                .contains(&source.display().to_string())
        );
    }
}
