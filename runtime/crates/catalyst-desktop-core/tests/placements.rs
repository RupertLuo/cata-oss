use catalyst_desktop_core::application::placement_service::{
    MovePlacementCommand, PlacementService, PlacementServiceError, ThreadActivity,
    ThreadActivityPort,
};
use catalyst_desktop_core::domain::placements::{PlacementTarget, ThreadId, ThreadPlacement};
use catalyst_desktop_core::domain::projects::ProjectId;
use catalyst_desktop_core::domain::tasks::TaskId;
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::infrastructure::sqlite::placement_repository::SqlitePlacementRepository;
use rusqlite::params;
use std::cell::Cell;

struct Activity(Cell<ThreadActivity>);

impl ThreadActivityPort for Activity {
    fn activity(&self, _thread_id: &ThreadId) -> ThreadActivity {
        self.0.get()
    }
}

fn seed_project(database: &WorkspaceDatabase) {
    database
        .connection()
        .execute(
            "INSERT INTO projects(id, display_name, root_path, created_at, updated_at) \
             VALUES ('project-a', 'A', 'C:/project-a', 1, 1)",
            [],
        )
        .unwrap();
    database
        .connection()
        .execute(
            "INSERT INTO tasks(id, project_id, title, created_at, updated_at) \
             VALUES ('task-a', 'project-a', 'Task', 1, 1)",
            [],
        )
        .unwrap();
}

fn service<'a>(
    database: &'a WorkspaceDatabase,
    activity: &'a Activity,
) -> PlacementService<SqlitePlacementRepository<'a>, &'a Activity> {
    PlacementService::new(
        SqlitePlacementRepository::new(database.connection()),
        activity,
    )
}

#[test]
fn placement_moves_between_temporary_project_and_task() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    seed_project(&database);
    let activity = Activity(Cell::new(ThreadActivity::Idle));
    let thread_id = ThreadId::new("thread-a");
    let placements = service(&database, &activity);

    let temporary = placements.placement_for(&thread_id).unwrap();
    assert_eq!(temporary.target, PlacementTarget::Temporary);
    let project = placements
        .move_placement(MovePlacementCommand {
            thread_id: thread_id.clone(),
            target: PlacementTarget::ProjectRoot(ProjectId::new("project-a")),
            expected_revision: temporary.revision,
        })
        .unwrap();
    let task = placements
        .move_placement(MovePlacementCommand {
            thread_id,
            target: PlacementTarget::Task {
                project_id: ProjectId::new("project-a"),
                task_id: TaskId::new("task-a"),
            },
            expected_revision: project.revision,
        })
        .unwrap();

    assert_eq!(project.revision, 1);
    assert_eq!(task.revision, 2);
}

#[test]
fn stale_revision_returns_the_current_snapshot() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    seed_project(&database);
    let activity = Activity(Cell::new(ThreadActivity::Idle));
    let thread_id = ThreadId::new("thread-a");
    let placements = service(&database, &activity);
    let initial = placements.placement_for(&thread_id).unwrap();
    let current = placements
        .move_placement(MovePlacementCommand {
            thread_id: thread_id.clone(),
            target: PlacementTarget::ProjectRoot(ProjectId::new("project-a")),
            expected_revision: initial.revision,
        })
        .unwrap();

    let error = placements
        .move_placement(MovePlacementCommand {
            thread_id,
            target: PlacementTarget::Temporary,
            expected_revision: 0,
        })
        .unwrap_err();
    let PlacementServiceError::RevisionConflict { current: snapshot } = error else {
        panic!("expected revision conflict");
    };
    assert_eq!(snapshot, current);
}

#[test]
fn active_threads_cannot_move() {
    for state in [
        ThreadActivity::Busy,
        ThreadActivity::ApprovalPending,
        ThreadActivity::CancellationPending,
    ] {
        let directory = tempfile::tempdir().unwrap();
        let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
        seed_project(&database);
        let activity = Activity(Cell::new(state));
        let thread_id = ThreadId::new(format!("thread-{state:?}"));
        let placements = service(&database, &activity);
        let initial = placements.placement_for(&thread_id).unwrap();

        let error = placements
            .move_placement(MovePlacementCommand {
                thread_id,
                target: PlacementTarget::ProjectRoot(ProjectId::new("project-a")),
                expected_revision: initial.revision,
            })
            .unwrap_err();
        assert!(matches!(error, PlacementServiceError::ThreadActive(found) if found == state));
    }
}

#[test]
fn placement_list_preserves_request_order_and_creates_missing_temporary_rows() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    seed_project(&database);
    let activity = Activity(Cell::new(ThreadActivity::Idle));
    let placements = service(&database, &activity);
    let thread_a = ThreadId::new("thread-a");
    let initial = placements.placement_for(&thread_a).unwrap();
    placements
        .move_placement(MovePlacementCommand {
            thread_id: thread_a.clone(),
            target: PlacementTarget::ProjectRoot(ProjectId::new("project-a")),
            expected_revision: initial.revision,
        })
        .unwrap();

    let listed = placements
        .placements_for(&[ThreadId::new("thread-b"), thread_a])
        .unwrap();

    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].thread_id, ThreadId::new("thread-b"));
    assert_eq!(listed[0].target, PlacementTarget::Temporary);
    assert_eq!(listed[1].thread_id, ThreadId::new("thread-a"));
    assert_eq!(
        listed[1].target,
        PlacementTarget::ProjectRoot(ProjectId::new("project-a"))
    );
}

#[allow(dead_code)]
fn assert_snapshot_is_cloneable(_: ThreadPlacement) {}
