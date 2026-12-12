//! Open-source local profile discovery and selection.
//!
//! Existing commercial Cata installations partition local history (threads, projects, artifacts,
//! meetings, PPT Pro templates, todos) by the user's historical `account_id` without encrypting
//! the data or requiring cloud authentication to read it. This module discovers existing local
//! account profiles read-only so the open-source edition can automatically load the user's
//! historical data in place with zero destructive migration.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use catalyst_codex_runtime_client::LOCAL_ACCOUNT_ID_ENV;
use catalyst_local_api::{
    LocalProfileEntry, LocalProfileFuture, LocalProfilePort, LocalProfilePortError,
    LocalProfileSelectionMode, LocalProfilesSnapshot,
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::ACCOUNT_OWNER_REGISTRY_FILENAME;

pub const LOCAL_PROFILE_FILENAME: &str = "local-profile-v1.json";
pub const DEFAULT_LOCAL_ACCOUNT_ID: &str = "local";
const PRODUCT_ACCOUNT_AUTHORITY_FILENAME: &str = "product-account-authority-v1.json";
const LOCAL_PROFILE_SCHEMA_VERSION: u32 = 1;
const MAX_ACCOUNT_ID_BYTES: usize = 512;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolvedLocalAccount {
    pub account_id: String,
    pub selection_mode: LocalProfileSelectionMode,
    pub discovered_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredLocalProfile {
    schema_version: u32,
    account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated_at_ms: Option<i64>,
}

#[derive(Default)]
struct ProfileAccumulator {
    thread_count: u64,
    project_count: u64,
    artifact_count: u64,
    meeting_count: u64,
    todo_count: u64,
    is_legacy_owner: bool,
    is_last_active: bool,
    latest_activity_at_ms: Option<i64>,
}

impl ProfileAccumulator {
    fn record_timestamp(&mut self, value: i64) {
        if value <= 0 {
            return;
        }
        self.latest_activity_at_ms = Some(
            self.latest_activity_at_ms
                .map_or(value, |existing| existing.max(value)),
        );
    }

    fn primary_item_count(&self) -> u64 {
        self.thread_count
            .saturating_add(self.project_count)
            .saturating_add(self.meeting_count)
            .saturating_add(self.todo_count)
    }

    fn weighted_score(&self) -> u64 {
        self.thread_count
            .saturating_add(self.project_count.saturating_mul(5))
            .saturating_add(self.meeting_count.saturating_mul(3))
            .saturating_add(self.todo_count)
    }
}

pub fn validate_local_account_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_ACCOUNT_ID_BYTES
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

pub fn read_selected_local_profile(data_root: &Path) -> Option<String> {
    let path = data_root.join(LOCAL_PROFILE_FILENAME);
    let bytes = fs::read(path).ok()?;
    let stored: StoredLocalProfile = serde_json::from_slice(&bytes).ok()?;
    if stored.schema_version != LOCAL_PROFILE_SCHEMA_VERSION {
        return None;
    }
    validate_local_account_id(&stored.account_id)
}

pub fn write_selected_local_profile(
    data_root: &Path,
    account_id: Option<&str>,
) -> Result<(), LocalProfilePortError> {
    let path = data_root.join(LOCAL_PROFILE_FILENAME);
    let Some(account_id) = account_id else {
        match fs::remove_file(&path) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(LocalProfilePortError::storage_failed()),
        }
    };
    let Some(validated) = validate_local_account_id(account_id) else {
        return Err(LocalProfilePortError::invalid_request(
            "Local profile account ID is invalid.",
        ));
    };
    let updated_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_millis()).ok());
    let payload = serde_json::to_vec_pretty(&StoredLocalProfile {
        schema_version: LOCAL_PROFILE_SCHEMA_VERSION,
        account_id: validated,
        updated_at_ms,
    })
    .map_err(|_| LocalProfilePortError::storage_failed())?;

    fs::create_dir_all(data_root).map_err(|_| LocalProfilePortError::storage_failed())?;
    let temp = data_root.join(format!(
        ".{LOCAL_PROFILE_FILENAME}.{}.tmp",
        std::process::id()
    ));
    fs::write(&temp, payload).map_err(|_| LocalProfilePortError::storage_failed())?;
    if fs::rename(&temp, &path).is_err() {
        let _ = fs::remove_file(&temp);
        return Err(LocalProfilePortError::storage_failed());
    }
    Ok(())
}

