use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use catalyst_local_api::{TodoItemResource, TodoListResource, TodoPortError};
use serde::{Deserialize, Serialize};

use super::validation::{validate_account_id, validate_items};

const TODO_SCHEMA_VERSION: u32 = 1;

pub(super) struct TodoStore {
    path: PathBuf,
    current: Mutex<StoredTodos>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StoredTodos {
    schema_version: u32,
    accounts: BTreeMap<String, TodoListResource>,
}

impl TodoStore {
    pub(super) fn open(path: PathBuf) -> Result<Self, TodoPortError> {
        let backup = path.with_extension("json.previous");
        if !path.exists() && backup.exists() {
            fs::rename(&backup, &path).map_err(|_| TodoPortError::invalid_storage())?;
        } else if path.exists() && backup.exists() {
            let _ = fs::remove_file(backup);
        }
        let current = if path.exists() {
            let bytes = fs::read(&path).map_err(|_| TodoPortError::invalid_storage())?;
            let stored: StoredTodos =
                serde_json::from_slice(&bytes).map_err(|_| TodoPortError::invalid_storage())?;
            validate_stored(&stored)?;
            stored
        } else {
            StoredTodos {
                schema_version: TODO_SCHEMA_VERSION,
                accounts: BTreeMap::new(),
            }
        };
        Ok(Self {
            path,
            current: Mutex::new(current),
        })
    }

    pub(super) fn read(&self, account_id: &str) -> Result<TodoListResource, TodoPortError> {
        validate_account_id(account_id)?;
        Ok(lock(&self.current)
            .accounts
            .get(account_id)
            .cloned()
            .unwrap_or_default())
    }

