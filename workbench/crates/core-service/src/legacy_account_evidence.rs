use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};

use crate::ExistingAccountEvidence;

const MEETING_SCHEMA_VERSION_MIN: i64 = 1;
const MEETING_SCHEMA_VERSION_MAX: i64 = 5;
const MAX_ID_BYTES: usize = 1024;

pub struct LegacyAccountEvidencePaths {
    data_root: PathBuf,
    selected_channel_root: PathBuf,
}

impl LegacyAccountEvidencePaths {
    pub fn new(data_root: impl Into<PathBuf>, selected_channel_root: impl Into<PathBuf>) -> Self {
        Self {
            data_root: data_root.into(),
            selected_channel_root: selected_channel_root.into(),
        }
    }

    fn meeting_database(&self) -> PathBuf {
        self.selected_channel_root
            .with_file_name("meetings")
            .join("meeting-v1.sqlite3")
    }

    fn selected_channel_home_database(&self) -> PathBuf {
        self.selected_channel_root
            .join("home")
            .join("home-v1.sqlite3")
    }

    fn model_usage_database(&self) -> PathBuf {
        self.data_root.join("model-usage-v1.sqlite3")
    }
}

/// A live Product Account identity that may be checked against an irreversible model-usage
/// binding. Constructing this value does not perform the live verification; callers must only
/// construct it from the current authoritative Product Account status response.
pub struct LiveVerifiedUsageIdentity {
    account_id: String,
    device_id: String,
}

impl LiveVerifiedUsageIdentity {
    pub fn new(account_id: impl Into<String>, device_id: impl Into<String>) -> Option<Self> {
        let account_id = account_id.into();
        let device_id = device_id.into();
        if !valid_opaque_id(&account_id) || !valid_opaque_id(&device_id) {
            return None;
        }
        Some(Self {
            account_id,
            device_id,
        })
    }

    pub fn account_id(&self) -> &str {
        &self.account_id
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }
}

pub struct LegacyAccountEvidenceSummary {
    evidence: Vec<ExistingAccountEvidence>,
}

impl LegacyAccountEvidenceSummary {
    pub fn evidence(&self) -> &[ExistingAccountEvidence] {
        &self.evidence
    }

    pub fn is_empty(&self) -> bool {
        self.evidence.is_empty()
    }

    pub fn has_unknown(&self) -> bool {
        self.evidence
            .iter()
            .any(|evidence| matches!(evidence, ExistingAccountEvidence::Unknown))
    }
}

pub fn scan_legacy_account_evidence(
    paths: &LegacyAccountEvidencePaths,
    live_usage_identity: Option<&LiveVerifiedUsageIdentity>,
) -> LegacyAccountEvidenceSummary {
    let sources = [
        scan_meeting_accounts(&paths.meeting_database()),
        scan_selected_channel_home_accounts(&paths.selected_channel_home_database()),
        scan_model_usage_account(&paths.model_usage_database(), live_usage_identity),
    ];
    summarize_legacy_account_evidence(&sources)
}

/// Purely combines source observations. Account IDs are deduplicated and any unknown source is
/// retained so the owner registry's legacy claim remains fail-closed.
pub fn summarize_legacy_account_evidence(
    sources: &[Vec<ExistingAccountEvidence>],
) -> LegacyAccountEvidenceSummary {
    let mut account_ids = BTreeSet::new();
    let mut unknown = false;
    for source in sources {
        for evidence in source {
            match evidence {
                ExistingAccountEvidence::AccountId(account_id) => {
                    if valid_opaque_id(account_id) {
                        account_ids.insert(account_id.clone());
                    } else {
                        unknown = true;
                    }
                }
                ExistingAccountEvidence::Unknown => unknown = true,
            }
        }
    }
    let mut evidence = account_ids
        .into_iter()
        .map(ExistingAccountEvidence::AccountId)
        .collect::<Vec<_>>();
    if unknown {
        evidence.push(ExistingAccountEvidence::Unknown);
    }
    LegacyAccountEvidenceSummary { evidence }
}

fn scan_meeting_accounts(path: &Path) -> Vec<ExistingAccountEvidence> {
    scan_existing_database(path, |connection| {
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if !(MEETING_SCHEMA_VERSION_MIN..=MEETING_SCHEMA_VERSION_MAX).contains(&version) {
            return Err(rusqlite::Error::InvalidQuery);
        }
        distinct_account_ids(connection, "SELECT DISTINCT account_id FROM meetings")
    })
}

