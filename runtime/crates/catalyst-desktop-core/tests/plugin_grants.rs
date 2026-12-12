use catalyst_desktop_core::application::ports::plugin_grant_repository::{
    AcceptedPluginGrantRun, PluginGrantRepository, PluginGrantRepositoryError,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::plugins::{ExternalCapabilityGrant, GrantScope};
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::infrastructure::sqlite::plugin_grant_repository::SqlitePluginGrantRepository;

fn grant(root: &str, scope: GrantScope) -> ExternalCapabilityGrant {
    ExternalCapabilityGrant::new("workspace-tools", "2.1.0", root, scope).unwrap()
}

#[test]
fn thread_defaults_replace_atomically_with_monotonic_revision() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqlitePluginGrantRepository::new(database.connection());
    let thread_id = ThreadId::new("thread-plugins");

    let empty = repository.read(&thread_id).unwrap();
    assert_eq!(empty.revision, 0);
    assert!(empty.grants.is_empty());

    let saved = repository
        .replace_thread_defaults(
            &thread_id,
            0,
            &[
                grant("mail.send", GrantScope::ThreadDefault),
                grant("drive.read", GrantScope::ThreadDefault),
                grant("drive.read", GrantScope::ThreadDefault),
            ],
            100,
        )
        .unwrap();
    assert_eq!(saved.revision, 1);
    assert_eq!(saved.grants.len(), 2);
    assert_eq!(saved.grants[0].capability_root_id, "drive.read");

    assert_eq!(
        repository
            .replace_thread_defaults(&thread_id, 0, &[], 101)
            .unwrap_err(),
        PluginGrantRepositoryError::StaleRevision {
            current_revision: 1
        }
    );
    assert_eq!(repository.read(&thread_id).unwrap(), saved);
}

#[test]
fn thread_storage_rejects_turn_only_grants_and_new_rows_leave_legacy_member_null() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqlitePluginGrantRepository::new(database.connection());
    let thread_id = ThreadId::new("thread-team-plugins");

    assert_eq!(
        repository
            .replace_thread_defaults(
                &thread_id,
                0,
                &[grant("drive.read", GrantScope::TurnOnly)],
                100,
            )
            .unwrap_err(),
        PluginGrantRepositoryError::TurnOnlyGrantNotPersistable
    );

    repository
        .replace_thread_defaults(
            &thread_id,
            0,
            &[grant("drive.read", GrantScope::ThreadDefault)],
            101,
        )
        .unwrap();
    let stored_member = database
        .connection()
        .query_row(
            "SELECT member_id FROM thread_plugin_grants WHERE thread_id = ?1",
            [thread_id.as_str()],
            |row| row.get::<_, Option<String>>(0),
        )
        .unwrap();
    assert_eq!(stored_member, None);
}

#[test]
fn historical_member_assignments_are_ignored_by_runtime_snapshots() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let connection = database.connection();
    connection
        .execute(
            "INSERT INTO thread_plugin_grant_state(thread_id, revision, updated_at)
             VALUES ('legacy-thread', 1, 100)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO thread_plugin_grants(
                thread_id, ordinal, plugin_id, plugin_version, capability_root_id, member_id
             ) VALUES ('legacy-thread', 0, 'workspace-tools', '2.1.0', 'drive.read',
                       'legacy-member')",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO thread_plugin_grants(
                thread_id, ordinal, plugin_id, plugin_version, capability_root_id, member_id
             ) VALUES ('legacy-thread', 1, 'workspace-tools', '2.1.0', 'drive.read',
                       'second-legacy-member')",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO turn_plugin_grant_runs(turn_id, thread_id, accepted_at)
             VALUES ('legacy-turn', 'legacy-thread', 101)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO turn_plugin_grants(
                turn_id, ordinal, plugin_id, plugin_version, capability_root_id, grant_scope,
                member_id
             ) VALUES ('legacy-turn', 0, 'workspace-tools', '2.1.0', 'drive.read', 'turnOnly',
                       'legacy-member')",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO turn_plugin_grants(
                turn_id, ordinal, plugin_id, plugin_version, capability_root_id, grant_scope,
                member_id
             ) VALUES ('legacy-turn', 1, 'workspace-tools', '2.1.0', 'drive.read', 'turnOnly',
                       'second-legacy-member')",
            [],
        )
        .unwrap();

    let repository = SqlitePluginGrantRepository::new(connection);
    assert_eq!(
        repository
            .read(&ThreadId::new("legacy-thread"))
            .unwrap()
            .grants,
        vec![grant("drive.read", GrantScope::ThreadDefault)]
    );
    assert_eq!(
        repository.run("legacy-turn").unwrap().unwrap().grants,
        vec![grant("drive.read", GrantScope::TurnOnly)]
    );
}