/// Discovers existing local accounts across local stores strictly read-only.
/// Never creates or migrates any database file.
pub fn discover_local_profiles(
    data_root: &Path,
    meeting_root: &Path,
    active_account_id: Option<&str>,
) -> Vec<LocalProfileEntry> {
    let mut map: BTreeMap<String, ProfileAccumulator> = BTreeMap::new();

    scan_owner_registry(&data_root.join(ACCOUNT_OWNER_REGISTRY_FILENAME), &mut map);
    scan_meetings(&meeting_root.join("meeting-v1.sqlite3"), &mut map);
    scan_todos(&data_root.join("todos-v1.json"), &mut map);
    scan_account_authority(&data_root.join(PRODUCT_ACCOUNT_AUTHORITY_FILENAME), &mut map);

    let mut entries: Vec<(String, ProfileAccumulator)> = map.into_iter().collect();
    entries.sort_by(|(left_id, left), (right_id, right)| {
        let left_has_primary = left.primary_item_count() > 0;
        let right_has_primary = right.primary_item_count() > 0;
        let left_has_any = left_has_primary || left.artifact_count > 0;
        let right_has_any = right_has_primary || right.artifact_count > 0;

        right_has_primary
            .cmp(&left_has_primary)
            .then_with(|| right_has_any.cmp(&left_has_any))
            .then_with(|| right.weighted_score().cmp(&left.weighted_score()))
            .then_with(|| right.is_last_active.cmp(&left.is_last_active))
            .then_with(|| right.is_legacy_owner.cmp(&left.is_legacy_owner))
            .then_with(|| right.artifact_count.cmp(&left.artifact_count))
            .then_with(|| right.latest_activity_at_ms.cmp(&left.latest_activity_at_ms))
            .then_with(|| {
                // Prefer historical cloud account IDs over an empty "local" placeholder when tied.
                let left_is_local = left_id == DEFAULT_LOCAL_ACCOUNT_ID;
                let right_is_local = right_id == DEFAULT_LOCAL_ACCOUNT_ID;
                left_is_local.cmp(&right_is_local)
            })
            .then_with(|| left_id.cmp(right_id))
    });

    entries
        .into_iter()
        .map(|(account_id, acc)| LocalProfileEntry {
            is_current: active_account_id == Some(account_id.as_str()),
            is_default_local: account_id == DEFAULT_LOCAL_ACCOUNT_ID,
            account_id,
            thread_count: acc.thread_count,
            project_count: acc.project_count,
            artifact_count: acc.artifact_count,
            meeting_count: acc.meeting_count,
            todo_count: acc.todo_count,
            is_legacy_owner: acc.is_legacy_owner,
            is_last_active: acc.is_last_active,
            latest_activity_at_ms: acc.latest_activity_at_ms,
        })
        .collect()
}

/// Resolves which `account_id` should be loaded on startup for the open-source local edition.
pub fn resolve_startup_local_account(
    data_root: &Path,
    meeting_root: &Path,
) -> ResolvedLocalAccount {
    let discovered = discover_local_profiles(data_root, meeting_root, None);
    if let Some(env_id) = std::env::var(LOCAL_ACCOUNT_ID_ENV)
        .ok()
        .as_deref()
        .and_then(validate_local_account_id)
    {
        return ResolvedLocalAccount {
            account_id: env_id,
            selection_mode: LocalProfileSelectionMode::Manual,
            discovered_count: discovered.len(),
        };
    }
    if let Some(selected) = read_selected_local_profile(data_root) {
        return ResolvedLocalAccount {
            account_id: selected,
            selection_mode: LocalProfileSelectionMode::Manual,
            discovered_count: discovered.len(),
        };
    }
    let account_id = discovered
        .first()
        .map(|entry| entry.account_id.clone())
        .unwrap_or_else(|| DEFAULT_LOCAL_ACCOUNT_ID.to_owned());
    ResolvedLocalAccount {
        account_id,
        selection_mode: LocalProfileSelectionMode::Auto,
        discovered_count: discovered.len(),
    }
}

pub struct LocalBackendLocalProfilePort {
    data_root: PathBuf,
    meeting_root: PathBuf,
    active_account_id: String,
}