fn scan_selected_channel_home_accounts(path: &Path) -> Vec<ExistingAccountEvidence> {
    scan_existing_database(path, |connection| {
        distinct_account_ids(
            connection,
            "SELECT account_id FROM home_conversations
             UNION SELECT account_id FROM home_side_conversations
             UNION SELECT account_id FROM home_preferences
             UNION SELECT account_id FROM home_turn_snapshots",
        )
    })
}

fn scan_model_usage_account(
    path: &Path,
    live_identity: Option<&LiveVerifiedUsageIdentity>,
) -> Vec<ExistingAccountEvidence> {
    scan_existing_database(path, |connection| {
        let installation_id = connection.query_row(
            "SELECT value FROM usage_metadata WHERE key = 'installation_id'",
            [],
            |row| row.get::<_, String>(0),
        )?;
        if !uuid_like(&installation_id) {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let mut query = connection.prepare(
            "SELECT value AS session_binding
               FROM usage_metadata WHERE key = 'session_binding'
             UNION
             SELECT session_binding FROM usage_events
             UNION
             SELECT session_binding FROM usage_quarantine",
        )?;
        let bindings = query
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if bindings.is_empty() {
            return Ok(Vec::new());
        }
        if bindings
            .iter()
            .any(|binding| !valid_session_binding(binding))
        {
            return Ok(vec![ExistingAccountEvidence::Unknown]);
        }
        let Some(identity) = live_identity else {
            return Ok(vec![ExistingAccountEvidence::Unknown]);
        };
        let expected = usage_session_binding(
            &installation_id,
            identity.account_id(),
            identity.device_id(),
        );
        if bindings.iter().all(|binding| binding == &expected) {
            Ok(vec![ExistingAccountEvidence::AccountId(
                identity.account_id.clone(),
            )])
        } else {
            Ok(vec![ExistingAccountEvidence::Unknown])
        }
    })
}

fn scan_existing_database(
    path: &Path,
    scan: impl FnOnce(&Connection) -> rusqlite::Result<Vec<ExistingAccountEvidence>>,
) -> Vec<ExistingAccountEvidence> {
    match safe_existing_file(path) {
        ExistingFile::Missing => return Vec::new(),
        ExistingFile::Unsafe => return vec![ExistingAccountEvidence::Unknown],
        ExistingFile::Safe => {}
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let connection = match Connection::open_with_flags(path, flags) {
        Ok(connection) => connection,
        Err(_) => return vec![ExistingAccountEvidence::Unknown],
    };
    if connection.busy_timeout(Duration::from_millis(250)).is_err() {
        return vec![ExistingAccountEvidence::Unknown];
    }
    scan(&connection).unwrap_or_else(|_| vec![ExistingAccountEvidence::Unknown])
}

enum ExistingFile {
    Missing,
    Safe,
    Unsafe,
}

fn safe_existing_file(path: &Path) -> ExistingFile {
    if path.to_str().is_none() {
        return ExistingFile::Unsafe;
    }
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            ExistingFile::Unsafe
        }
        Ok(_) => {
            for suffix in ["-wal", "-shm"] {
                let mut sidecar = path.as_os_str().to_os_string();
                sidecar.push(suffix);
                if matches!(
                    fs::symlink_metadata(PathBuf::from(sidecar)),
                    Ok(metadata) if metadata.file_type().is_symlink()
                ) {
                    return ExistingFile::Unsafe;
                }
            }
            ExistingFile::Safe
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ExistingFile::Missing,
        Err(_) => ExistingFile::Unsafe,
    }
}

fn distinct_account_ids(
    connection: &Connection,
    query: &str,
) -> rusqlite::Result<Vec<ExistingAccountEvidence>> {
    let mut statement = connection.prepare(query)?;
    let account_ids = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    account_ids
        .into_iter()
        .map(|account_id| {
            if valid_opaque_id(&account_id) {
                Ok(ExistingAccountEvidence::AccountId(account_id))
            } else {
                Err(rusqlite::Error::InvalidQuery)
            }
        })
        .collect()
}

fn valid_opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ID_BYTES
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

fn valid_session_binding(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn uuid_like(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn usage_session_binding(installation_id: &str, account_id: &str, device_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"catalyst-usage-session-v1\0");
    hasher.update(installation_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(account_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(device_id.as_bytes());
    format!("{:x}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn paths(root: &Path) -> LegacyAccountEvidencePaths {
        LegacyAccountEvidencePaths::new(root, root.join("selected-channel"))
    }

    fn create_meeting_database(root: &Path, accounts: &[&str], schema_version: i64) -> PathBuf {
        let path = root.join("meetings").join("meeting-v1.sqlite3");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(&format!(
                "CREATE TABLE meetings(
                    meeting_id TEXT PRIMARY KEY NOT NULL,
                    account_id TEXT NOT NULL
                 ) STRICT;
                  PRAGMA user_version = {schema_version};",
            ))
            .unwrap();
        for (index, account_id) in accounts.iter().enumerate() {
            connection
                .execute(
                    "INSERT INTO meetings(meeting_id, account_id) VALUES (?1, ?2)",
                    params![format!("meeting-{index}"), account_id],
                )
                .unwrap();
        }
        path
    }

    fn create_home_database(root: &Path, accounts: &[&str]) -> PathBuf {
        let path = root
            .join("selected-channel")
            .join("home")
            .join("home-v1.sqlite3");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE home_conversations(account_id TEXT, thread_id TEXT);
                 CREATE TABLE home_side_conversations(account_id TEXT, thread_id TEXT);
                 CREATE TABLE home_preferences(account_id TEXT, selected_thread_id TEXT);
                 CREATE TABLE home_turn_snapshots(account_id TEXT, thread_id TEXT);",
            )
            .unwrap();
        for (index, account_id) in accounts.iter().enumerate() {
            connection
                .execute(
                    "INSERT INTO home_conversations(account_id, thread_id) VALUES (?1, ?2)",
                    params![account_id, format!("thread-{index}")],
                )
                .unwrap();
        }
        path
    }

    fn create_usage_database(root: &Path, installation_id: &str, bindings: &[String]) -> PathBuf {
        let path = root.join("model-usage-v1.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE usage_metadata(
                    key TEXT PRIMARY KEY NOT NULL,
                    value TEXT NOT NULL
                 ) STRICT;
                 CREATE TABLE usage_events(
                    event_id TEXT PRIMARY KEY NOT NULL,
                    session_binding TEXT NOT NULL
                 ) STRICT;
                 CREATE TABLE usage_quarantine(
                    event_id TEXT PRIMARY KEY NOT NULL,
                    session_binding TEXT NOT NULL
                 ) STRICT;",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO usage_metadata(key, value) VALUES ('installation_id', ?1)",
                [installation_id],
            )
            .unwrap();
        for (index, binding) in bindings.iter().enumerate() {
            connection
                .execute(
                    "INSERT INTO usage_events(event_id, session_binding) VALUES (?1, ?2)",
                    params![format!("event-{index}"), binding],
                )
                .unwrap();
        }
        path
    }

    fn account_ids(summary: &LegacyAccountEvidenceSummary) -> Vec<&str> {
        summary
            .evidence()
            .iter()
            .filter_map(|evidence| match evidence {
                ExistingAccountEvidence::AccountId(account_id) => Some(account_id.as_str()),
                ExistingAccountEvidence::Unknown => None,
            })
            .collect()
    }

    #[test]
    fn missing_databases_are_no_evidence_and_are_not_created() {
        let directory = tempfile::tempdir().unwrap();
        let scan_paths = paths(directory.path());

        let summary = scan_legacy_account_evidence(&scan_paths, None);

        assert!(summary.is_empty());
        assert!(!directory.path().join("meetings").exists());
        assert!(!directory.path().join("selected-channel").exists());
        assert!(!directory.path().join("model-usage-v1.sqlite3").exists());
    }

    #[test]
    fn combines_and_deduplicates_meeting_and_home_accounts() {
        let directory = tempfile::tempdir().unwrap();
        create_meeting_database(directory.path(), &["account-a"], 4);
        create_home_database(directory.path(), &["account-a", "account-b"]);

        let summary = scan_legacy_account_evidence(&paths(directory.path()), None);

        assert_eq!(account_ids(&summary), vec!["account-a", "account-b"]);
        assert!(!summary.has_unknown());
    }

    #[test]
    fn current_meeting_schema_is_scannable_for_legacy_account_evidence() {
        let directory = tempfile::tempdir().unwrap();
        create_meeting_database(directory.path(), &["account-current"], 5);

        let summary = scan_legacy_account_evidence(&paths(directory.path()), None);

        assert_eq!(account_ids(&summary), vec!["account-current"]);
        assert!(!summary.has_unknown());
    }

    #[test]
    fn matching_usage_binding_confirms_only_the_live_identity() {
        let directory = tempfile::tempdir().unwrap();
        let identity = LiveVerifiedUsageIdentity::new("account-a", "device-a").unwrap();
        let installation_id = "11111111-1111-4111-8111-111111111111";
        let binding =
            usage_session_binding(installation_id, identity.account_id(), identity.device_id());
        create_usage_database(directory.path(), installation_id, &[binding]);

        let summary = scan_legacy_account_evidence(&paths(directory.path()), Some(&identity));

        assert_eq!(account_ids(&summary), vec!["account-a"]);
        assert!(!summary.has_unknown());
    }

    #[test]
    fn anonymous_or_mismatched_usage_binding_is_unknown() {
        let directory = tempfile::tempdir().unwrap();
        let installation_id = "11111111-1111-4111-8111-111111111111";
        let binding = usage_session_binding(installation_id, "account-b", "device-b");
        create_usage_database(directory.path(), installation_id, &[binding]);
        let identity = LiveVerifiedUsageIdentity::new("account-a", "device-a").unwrap();

        let without_identity = scan_legacy_account_evidence(&paths(directory.path()), None);
        let mismatched = scan_legacy_account_evidence(&paths(directory.path()), Some(&identity));

        assert!(without_identity.has_unknown());
        assert!(mismatched.has_unknown());
        assert!(account_ids(&mismatched).is_empty());
    }

    #[test]
    fn malformed_schema_and_non_utf8_account_are_unknown() {
        let directory = tempfile::tempdir().unwrap();
        let meeting_path = create_meeting_database(directory.path(), &[], 4);
        let connection = Connection::open(&meeting_path).unwrap();
        connection
            .execute(
                "INSERT INTO meetings(meeting_id, account_id)
                 VALUES ('meeting-invalid', CAST(x'ff' AS TEXT))",
                [],
            )
            .unwrap();
        drop(connection);
        let home_path = create_home_database(directory.path(), &[]);
        let connection = Connection::open(home_path).unwrap();
        connection
            .execute("DROP TABLE home_preferences", [])
            .unwrap();
        drop(connection);

        let summary = scan_legacy_account_evidence(&paths(directory.path()), None);

        assert!(summary.has_unknown());
        assert!(account_ids(&summary).is_empty());
    }

    #[test]
    fn scans_existing_databases_without_changing_or_creating_sidecars() {
        let directory = tempfile::tempdir().unwrap();
        let meeting_path = create_meeting_database(directory.path(), &["account-a"], 4);
        let before = fs::read(&meeting_path).unwrap();
        let wal = PathBuf::from(format!("{}-wal", meeting_path.display()));
        let shm = PathBuf::from(format!("{}-shm", meeting_path.display()));
        assert!(!wal.exists());
        assert!(!shm.exists());

        let summary = scan_legacy_account_evidence(&paths(directory.path()), None);

        assert_eq!(account_ids(&summary), vec!["account-a"]);
        assert_eq!(fs::read(&meeting_path).unwrap(), before);
        assert!(!wal.exists());
        assert!(!shm.exists());
    }

    #[test]
    fn pure_summary_retains_unknown_and_deduplicates_ids() {
        let sources = vec![
            vec![
                ExistingAccountEvidence::AccountId("account-b".to_string()),
                ExistingAccountEvidence::AccountId("account-a".to_string()),
            ],
            vec![
                ExistingAccountEvidence::AccountId("account-a".to_string()),
                ExistingAccountEvidence::Unknown,
            ],
        ];

        let summary = summarize_legacy_account_evidence(&sources);

        assert_eq!(account_ids(&summary), vec!["account-a", "account-b"]);
        assert!(summary.has_unknown());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_database_is_unknown_and_is_not_followed() {
        use std::os::unix::fs::symlink;

        let directory = tempfile::tempdir().unwrap();
        let target_root = tempfile::tempdir().unwrap();
        let target = create_meeting_database(target_root.path(), &["account-a"], 4);
        let meeting_path = directory.path().join("meetings").join("meeting-v1.sqlite3");
        fs::create_dir_all(meeting_path.parent().unwrap()).unwrap();
        symlink(target, meeting_path).unwrap();

        let summary = scan_legacy_account_evidence(&paths(directory.path()), None);

        assert!(summary.has_unknown());
        assert!(account_ids(&summary).is_empty());
    }
}