#[test]
fn accepted_turn_freezes_exact_grants_idempotently_without_sensitive_bodies() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite3");
    let database = WorkspaceDatabase::open(&path).unwrap();
    let repository = SqlitePluginGrantRepository::new(database.connection());
    let run = AcceptedPluginGrantRun {
        turn_id: "turn-1".into(),
        thread_id: ThreadId::new("thread-1"),
        grants: vec![grant("drive.read", GrantScope::TurnOnly)],
        accepted_at: 200,
    };

    repository.record_accepted(&run).unwrap();
    repository.record_accepted(&run).unwrap();
    let stored_member = database
        .connection()
        .query_row(
            "SELECT member_id FROM turn_plugin_grants WHERE turn_id = ?1",
            [&run.turn_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .unwrap();
    assert_eq!(stored_member, None);
    let snapshot = repository.run("turn-1").unwrap().unwrap();
    assert_eq!(snapshot.thread_id, run.thread_id);
    assert_eq!(snapshot.grants, run.grants);
    drop(database);

    let bytes = std::fs::read(path).unwrap();
    let searchable = String::from_utf8_lossy(&bytes);
    assert!(!searchable.contains("PLUGIN PROMPT INJECTION BODY"));
    assert!(!searchable.contains("authorization"));
    assert!(!searchable.contains("credential"));
    assert!(!searchable.contains("tool_result_body"));
}

#[test]
fn accepted_turn_rejects_a_retry_with_different_exact_grants() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqlitePluginGrantRepository::new(database.connection());
    let run = AcceptedPluginGrantRun {
        turn_id: "turn-conflict".into(),
        thread_id: ThreadId::new("thread-1"),
        grants: vec![grant("drive.read", GrantScope::TurnOnly)],
        accepted_at: 200,
    };
    repository.record_accepted(&run).unwrap();

    let conflicting = AcceptedPluginGrantRun {
        grants: vec![grant("mail.send", GrantScope::TurnOnly)],
        ..run
    };
    assert_eq!(
        repository.record_accepted(&conflicting).unwrap_err(),
        PluginGrantRepositoryError::ConflictingTurn
    );
}

#[test]
fn accepted_turn_retry_is_idempotent_for_reverse_sorted_grants() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqlitePluginGrantRepository::new(database.connection());
    let run = AcceptedPluginGrantRun {
        turn_id: "turn-reverse-order".into(),
        thread_id: ThreadId::new("thread-1"),
        grants: vec![
            grant("mail.send", GrantScope::TurnOnly),
            grant("drive.read", GrantScope::TurnOnly),
        ],
        accepted_at: 200,
    };

    repository.record_accepted(&run).unwrap();
    repository.record_accepted(&run).unwrap();

    let snapshot = repository.run(&run.turn_id).unwrap().unwrap();
    assert_eq!(
        snapshot.grants,
        vec![
            grant("drive.read", GrantScope::TurnOnly),
            grant("mail.send", GrantScope::TurnOnly),
        ]
    );
    let persisted = database
        .connection()
        .prepare(
            "SELECT capability_root_id FROM turn_plugin_grants
             WHERE turn_id = ?1 ORDER BY ordinal",
        )
        .unwrap()
        .query_map([&run.turn_id], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(persisted, vec!["drive.read", "mail.send"]);
}

#[test]
fn accepted_turn_canonicalizes_duplicate_ordinary_grants() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqlitePluginGrantRepository::new(database.connection());
    let ordinary = grant("drive.read", GrantScope::TurnOnly);
    let run = AcceptedPluginGrantRun {
        turn_id: "turn-duplicate-grants".into(),
        thread_id: ThreadId::new("thread-1"),
        grants: vec![ordinary.clone(), ordinary.clone()],
        accepted_at: 200,
    };

    repository.record_accepted(&run).unwrap();
    repository.record_accepted(&run).unwrap();

    let snapshot = repository.run(&run.turn_id).unwrap().unwrap();
    assert_eq!(snapshot.grants, vec![ordinary]);
    let persisted_count = database
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM turn_plugin_grants WHERE turn_id = ?1",
            [&run.turn_id],
            |row| row.get::<_, i64>(0),
        )
        .unwrap();
    assert_eq!(persisted_count, 1);
}

#[test]
fn plugin_update_changes_only_a_later_accepted_turn() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqlitePluginGrantRepository::new(database.connection());
    let old_grant = grant("drive.read", GrantScope::TurnOnly);
    let new_grant = ExternalCapabilityGrant {
        version: "2.2.0".into(),
        ..old_grant.clone()
    };

    repository
        .record_accepted(&AcceptedPluginGrantRun {
            turn_id: "turn-before-update".into(),
            thread_id: ThreadId::new("thread-1"),
            grants: vec![old_grant.clone()],
            accepted_at: 200,
        })
        .unwrap();
    repository
        .record_accepted(&AcceptedPluginGrantRun {
            turn_id: "turn-after-update".into(),
            thread_id: ThreadId::new("thread-1"),
            grants: vec![new_grant.clone()],
            accepted_at: 201,
        })
        .unwrap();

    assert_eq!(
        repository
            .run("turn-before-update")
            .unwrap()
            .unwrap()
            .grants,
        vec![old_grant]
    );
    assert_eq!(
        repository.run("turn-after-update").unwrap().unwrap().grants,
        vec![new_grant]
    );
}

#[test]
fn disabling_a_plugin_preserves_the_active_turn_snapshot_and_blocks_future_defaults() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqlitePluginGrantRepository::new(database.connection());
    let thread_id = ThreadId::new("thread-disable");
    let active = grant("drive.read", GrantScope::ThreadDefault);
    let defaults = repository
        .replace_thread_defaults(&thread_id, 0, std::slice::from_ref(&active), 100)
        .unwrap();
    repository
        .record_accepted(&AcceptedPluginGrantRun {
            turn_id: "active-turn".into(),
            thread_id: thread_id.clone(),
            grants: vec![active.clone()],
            accepted_at: 101,
        })
        .unwrap();

    let disabled = repository
        .replace_thread_defaults(&thread_id, defaults.revision, &[], 102)
        .unwrap();

    assert!(disabled.grants.is_empty());
    assert_eq!(
        repository.run("active-turn").unwrap().unwrap().grants,
        vec![active]
    );
}