impl LocalBackendLocalProfilePort {
    pub fn new(data_root: PathBuf, meeting_root: PathBuf, active_account_id: String) -> Self {
        Self {
            data_root,
            meeting_root,
            active_account_id,
        }
    }

    fn build_snapshot(&self) -> LocalProfilesSnapshot {
        let configured_account_id = read_selected_local_profile(&self.data_root);
        let selection_mode = if configured_account_id.is_some() {
            LocalProfileSelectionMode::Manual
        } else {
            LocalProfileSelectionMode::Auto
        };
        let mut profiles = discover_local_profiles(
            &self.data_root,
            &self.meeting_root,
            Some(&self.active_account_id),
        );

        let effective_next_account_id = configured_account_id
            .clone()
            .or_else(|| profiles.first().map(|entry| entry.account_id.clone()))
            .unwrap_or_else(|| DEFAULT_LOCAL_ACCOUNT_ID.to_owned());

        // Ensure the active account and the default "local" profile are always visible options.
        if !profiles
            .iter()
            .any(|entry| entry.account_id == self.active_account_id)
        {
            profiles.push(LocalProfileEntry {
                account_id: self.active_account_id.clone(),
                thread_count: 0,
                project_count: 0,
                artifact_count: 0,
                meeting_count: 0,
                todo_count: 0,
                is_current: true,
                is_default_local: self.active_account_id == DEFAULT_LOCAL_ACCOUNT_ID,
                is_legacy_owner: false,
                is_last_active: false,
                latest_activity_at_ms: None,
            });
        }
        if !profiles
            .iter()
            .any(|entry| entry.account_id == DEFAULT_LOCAL_ACCOUNT_ID)
        {
            profiles.push(LocalProfileEntry {
                account_id: DEFAULT_LOCAL_ACCOUNT_ID.to_owned(),
                thread_count: 0,
                project_count: 0,
                artifact_count: 0,
                meeting_count: 0,
                todo_count: 0,
                is_current: self.active_account_id == DEFAULT_LOCAL_ACCOUNT_ID,
                is_default_local: true,
                is_legacy_owner: false,
                is_last_active: false,
                latest_activity_at_ms: None,
            });
        }

        let restart_required = effective_next_account_id != self.active_account_id;
        LocalProfilesSnapshot {
            active_account_id: self.active_account_id.clone(),
            configured_account_id,
            effective_next_account_id,
            selection_mode,
            restart_required,
            profiles,
        }
    }
}

impl LocalProfilePort for LocalBackendLocalProfilePort {
    fn list(&self) -> LocalProfileFuture<'_, Result<LocalProfilesSnapshot, LocalProfilePortError>> {
        Box::pin(async move { Ok(self.build_snapshot()) })
    }

    fn select(
        &self,
        account_id: Option<String>,
    ) -> LocalProfileFuture<'_, Result<LocalProfilesSnapshot, LocalProfilePortError>> {
        Box::pin(async move {
            write_selected_local_profile(&self.data_root, account_id.as_deref())?;
            Ok(self.build_snapshot())
        })
    }
}

fn open_read_only_sqlite(path: &Path) -> Option<Connection> {
    if !path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(500));
    Some(conn)
}

fn scan_owner_registry(db_path: &Path, map: &mut BTreeMap<String, ProfileAccumulator>) {
    let Some(conn) = open_read_only_sqlite(db_path) else {
        return;
    };

    if let Ok(mut stmt) = conn.prepare("SELECT account_id, created_at FROM owner_namespaces") {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1).unwrap_or(0)))
        }) {
            for (account_id, created_at) in rows.flatten() {
                if let Some(valid) = validate_local_account_id(&account_id) {
                    map.entry(valid).or_default().record_timestamp(created_at);
                }
            }
        }
    }

    if let Ok(mut stmt) = conn.prepare(
        "SELECT account_id, resource_kind, COUNT(*), COALESCE(MAX(created_at), 0)
         FROM resource_owners
         GROUP BY account_id, resource_kind",
    ) {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2).unwrap_or(0),
                row.get::<_, i64>(3).unwrap_or(0),
            ))
        }) {
            for (account_id, kind, count, latest) in rows.flatten() {
                let Some(valid) = validate_local_account_id(&account_id) else {
                    continue;
                };
                let count = u64::try_from(count).unwrap_or(0);
                let entry = map.entry(valid).or_default();
                match kind.as_str() {
                    "runtime_thread" => entry.thread_count = entry.thread_count.saturating_add(count),
                    "runtime_project" => {
                        entry.project_count = entry.project_count.saturating_add(count)
                    }
                    "runtime_artifact" => {
                        entry.artifact_count = entry.artifact_count.saturating_add(count)
                    }
                    _ => {}
                }
                entry.record_timestamp(latest);
            }
        }
    }

    if let Ok(mut stmt) = conn.prepare("SELECT account_id, created_at FROM legacy_claim_receipts") {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1).unwrap_or(0)))
        }) {
            for (account_id, created_at) in rows.flatten() {
                if let Some(valid) = validate_local_account_id(&account_id) {
                    let entry = map.entry(valid).or_default();
                    entry.is_legacy_owner = true;
                    entry.record_timestamp(created_at);
                }
            }
        }
    }
}

