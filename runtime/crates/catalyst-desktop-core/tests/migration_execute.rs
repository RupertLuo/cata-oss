use std::fs;

use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::migration::{
    LegacyHistoryService, MigrationAction, MigrationEntityKind, MigrationExecutor,
    MigrationPayload, MigrationPlan, MigrationPlanItem, MigrationRunState, PlannedProject,
    PlannedSession, PlannedTask,
};
use rusqlite::params;

#[test]
fn imports_supported_entities_and_keeps_legacy_history_without_fabricating_turns() {
    let directory = tempfile::tempdir().unwrap();
    let project_root = directory.path().join("project");
    let codex_home = directory.path().join("codex-home");
    fs::create_dir(&project_root).unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let executor = MigrationExecutor::new(database.connection(), &codex_home);

    let report = executor
        .execute(&plan(&project_root, "task-title"))
        .unwrap();

    assert_eq!(report.state, MigrationRunState::CompletedWithSkips);
    assert_eq!(count(database.connection(), "projects"), 1);
    assert_eq!(count(database.connection(), "tasks"), 1);
    assert_eq!(
        count(database.connection(), "legacy_conversation_history"),
        1
    );
    assert_eq!(count(database.connection(), "thread_placements"), 1);
    assert_eq!(count(database.connection(), "migration_reminders"), 1);
    assert_eq!(count(database.connection(), "artifacts"), 0);
    let imported_rollout =
        codex_home.join("sessions/2026/06/04/rollout-2026-06-04T00-00-00-native-thread.jsonl");
    assert_eq!(
        fs::read_to_string(imported_rollout).unwrap(),
        native_rollout_contents()
    );
    let messages: String = database.connection().query_row(
        "SELECT messages_json FROM legacy_conversation_history WHERE source_session_id = 'legacy-session'",
        [],
        |row| row.get(0),
    ).unwrap();
    assert!(messages.contains("脱敏旧消息"));
    assert_eq!(
        database.connection().query_row(
            "SELECT COUNT(*) FROM legacy_conversation_history WHERE native_thread_id IS NOT NULL",
            [],
            |row| row.get::<_, i64>(0),
        ).unwrap(),
        0,
        "fallback history must not fabricate a native thread",
    );
    let legacy = LegacyHistoryService::new(database.connection());
    let histories = legacy.list().unwrap();
    assert_eq!(histories.len(), 1);
    assert!(histories[0].context_reselection_required);
    legacy
        .bind_continuation("legacy-session", "new-native-thread")
        .unwrap();
    let continued = legacy.list().unwrap();
    assert_eq!(
        continued[0].native_thread_id.as_deref(),
        Some("new-native-thread")
    );
    assert!(!continued[0].context_reselection_required);
    let placement: (Option<String>, Option<String>) = database.connection().query_row(
        "SELECT project_id, task_id FROM thread_placements WHERE thread_id = 'new-native-thread'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert!(placement.0.is_some());
    assert!(placement.1.is_some());
}

#[test]
fn resumes_after_a_recoverable_item_failure_and_does_not_duplicate_prior_imports() {
    let directory = tempfile::tempdir().unwrap();
    let project_root = directory.path().join("project");
    let codex_home = directory.path().join("codex-home");
    fs::create_dir(&project_root).unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    database
        .connection()
        .execute_batch(
            "CREATE TRIGGER fail_migration_task BEFORE INSERT ON tasks
         WHEN NEW.title = 'trigger-failure'
         BEGIN SELECT RAISE(ABORT, 'forced migration failure'); END;",
        )
        .unwrap();
    let executor = MigrationExecutor::new(database.connection(), &codex_home);

    assert!(
        executor
            .execute(&plan(&project_root, "trigger-failure"))
            .is_err()
    );
    assert_eq!(
        executor.status().unwrap().state,
        MigrationRunState::FailedRecoverable
    );
    assert_eq!(count(database.connection(), "projects"), 1);
    assert_eq!(count(database.connection(), "tasks"), 0);
    database
        .connection()
        .execute_batch("DROP TRIGGER fail_migration_task")
        .unwrap();

    let recovered = executor
        .execute(&plan(&project_root, "trigger-failure"))
        .unwrap();
    assert_eq!(recovered.state, MigrationRunState::CompletedWithSkips);
    assert_eq!(count(database.connection(), "projects"), 1);
    assert_eq!(count(database.connection(), "tasks"), 1);
    assert_eq!(
        database
            .connection()
            .query_row(
                "SELECT attempt_count FROM migration_items WHERE import_key = 'project:project-1'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        1,
    );
}

#[test]
fn terminal_journal_prevents_rescanning_even_when_the_old_source_still_exists() {
    let directory = tempfile::tempdir().unwrap();
    let project_root = directory.path().join("project");
    let later_root = directory.path().join("later-project");
    let codex_home = directory.path().join("codex-home");
    fs::create_dir(&project_root).unwrap();
    fs::create_dir(&later_root).unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let executor = MigrationExecutor::new(database.connection(), &codex_home);
    let first = executor
        .execute(&plan(&project_root, "task-title"))
        .unwrap();
    let mut changed = plan(&later_root, "later-task");
    changed.source_root = "the-old-app-is-still-installed".to_string();

    let replay = executor.execute(&changed).unwrap();

    assert_eq!(replay, first);
    assert_eq!(count(database.connection(), "projects"), 1);
    assert_eq!(count(database.connection(), "tasks"), 1);
}

#[test]
fn fatal_source_errors_create_a_terminal_report_without_partial_imports() {
    let directory = tempfile::tempdir().unwrap();
    let codex_home = directory.path().join("codex-home");
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let executor = MigrationExecutor::new(database.connection(), &codex_home);
    let fatal = MigrationPlan {
        source_root: "legacy-root".to_string(),
        items: vec![MigrationPlanItem {
            import_key: "source:state".to_string(),
            entity_kind: MigrationEntityKind::Source,
            source_id: "state".to_string(),
            action: MigrationAction::Error,
            reason_code: Some("CORRUPT_JSON".to_string()),
            payload: None,
        }],
    };

    let report = executor.execute(&fatal).unwrap();

    assert_eq!(report.state, MigrationRunState::FailedTerminal);
    assert_eq!(count(database.connection(), "projects"), 0);
    assert_eq!(count(database.connection(), "tasks"), 0);
}

fn plan(project_root: &std::path::Path, task_title: &str) -> MigrationPlan {
    let rollout = project_root.parent().unwrap().join("legacy-rollout.jsonl");
    fs::write(&rollout, native_rollout_contents()).unwrap();
    MigrationPlan {
        source_root: "legacy-root".to_string(),
        items: vec![
            MigrationPlanItem {
                import_key: "project:project-1".to_string(),
                entity_kind: MigrationEntityKind::Project,
                source_id: "project-1".to_string(),
                action: MigrationAction::Migrate,
                reason_code: None,
                payload: Some(MigrationPayload::Project(PlannedProject {
                    source_id: "project-1".to_string(),
                    name: "旧项目".to_string(),
                    root: project_root.to_string_lossy().into_owned(),
                    created_at: None,
                })),
            },
            MigrationPlanItem {
                import_key: "task:task-1".to_string(),
                entity_kind: MigrationEntityKind::Task,
                source_id: "task-1".to_string(),
                action: MigrationAction::Migrate,
                reason_code: None,
                payload: Some(MigrationPayload::Task(PlannedTask {
                    source_id: "task-1".to_string(),
                    source_project_id: "project-1".to_string(),
                    source_parent_task_id: None,
                    title: task_title.to_string(),
                    created_at: None,
                    updated_at: None,
                })),
            },
            MigrationPlanItem {
                import_key: "session:native-session".to_string(),
                entity_kind: MigrationEntityKind::Session,
                source_id: "native-session".to_string(),
                action: MigrationAction::Migrate,
                reason_code: None,
                payload: Some(MigrationPayload::Session(session(
                    "native-session",
                    Some("native-thread"),
                    Some(rollout.to_string_lossy().into_owned()),
                    false,
                    vec![],
                ))),
            },
            MigrationPlanItem {
                import_key: "session:legacy-session".to_string(),
                entity_kind: MigrationEntityKind::Session,
                source_id: "legacy-session".to_string(),
                action: MigrationAction::Fallback,
                reason_code: Some("THREAD_FALLBACK_AND_CONTEXT_RESELECT_REQUIRED".to_string()),
                payload: Some(MigrationPayload::Session(session(
                    "legacy-session",
                    None,
                    None,
                    true,
                    vec![serde_json::json!({"role":"user","text":"脱敏旧消息"})],
                ))),
            },
            MigrationPlanItem {
                import_key: "legacy-evidence:file:file-1".to_string(),
                entity_kind: MigrationEntityKind::EvidenceFs,
                source_id: "file-1".to_string(),
                action: MigrationAction::Skip,
                reason_code: Some("EVIDENCE_FS_UNSUPPORTED".to_string()),
                payload: None,
            },
        ],
    }
}

fn native_rollout_contents() -> &'static str {
    "{\"timestamp\":\"2026-06-04T00:00:00.000Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"native-thread\",\"cwd\":\"fixture\"}}\n"
}

fn session(
    id: &str,
    thread_id: Option<&str>,
    thread_path: Option<String>,
    reselection: bool,
    messages: Vec<serde_json::Value>,
) -> PlannedSession {
    let compatible = thread_path.is_some();
    PlannedSession {
        source_id: id.to_string(),
        name: format!("{id} title"),
        source_project_id: Some("project-1".to_string()),
        source_task_id: Some("task-1".to_string()),
        thread_id: thread_id.map(str::to_string),
        thread_path,
        resume_compatible: compatible,
        legacy_messages: messages,
        context_mode: if reselection {
            "selected"
        } else {
            "workspace_all"
        }
        .to_string(),
        context_reselection_required: reselection,
        entry_point: Some("project_conversation".to_string()),
        quickstart_id: None,
        created_at: None,
        updated_at: None,
    }
}

fn count(connection: &rusqlite::Connection, table: &str) -> i64 {
    connection
        .query_row(&format!("SELECT COUNT(*) FROM {table}"), params![], |row| {
            row.get(0)
        })
        .unwrap()
}
