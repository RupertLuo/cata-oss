//! Backend-owned task data selection. Runtime checks this policy before a data tool executes.
use super::*;
use catalyst_local_api::{
    TaskDataSourceOperation, TaskDataSourceResource, TaskDataSourceSelection, TaskDataSourceWrite,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::fs::{self, OpenOptions};
use std::path::Path;
use std::time::Duration;

impl LocalBackendCommandPort {
    pub(crate) fn inherit_task_data_sources(
        &self,
        origin: &str,
        child: &str,
    ) -> Result<(), ApiCommandError> {
        let Some(parent_access) = self.require_owned_thread(origin)? else {
            return Ok(());
        };
        let child_access = self.require_owned_thread(child)?.ok_or_else(unavailable)?;
        if parent_access.owner != child_access.owner || origin == child {
            return Err(unavailable());
        }
        self.ensure_active_epoch(parent_access.epoch)?;
        let root = parent_access
            .registry
            .path()
            .parent()
            .ok_or_else(unavailable)?;
        let connection = open_store(&root.join("task-data-sources-v1.sqlite3"))?;
        let key = |id: &str| {
            format!(
                "{:x}",
                Sha256::digest(format!(
                    "{}\0{id}",
                    parent_access.owner.owner_namespace_id()
                ))
            )
        };
        connection
            .execute(
                "INSERT INTO parents VALUES (?1,?2) ON CONFLICT(owner_thread) DO NOTHING",
                params![key(child), key(origin)],
            )
            .map_err(|_| unavailable())?;
        let parent: String = connection
            .query_row(
                "SELECT parent_owner_thread FROM parents WHERE owner_thread=?1",
                [key(child)],
                |row| row.get(0),
            )
            .map_err(|_| unavailable())?;
        if parent != key(origin) {
            return Err(unavailable());
        }
        self.ensure_active_epoch(parent_access.epoch)
    }

    pub(super) fn execute_task_data_sources(
        &self,
        thread_id: &str,
        operation: TaskDataSourceOperation,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        let access = self
            .require_owned_thread(thread_id)?
            .ok_or_else(unavailable)?;
        if !self.runtime.supports_task_data_sources() {
            return Err(ApiCommandError::stable(
                503,
                "task_data_sources_runtime_unsupported",
                "This Runtime cannot enforce task data sources. Update the Runtime before applying a selection.",
                None,
            ));
        }
        self.ensure_active_epoch(access.epoch)?;
        let root = access.registry.path().parent().ok_or_else(unavailable)?;
        let key = format!(
            "{:x}",
            Sha256::digest(format!(
                "{}\0{thread_id}",
                access.owner.owner_namespace_id()
            ))
        );
        let mut connection = open_store(&root.join("task-data-sources-v1.sqlite3"))?;
        let mut policy = match operation {
            TaskDataSourceOperation::Read => read_policy(&connection, &key)?,
            TaskDataSourceOperation::Write {
                request_id,
                request,
            } => write_policy(&mut connection, &key, &request_id, request)?,
            TaskDataSourceOperation::Check {
                namespace,
                name,
                mcp_server,
            } => {
                if name.len() > 256
                    || namespace.as_ref().is_some_and(|v| v.len() > 256)
                    || mcp_server.as_ref().is_some_and(|v| v.len() > 256)
                {
                    return Err(invalid_request("Invalid tool identity."));
                }
                let mut policy = read_policy(&connection, &key)?;
                policy.allowed = Some(allowed(
                    &policy.selection,
                    namespace.as_deref(),
                    &name,
                    mcp_server.as_deref(),
                ));
                policy
            }
        };
        policy.selection.disabled_mcp_servers.sort();
        self.ensure_active_epoch(access.epoch)?;
        Ok(ApiCommandResult::TaskDataSources(policy))
    }
}
fn unavailable() -> ApiCommandError {
    ApiCommandError::stable(
        503,
        "task_data_sources_unavailable",
        "Task data selection is unavailable; data tools must not continue without checking it.",
        None,
    )
}
fn conflict() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "task_data_sources_conflict",
        "The task selection changed. Reload before applying another change.",
        None,
    )
}
fn open_store(path: &Path) -> Result<Connection, ApiCommandError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
            return Err(unavailable());
        }
        Ok(_) => {}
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
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(unavailable()),
            }
        }
        Err(_) => return Err(unavailable()),
    }
    let mut connection = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| unavailable())?;
    connection
        .busy_timeout(Duration::from_secs(2))
        .map_err(|_| unavailable())?;
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| unavailable())?;
    let version: u32 = tx
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|_| unavailable())?;
    match version {
        0 => tx.execute_batch("CREATE TABLE selections (owner_thread TEXT PRIMARY KEY, revision INTEGER NOT NULL, selection TEXT NOT NULL) STRICT; CREATE TABLE parents (owner_thread TEXT PRIMARY KEY, parent_owner_thread TEXT NOT NULL) STRICT; CREATE TABLE receipts (owner_thread TEXT NOT NULL, request_hash TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(owner_thread, request_hash)) STRICT; PRAGMA user_version=1;").map_err(|_| unavailable())?,
        1 => {}, _ => return Err(unavailable()),
    }
    tx.commit().map_err(|_| unavailable())?;
    Ok(connection)
}
fn read_policy(
    connection: &Connection,
    key: &str,
) -> Result<TaskDataSourceResource, ApiCommandError> {
    read_policy_depth(connection, key, 0)
}
fn read_policy_depth(
    connection: &Connection,
    key: &str,
    depth: u8,
) -> Result<TaskDataSourceResource, ApiCommandError> {
    if depth > 8 {
        return Err(unavailable());
    }
    let mut result = read_local_policy(connection, key)?;
    let parent = connection
        .query_row(
            "SELECT parent_owner_thread FROM parents WHERE owner_thread=?1",
            [key],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|_| unavailable())?;
    if let Some(parent) = parent {
        let inherited = read_policy_depth(connection, &parent, depth + 1)?.selection;
        result.selection.market_data &= inherited.market_data;
        result.selection.web_search &= inherited.web_search;
        result.selection.research &= inherited.research;
        result
            .selection
            .disabled_mcp_servers
            .extend(inherited.disabled_mcp_servers);
        result.selection.disabled_mcp_servers.sort();
        result.selection.disabled_mcp_servers.dedup();
    }
    Ok(result)
}
fn read_local_policy(
    connection: &Connection,
    key: &str,
) -> Result<TaskDataSourceResource, ApiCommandError> {
    let stored = connection
        .query_row(
            "SELECT revision, selection FROM selections WHERE owner_thread=?1",
            [key],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|_| unavailable())?;
    let Some((stored_revision, data)) = stored else {
        return Ok(TaskDataSourceResource {
            revision: 0,
            selection: TaskDataSourceSelection::default(),
            allowed: None,
        });
    };
    let revision = u64::try_from(stored_revision).map_err(|_| unavailable())?;
    if data.len() > 16384 {
        return Err(unavailable());
    }
    let mut selection = serde_json::from_str(&data).map_err(|_| unavailable())?;
    validate(&mut selection).map_err(|_| unavailable())?;
    Ok(TaskDataSourceResource {
        revision,
        selection,
        allowed: None,
    })
}
fn validate(selection: &mut TaskDataSourceSelection) -> Result<(), ApiCommandError> {
    if selection.disabled_mcp_servers.len() > 64
        || selection.disabled_mcp_servers.iter().any(|v| {
            v.is_empty()
                || v.len() > 128
                || !v
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
        })
    {
        return Err(invalid_request("Invalid data source selection."));
    }
    selection.disabled_mcp_servers.sort();
    selection.disabled_mcp_servers.dedup();
    Ok(())
}
fn write_policy(
    connection: &mut Connection,
    key: &str,
    request_id: &str,
    mut request: TaskDataSourceWrite,
) -> Result<TaskDataSourceResource, ApiCommandError> {
    if request_id.is_empty() || request_id.len() > 256 {
        return Err(invalid_request("Invalid request ID."));
    }
    validate(&mut request.selection)?;
    let fingerprint = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&request).map_err(|_| unavailable())?)
    );
    let request_hash = format!("{:x}", Sha256::digest(request_id));
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| unavailable())?;
    let receipt = tx
        .query_row(
            "SELECT fingerprint, result FROM receipts WHERE owner_thread=?1 AND request_hash=?2",
            params![key, request_hash],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|_| unavailable())?;
    if let Some((original, result)) = receipt {
        if original != fingerprint {
            return Err(conflict());
        }
        return serde_json::from_str(&result).map_err(|_| unavailable());
    }
    let current = read_policy(&tx, key)?;
    if current.revision != request.expected_revision {
        return Err(conflict());
    }
    let result = TaskDataSourceResource {
        revision: current.revision.checked_add(1).ok_or_else(unavailable)?,
        selection: request.selection,
        allowed: None,
    };
    tx.execute("INSERT INTO selections VALUES (?1,?2,?3) ON CONFLICT(owner_thread) DO UPDATE SET revision=excluded.revision,selection=excluded.selection", params![key, i64::try_from(result.revision).map_err(|_| unavailable())?, serde_json::to_string(&result.selection).map_err(|_| unavailable())?]).map_err(|_| unavailable())?;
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
fn allowed(
    selection: &TaskDataSourceSelection,
    namespace: Option<&str>,
    name: &str,
    mcp: Option<&str>,
) -> bool {
    if namespace == Some("market_data") && !selection.market_data {
        return false;
    }
    if matches!(namespace, Some("catalyst_web" | "web")) && !selection.web_search {
        return false;
    }
    if let Some(server) = mcp {
        if selection
            .disabled_mcp_servers
            .iter()
            .any(|disabled| disabled == server)
        {
            return false;
        }
        if matches!(server, "cata_news" | "cata-private-markets") && !selection.research {
            return false;
        }
        if server == "cata_browser" && !selection.web_search {
            return false;
        }
    }
    // Plain names are also used by provider-compatible native tool routing.
    if (name.starts_with("market_data.") || name == "market_data_query") && !selection.market_data {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn source_selection_is_durable_scoped_and_replay_safe() {
        let temp = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(temp.path())
            .unwrap()
            .join("sources.sqlite3");
        let mut connection = open_store(&path).unwrap();
        let mut selection = TaskDataSourceSelection::default();
        selection.market_data = false;
        selection.web_search = false;
        selection.research = false;
        selection.disabled_mcp_servers = vec!["bloomberg".into()];
        let request = TaskDataSourceWrite {
            expected_revision: 0,
            selection: selection.clone(),
        };
        assert_eq!(
            write_policy(
                &mut connection,
                "owner-a-thread",
                "request-1",
                request.clone()
            )
            .unwrap()
            .revision,
            1
        );
        drop(connection);
        let mut connection = open_store(&path).unwrap();
        assert_eq!(
            write_policy(
                &mut connection,
                "owner-a-thread",
                "request-1",
                request.clone()
            )
            .unwrap()
            .revision,
            1
        );
        assert!(write_policy(&mut connection, "owner-a-thread", "request-2", request).is_err());
        assert_eq!(
            read_policy(&connection, "owner-a-thread")
                .unwrap()
                .selection,
            selection
        );
        assert!(
            read_policy(&connection, "owner-b-thread")
                .unwrap()
                .selection
                .market_data
        );
        assert!(!allowed(&selection, Some("market_data"), "query", None));
        assert!(!allowed(&selection, Some("catalyst_web"), "run", None));
        assert!(!allowed(&selection, None, "search", Some("bloomberg")));
        assert!(!allowed(&selection, None, "query", Some("cata_news")));
        assert!(!allowed(
            &selection,
            None,
            "vc_search",
            Some("cata-private-markets")
        ));
        assert!(allowed(&selection, None, "start", Some("cata_ppt_pro")));
        assert!(allowed(&selection, None, "read_file", None));
    }
    #[test]
    fn child_policy_keeps_live_parent_restrictions_and_rejects_cycles() {
        let temp = tempfile::tempdir().unwrap();
        let mut connection = open_store(
            &fs::canonicalize(temp.path())
                .unwrap()
                .join("policy.sqlite3"),
        )
        .unwrap();
        connection
            .execute("INSERT INTO parents VALUES ('child','parent')", [])
            .unwrap();
        let mut selection = TaskDataSourceSelection::default();
        selection.market_data = false;
        write_policy(
            &mut connection,
            "parent",
            "save-parent",
            TaskDataSourceWrite {
                expected_revision: 0,
                selection,
            },
        )
        .unwrap();
        assert!(
            !read_policy(&connection, "child")
                .unwrap()
                .selection
                .market_data
        );
        write_policy(
            &mut connection,
            "child",
            "save-child",
            TaskDataSourceWrite {
                expected_revision: 0,
                selection: TaskDataSourceSelection::default(),
            },
        )
        .unwrap();
        assert!(
            !read_policy(&connection, "child")
                .unwrap()
                .selection
                .market_data
        );
        connection
            .execute("INSERT INTO parents VALUES ('parent','child')", [])
            .unwrap();
        assert!(read_policy(&connection, "child").is_err());
    }
}