fn scan_meetings(db_path: &Path, map: &mut BTreeMap<String, ProfileAccumulator>) {
    let Some(conn) = open_read_only_sqlite(db_path) else {
        return;
    };
    if let Ok(mut stmt) = conn.prepare(
        "SELECT account_id, COUNT(*), COALESCE(MAX(updated_at_ms), 0)
         FROM meetings
         WHERE trashed_at_ms IS NULL
         GROUP BY account_id",
    ) {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1).unwrap_or(0),
                row.get::<_, i64>(2).unwrap_or(0),
            ))
        }) {
            for (account_id, count, latest) in rows.flatten() {
                if let Some(valid) = validate_local_account_id(&account_id) {
                    let entry = map.entry(valid).or_default();
                    entry.meeting_count = entry
                        .meeting_count
                        .saturating_add(u64::try_from(count).unwrap_or(0));
                    entry.record_timestamp(latest);
                }
            }
        }
    }
}

fn scan_todos(todos_path: &Path, map: &mut BTreeMap<String, ProfileAccumulator>) {
    let Ok(bytes) = fs::read(todos_path) else {
        return;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return;
    };
    let Some(accounts) = value.get("accounts").and_then(serde_json::Value::as_object) else {
        return;
    };
    for (account_id, account_value) in accounts {
        let Some(valid) = validate_local_account_id(account_id) else {
            continue;
        };
        let count = account_value
            .get("items")
            .and_then(serde_json::Value::as_array)
            .map_or(0, |items| u64::try_from(items.len()).unwrap_or(0));
        if count > 0 {
            let entry = map.entry(valid).or_default();
            entry.todo_count = entry.todo_count.saturating_add(count);
        }
    }
}

