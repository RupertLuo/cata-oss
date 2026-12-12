//! Schema manifest tracking the state of all managed databases.
//!
//! The manifest is a JSON file at `<data_root>/.schema-manifest.json` that records
//! each database's version and status. It is advisory (the system can function
//! without it) but useful for diagnostics and pre-upgrade planning.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::MigrationError;

/// File name for the manifest, located at the data root.
const MANIFEST_FILE: &str = ".schema-manifest.json";
static MANIFEST_UPDATE_LOCK: Mutex<()> = Mutex::new(());

/// The top-level schema manifest.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SchemaManifest {
    pub last_updated_at: String,
    pub last_updated_by: String,
    pub databases: BTreeMap<String, DatabaseStatus>,
}

/// Status of an individual database in the manifest.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseStatus {
    pub version: i64,
    pub status: DatabaseState,
    /// Present when status is not `Ready`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Possible states of a database in the manifest.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DatabaseState {
    Ready,
    Degraded,
    ReadOnlyDegraded,
    Unavailable,
    Rebuilt,
}

impl SchemaManifest {
    /// Create a new empty manifest stamped with the given app version.
    pub fn new(app_version: &str) -> Self {
        Self {
            last_updated_at: Utc::now().to_rfc3339(),
            last_updated_by: app_version.to_owned(),
            databases: BTreeMap::new(),
        }
    }

    /// Update (insert or replace) the status of a single database.
    pub fn set_database(
        &mut self,
        filename: impl Into<String>,
        version: i64,
        state: DatabaseState,
        reason: Option<String>,
    ) {
        self.last_updated_at = Utc::now().to_rfc3339();
        self.databases.insert(
            filename.into(),
            DatabaseStatus {
                version,
                status: state,
                reason,
            },
        );
    }
}

/// Return the manifest file path for a given data root.
pub fn manifest_path(data_root: &Path) -> PathBuf {
    data_root.join(MANIFEST_FILE)
}

/// Read the manifest from disk. Returns `None` if the file does not exist.
pub fn read_manifest(data_root: &Path) -> Result<Option<SchemaManifest>, MigrationError> {
    let path = manifest_path(data_root);
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(&path)?;
    let manifest: SchemaManifest = serde_json::from_str(&content)
        .map_err(|e| MigrationError::Manifest(format!("failed to parse manifest: {e}")))?;
    Ok(Some(manifest))
}

/// Write the manifest to disk atomically (write-to-temp then rename).
pub fn write_manifest(data_root: &Path, manifest: &SchemaManifest) -> Result<(), MigrationError> {
    let path = manifest_path(data_root);
    let content = serde_json::to_string_pretty(manifest)
        .map_err(|e| MigrationError::Manifest(format!("failed to serialize manifest: {e}")))?;

    // Atomic write: write to a sibling temp file, then rename.
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, content.as_bytes())?;
    fs::rename(&tmp_path, &path)?;

    Ok(())
}

/// Serialize manifest read-modify-write operations within the owning process.
pub fn update_manifest(
    data_root: &Path,
    app_version: &str,
    update: impl FnOnce(&mut SchemaManifest),
) -> Result<(), MigrationError> {
    let _guard = MANIFEST_UPDATE_LOCK
        .lock()
        .map_err(|_| MigrationError::Manifest("manifest update lock is poisoned".to_owned()))?;
    let mut current = read_manifest(data_root)?.unwrap_or_else(|| SchemaManifest::new(app_version));
    update(&mut current);
    write_manifest(data_root, &current)
}

#[cfg(test)]
mod tests {
    // Core manifest roundtrip, missing-file behavior, fresh timestamps, stable serialization and
    // concurrent preservation of database entries; readback subsumes mere file existence.
    // Fixture owner: this module; independent TempDir or value per case, scoped update threads.
    // Trigger: manifest schema/read/write/update changes. Minimum: cargo test --locked -p migration-support --lib manifest::tests::<case> -- --exact
    // Use a full case name per 320; shared writer/lock changes select manifest::tests as a group.
    // Does not prove power-loss durability or cross-process locking.
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn roundtrip_manifest() {
        let tmp = TempDir::new().unwrap();
        let data_root = tmp.path();

        let mut manifest = SchemaManifest::new("0.2.6");
        manifest.set_database("automations-v1.sqlite3", 8, DatabaseState::Ready, None);
        manifest.set_database(
            "rss-v1.sqlite3",
            3,
            DatabaseState::Degraded,
            Some("quarantined_rows".into()),
        );

        write_manifest(data_root, &manifest).unwrap();

        assert!(!manifest_path(data_root).with_extension("json.tmp").exists());
        let loaded = read_manifest(data_root).unwrap().unwrap();
        assert_eq!(loaded.last_updated_by, "0.2.6");
        assert_eq!(loaded.databases.len(), 2);
        assert_eq!(
            loaded.databases["automations-v1.sqlite3"].status,
            DatabaseState::Ready
        );
        assert_eq!(loaded.databases["rss-v1.sqlite3"].version, 3);
        assert_eq!(
            loaded.databases["rss-v1.sqlite3"].reason.as_deref(),
            Some("quarantined_rows")
        );
    }

    #[test]
    fn read_missing_manifest_returns_none() {
        let tmp = TempDir::new().unwrap();
        let result = read_manifest(tmp.path()).unwrap();
        assert!(result.is_none());
    }

    #[test]
    fn manifest_set_database_updates_timestamp() {
        let mut manifest = SchemaManifest::new("0.1.0");
        manifest.last_updated_at = "2000-01-01T00:00:00+00:00".to_owned();
        let first_ts = manifest.last_updated_at.clone();
        manifest.set_database("test.sqlite3", 1, DatabaseState::Ready, None);

        assert!(manifest.last_updated_at > first_ts);
        assert_eq!(manifest.databases.len(), 1);
    }

    #[test]
    fn manifest_serialization_format() {
        let mut manifest = SchemaManifest::new("0.2.6");
        manifest.set_database("test.sqlite3", 5, DatabaseState::Ready, None);

        let json = serde_json::to_string_pretty(&manifest).unwrap();
        // Verify camelCase keys.
        assert!(json.contains("lastUpdatedAt"));
        assert!(json.contains("lastUpdatedBy"));
        // Verify snake_case enum values.
        assert!(json.contains("\"ready\""));
        // Verify reason is not serialized when None.
        assert!(!json.contains("reason"));
    }

    #[test]
    fn concurrent_updates_preserve_every_database() {
        let tmp = TempDir::new().unwrap();
        std::thread::scope(|scope| {
            for domain in ["automations", "meeting", "todos", "transferStation"] {
                let data_root = tmp.path();
                scope.spawn(move || {
                    update_manifest(data_root, "0.2.6", |manifest| {
                        manifest.set_database(domain, 1, DatabaseState::Ready, None);
                    })
                    .unwrap();
                });
            }
        });

        let manifest = read_manifest(tmp.path()).unwrap().unwrap();
        assert_eq!(manifest.databases.len(), 4);
    }
}