    pub(super) fn commit(
        &self,
        account_id: &str,
        expected_revision: u64,
        items: Vec<TodoItemResource>,
    ) -> Result<TodoListResource, TodoPortError> {
        validate_account_id(account_id)?;
        validate_items(&items)?;
        let mut stored = lock(&self.current);
        let current = stored.accounts.get(account_id).cloned().unwrap_or_default();
        if current.revision != expected_revision {
            return Err(TodoPortError::revision_conflict());
        }
        let next = TodoListResource {
            revision: current
                .revision
                .checked_add(1)
                .ok_or_else(TodoPortError::invalid_storage)?,
            items,
        };
        stored.accounts.insert(account_id.to_string(), next.clone());
        if let Err(error) = persist(&self.path, &stored) {
            stored.accounts.insert(account_id.to_string(), current);
            return Err(error);
        }
        Ok(next)
    }
}

fn validate_stored(stored: &StoredTodos) -> Result<(), TodoPortError> {
    if stored.schema_version != TODO_SCHEMA_VERSION {
        return Err(TodoPortError::invalid_storage());
    }
    for (account, resource) in &stored.accounts {
        validate_account_id(account).map_err(|_| TodoPortError::invalid_storage())?;
        if resource.revision == 0 {
            return Err(TodoPortError::invalid_storage());
        }
        validate_items(&resource.items).map_err(|_| TodoPortError::invalid_storage())?;
    }
    Ok(())
}

fn persist(path: &Path, stored: &StoredTodos) -> Result<(), TodoPortError> {
    let parent = path.parent().ok_or_else(TodoPortError::invalid_storage)?;
    fs::create_dir_all(parent).map_err(|_| TodoPortError::unavailable())?;
    let bytes = serde_json::to_vec_pretty(stored).map_err(|_| TodoPortError::invalid_storage())?;
    let mut temporary = tempfile::Builder::new()
        .prefix(".catalyst-todos-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(|_| TodoPortError::unavailable())?;
    temporary
        .write_all(&bytes)
        .and_then(|()| temporary.as_file().sync_all())
        .map_err(|_| TodoPortError::unavailable())?;
    let backup = path.with_extension("json.previous");
    if backup.exists() {
        fs::remove_file(&backup).map_err(|_| TodoPortError::unavailable())?;
    }
    let had_current = path.exists();
    if had_current {
        fs::rename(path, &backup).map_err(|_| TodoPortError::unavailable())?;
    }
    if temporary.persist(path).is_err() {
        if had_current {
            let _ = fs::rename(&backup, path);
        }
        return Err(TodoPortError::unavailable());
    }
    if had_current {
        let _ = fs::remove_file(backup);
    }
    Ok(())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_legacy_items_without_completed_at() {
        let stored: StoredTodos = serde_json::from_str(
            r#"{
                "schemaVersion": 1,
                "accounts": {
                    "account-1": {
                        "revision": 1,
                        "items": [{
                            "id": "todo-1",
                            "title": "产品评审",
                            "notes": null,
                            "completed": false,
                            "priority": "medium",
                            "startAt": null,
                            "endAt": null,
                            "dueAt": null,
                            "allDay": false,
                            "createdAt": "2026-09-02T09:00:00+08:00",
                            "updatedAt": "2026-09-02T09:00:00+08:00"
                        }]
                    }
                }
            }"#,
        )
        .expect("legacy todo storage should deserialize");

        assert_eq!(stored.accounts["account-1"].items[0].completed_at, None);
        assert_eq!(stored.accounts["account-1"].items[0].project, None);
        assert!(stored.accounts["account-1"].items[0].tags.is_empty());
        assert_eq!(stored.accounts["account-1"].items[0].parent_todo_id, None);
        assert_eq!(validate_stored(&stored), Ok(()));
        assert!(serde_json::to_value(stored)
            .expect("todo storage should serialize")
            ["accounts"]["account-1"]["items"][0]["completedAt"]
            .is_null());
    }

    fn item(id: &str) -> TodoItemResource {
        TodoItemResource {
            id: id.to_string(),
            title: "产品评审".to_string(),
            notes: None,
            completed: false,
            completed_at: None,
            project: None,
            tags: Vec::new(),
            parent_todo_id: None,
            priority: catalyst_local_api::TodoPriorityResource::Medium,
            start_at: None,
            end_at: None,
            due_at: None,
            all_day: false,
            created_at: "2026-09-02T09:00:00+08:00".to_string(),
            updated_at: "2026-09-02T09:00:00+08:00".to_string(),
        }
    }

    #[test]
    fn saves_and_reopens_independent_account_revisions() {
        let root = tempfile::tempdir().expect("temporary todo root");
        let path = root.path().join("todos.json");
        let store = TodoStore::open(path.clone()).expect("open empty store");
        let empty = TodoListResource::default();
        assert_eq!(store.read("account-a"), Ok(empty.clone()));
        let first = store
            .commit("account-a", empty.revision, vec![item("todo-a")])
            .expect("save first account");
        let second = store
            .commit("account-b", empty.revision, vec![item("todo-b")])
            .expect("save second account");
        let updated = store
            .commit("account-a", first.revision, vec![item("todo-a2")])
            .expect("update first account");
        drop(store);

        let reopened = TodoStore::open(path).expect("reopen persisted store");
        assert_eq!(reopened.read("account-a"), Ok(updated));
        assert_eq!(reopened.read("account-b"), Ok(second));
        assert_eq!(reopened.read("unknown-account"), Ok(empty));
    }

    #[test]
    fn completed_todo_survives_store_reopen() {
        let root = tempfile::tempdir().expect("temporary todo root");
        let path = root.path().join("todos.json");
        let store = TodoStore::open(path.clone()).expect("open empty store");
        let created = store
            .commit(
                "account-a",
                TodoListResource::default().revision,
                vec![item("todo-complete")],
            )
            .expect("create todo");
        assert!(!created.items[0].completed);

        let mut completed_item = created.items[0].clone();
        completed_item.completed = true;
        completed_item.completed_at = Some("2026-09-02T10:00:00+08:00".to_string());
        completed_item.updated_at = "2026-09-02T10:00:00+08:00".to_string();
        let completed = store
            .commit("account-a", created.revision, vec![completed_item.clone()])
            .expect("complete todo");
        assert_eq!(completed.revision, created.revision + 1);
        drop(store);

        let reopened = TodoStore::open(path).expect("reopen completed todo store");
        let restored = reopened.read("account-a").expect("read completed todo");
        assert_eq!(restored.revision, completed.revision);
        assert_eq!(restored.items, vec![completed_item]);
        assert_eq!(reopened.read("account-b"), Ok(TodoListResource::default()));
    }

    #[test]
    fn recovers_previous_file_when_current_is_missing() {
        let root = tempfile::tempdir().expect("temporary todo root");
        let path = root.path().join("todos.json");
        let backup = path.with_extension("json.previous");
        let store = TodoStore::open(path.clone()).expect("open empty store");
        let saved = store
            .commit(
                "account-a",
                TodoListResource::default().revision,
                vec![item("todo-a")],
            )
            .expect("persist todos");
        drop(store);
        fs::rename(&path, &backup).expect("simulate interrupted file replacement");

        let recovered = TodoStore::open(path.clone()).expect("recover previous store");
        assert_eq!(recovered.read("account-a"), Ok(saved));
        assert!(path.is_file());
        assert!(!backup.exists());
    }

    #[test]
    fn keeps_current_file_when_previous_also_exists() {
        let root = tempfile::tempdir().expect("temporary todo root");
        let path = root.path().join("todos.json");
        let backup = path.with_extension("json.previous");
        let store = TodoStore::open(path.clone()).expect("open empty store");
        let first = store
            .commit(
                "account-a",
                TodoListResource::default().revision,
                vec![item("todo-a")],
            )
            .expect("persist first revision");
        let previous = fs::read(&path).expect("read first revision");
        let current = store
            .commit("account-a", first.revision, vec![item("todo-current")])
            .expect("persist current revision");
        drop(store);
        fs::write(&backup, previous).expect("simulate pending backup cleanup");

        let reopened = TodoStore::open(path).expect("open authoritative current file");
        assert_eq!(reopened.read("account-a"), Ok(current));
        assert!(!backup.exists());
    }

    #[test]
    fn rejects_stale_revision_without_changing_memory_or_disk() {
        let root = tempfile::tempdir().expect("temporary todo root");
        let path = root.path().join("todos.json");
        let store = TodoStore::open(path.clone()).expect("open empty store");
        let initial_revision = store.read("account-a").expect("read revision").revision;
        let saved = store
            .commit("account-a", initial_revision, vec![item("todo-saved")])
            .expect("save newer revision");
        let before = fs::read(&path).expect("read persisted bytes");

        assert_eq!(
            store.commit("account-a", initial_revision, vec![item("todo-stale")]),
            Err(TodoPortError::revision_conflict())
        );
        assert_eq!(store.read("account-a"), Ok(saved));
        assert_eq!(fs::read(path).expect("read unchanged bytes"), before);
    }

    #[test]
    fn failed_persist_preserves_revision_and_items_and_allows_retry() {
        let root = tempfile::tempdir().expect("temporary todo root");
        let path = root.path().join("todos.json");
        let backup = path.with_extension("json.previous");
        let store = TodoStore::open(path.clone()).expect("open empty store");
        let saved = store
            .commit(
                "account-a",
                TodoListResource::default().revision,
                vec![item("todo-saved")],
            )
            .expect("save initial state");
        let before = fs::read(&path).expect("read initial persisted bytes");
        // A directory at the backup path deterministically rejects remove_file,
        // without relying on permissions or platform-specific access checks.
        fs::create_dir(&backup).expect("block backup replacement");
        assert_eq!(
            store.commit("account-a", saved.revision, vec![item("todo-unsaved")]),
            Err(TodoPortError::unavailable())
        );
        assert_eq!(store.read("account-a"), Ok(saved.clone()));
        assert_eq!(fs::read(&path).expect("read unchanged bytes"), before);
        fs::remove_dir(&backup).expect("unblock persistence");

        let retried = store
            .commit("account-a", saved.revision, vec![item("todo-retried")])
            .expect("retry with unchanged revision");
        assert_eq!(retried.revision, saved.revision + 1);
        drop(store);
        assert_eq!(
            TodoStore::open(path)
                .expect("reopen successful retry")
                .read("account-a"),
            Ok(retried)
        );
    }

    #[test]
    fn failed_first_write_preserves_empty_account_and_later_reopens() {
        let root = tempfile::tempdir().expect("temporary todo root");
        let parent = root.path().join("data");
        let path = parent.join("todos.json");
        let store = TodoStore::open(path.clone()).expect("open empty store");
        let empty = TodoListResource::default();
        fs::write(&parent, b"blocks directory creation").expect("block store directory");

        assert_eq!(
            store.commit("account-a", empty.revision, vec![item("todo-unsaved")]),
            Err(TodoPortError::unavailable())
        );
        assert_eq!(store.read("account-a"), Ok(empty.clone()));
        fs::remove_file(parent).expect("unblock store directory");
        let other = store
            .commit("account-b", empty.revision, vec![item("todo-b")])
            .expect("persist another account after failure");
        drop(store);

        let reopened = TodoStore::open(path).expect("reopen valid store after failure");
        assert_eq!(reopened.read("account-a"), Ok(empty));
        assert_eq!(reopened.read("account-b"), Ok(other));
    }
}