fn scan_account_authority(authority_path: &Path, map: &mut BTreeMap<String, ProfileAccumulator>) {
    let Ok(bytes) = fs::read(authority_path) else {
        return;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return;
    };
    let Some(account_id) = value
        .get("accountId")
        .and_then(serde_json::Value::as_str)
        .and_then(validate_local_account_id)
    else {
        return;
    };
    let entry = map.entry(account_id).or_default();
    entry.is_last_active = true;
    if let Some(verified_at_ms) = value
        .get("verifiedAtMs")
        .and_then(serde_json::Value::as_i64)
    {
        entry.record_timestamp(verified_at_ms);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AccountOwnerRegistry, OwnerScope, ResourceOwnership};

    #[test]
    fn fresh_directory_falls_back_to_default_local_without_creating_databases() {
        let temp = tempfile::tempdir().expect("temp dir");
        let meeting_root = temp.path().join("meetings");

        let resolved = resolve_startup_local_account(temp.path(), &meeting_root);
        assert_eq!(resolved.account_id, DEFAULT_LOCAL_ACCOUNT_ID);
        assert_eq!(resolved.selection_mode, LocalProfileSelectionMode::Auto);
        assert_eq!(resolved.discovered_count, 0);
        assert!(!temp.path().join(ACCOUNT_OWNER_REGISTRY_FILENAME).exists());
        assert!(!meeting_root.exists());
    }

    #[test]
    fn single_historical_account_is_auto_selected() {
        let temp = tempfile::tempdir().expect("temp dir");
        let meeting_root = temp.path().join("meetings");
        let registry =
            AccountOwnerRegistry::open_in_data_root(temp.path()).expect("open owner registry");
        let owner = registry
            .resolve_or_create_owner("user_829b8fb46ad86eeb", 1_700_000_000_000)
            .expect("create owner");
        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "runtime_thread",
                    "thr-1",
                    OwnerScope::account(owner),
                    1,
                    1_700_000_000_001,
                )
                .expect("ownership"),
            )
            .expect("bind thread");
        drop(registry);

        let resolved = resolve_startup_local_account(temp.path(), &meeting_root);
        assert_eq!(resolved.account_id, "user_829b8fb46ad86eeb");
        assert_eq!(resolved.selection_mode, LocalProfileSelectionMode::Auto);
        assert_eq!(resolved.discovered_count, 1);
    }

    #[test]
    fn multi_account_auto_selects_richest_primary_account_and_supports_manual_override() {
        let temp = tempfile::tempdir().expect("temp dir");
        let meeting_root = temp.path().join("meetings");
        fs::create_dir_all(&meeting_root).expect("create meeting root");

        let registry =
            AccountOwnerRegistry::open_in_data_root(temp.path()).expect("open owner registry");
        let small = registry
            .resolve_or_create_owner("user_small", 1_700_000_000_000)
            .expect("small owner");
        let main = registry
            .resolve_or_create_owner("user_main", 1_700_000_000_000)
            .expect("main owner");
        let _empty = registry
            .resolve_or_create_owner("user_empty", 1_700_000_000_000)
            .expect("empty owner");

        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "runtime_thread",
                    "thr-small",
                    OwnerScope::account(small),
                    1,
                    10,
                )
                .expect("small thread"),
            )
            .expect("bind small");
        for i in 0..5 {
            registry
                .bind_new_resource(
                    &ResourceOwnership::new(
                        "runtime_thread",
                        format!("thr-main-{i}"),
                        OwnerScope::account(main.clone()),
                        1,
                        20 + i,
                    )
                    .expect("main thread"),
                )
                .expect("bind main");
        }
        drop(registry);

        let meeting_conn =
            Connection::open(meeting_root.join("meeting-v1.sqlite3")).expect("open meeting db");
        meeting_conn
            .execute(
                "CREATE TABLE meetings (account_id TEXT NOT NULL, updated_at_ms INTEGER, trashed_at_ms INTEGER)",
                [],
            )
            .expect("create meetings table");
        meeting_conn
            .execute(
                "INSERT INTO meetings (account_id, updated_at_ms, trashed_at_ms) VALUES ('user_main', 999, NULL), ('user_meeting_only', 888, NULL)",
                [],
            )
            .expect("insert meetings");
        drop(meeting_conn);

        let resolved = resolve_startup_local_account(temp.path(), &meeting_root);
        assert_eq!(resolved.account_id, "user_main");
        assert_eq!(resolved.selection_mode, LocalProfileSelectionMode::Auto);
        assert_eq!(resolved.discovered_count, 4);

        // Manual override to another account (including back to "local")
        write_selected_local_profile(temp.path(), Some("user_small")).expect("write override");
        let manual = resolve_startup_local_account(temp.path(), &meeting_root);
        assert_eq!(manual.account_id, "user_small");
        assert_eq!(manual.selection_mode, LocalProfileSelectionMode::Manual);

        // Clearing override returns to auto-selection
        write_selected_local_profile(temp.path(), None).expect("clear override");
        let auto_again = resolve_startup_local_account(temp.path(), &meeting_root);
        assert_eq!(auto_again.account_id, "user_main");
        assert_eq!(auto_again.selection_mode, LocalProfileSelectionMode::Auto);
    }

    #[test]
    #[ignore = "Manual read-only inspection against an existing data root via CATALYST_INSPECT_DATA_ROOT"]
    fn inspect_existing_data_root_read_only() {
        let root = PathBuf::from(
            std::env::var("CATALYST_INSPECT_DATA_ROOT").expect("set CATALYST_INSPECT_DATA_ROOT"),
        );
        let meeting_root = root.join("meetings");
        let resolved = resolve_startup_local_account(&root, &meeting_root);
        let profiles = discover_local_profiles(&root, &meeting_root, Some(&resolved.account_id));
        eprintln!("RESOLVED: {resolved:?}");
        for profile in &profiles {
            eprintln!("PROFILE: {profile:?}");
        }
        assert!(!resolved.account_id.is_empty());
    }
}
