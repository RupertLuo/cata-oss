use catalyst_desktop_core::application::project_service::{
    ArchiveTaskCommand, ArchiveTaskStrategy, CreateTaskCommand, OpenProjectCommand, ProjectService,
    ProjectServiceError, RenameTaskCommand,
};
use catalyst_desktop_core::domain::projects::{ProjectId, ProjectName};
use catalyst_desktop_core::domain::tasks::TaskId;
use catalyst_desktop_core::infrastructure::fs::NativeProjectFilesystem;
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::infrastructure::sqlite::project_repository::SqliteProjectRepository;
use std::fs;

fn service<'a>(
    database: &'a WorkspaceDatabase,
) -> ProjectService<SqliteProjectRepository<'a>, NativeProjectFilesystem> {
    ProjectService::new(
        SqliteProjectRepository::new(database.connection()),
        NativeProjectFilesystem,
    )
}

#[test]
fn opening_a_project_requires_a_real_directory_and_keeps_it_clean() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    let project_root = directory.path().join("real-project");
    fs::create_dir(&project_root).unwrap();

    let opened = service(&database)
        .open_project(OpenProjectCommand {
            id: ProjectId::new("project-a"),
            name: ProjectName::new("真实项目").unwrap(),
            root: project_root.clone(),
            client_request_id: "open-1".into(),
        })
        .unwrap();

    assert_eq!(opened.root, fs::canonicalize(&project_root).unwrap());
    assert!(fs::read_dir(&project_root).unwrap().next().is_none());

    let missing = service(&database).open_project(OpenProjectCommand {
        id: ProjectId::new("project-missing"),
        name: ProjectName::new("缺失").unwrap(),
        root: directory.path().join("missing"),
        client_request_id: "open-missing".into(),
    });
    assert!(matches!(
        missing,
        Err(ProjectServiceError::InvalidProjectRoot { .. })
    ));
}

#[test]
fn canonical_project_root_is_unique() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    let project_root = directory.path().join("project");
    fs::create_dir(&project_root).unwrap();

    service(&database)
        .open_project(OpenProjectCommand {
            id: ProjectId::new("project-a"),
            name: ProjectName::new("A").unwrap(),
            root: project_root.clone(),
            client_request_id: "open-a".into(),
        })
        .unwrap();
    let duplicate = service(&database).open_project(OpenProjectCommand {
        id: ProjectId::new("project-b"),
        name: ProjectName::new("B").unwrap(),
        root: project_root.join("."),
        client_request_id: "open-b".into(),
    });

    assert!(matches!(
        duplicate,
        Err(ProjectServiceError::ProjectRootAlreadyOpen { .. })
    ));
}

#[test]
fn reopening_the_same_project_updates_name_and_root_across_database_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let database_path = directory.path().join("state.sqlite3");
    let first_root = directory.path().join("first-project");
    let relocated_root = directory.path().join("relocated-project");
    fs::create_dir(&first_root).unwrap();
    fs::create_dir(&relocated_root).unwrap();

    let original_created_at = {
        let database = WorkspaceDatabase::open(&database_path).unwrap();
        let projects = service(&database);
        let original = projects
            .open_project(OpenProjectCommand {
                id: ProjectId::new("project-a"),
                name: ProjectName::new("原名称").unwrap(),
                root: first_root,
                client_request_id: "open-original".into(),
            })
            .unwrap();
        let renamed = projects
            .open_project(OpenProjectCommand {
                id: ProjectId::new("project-a"),
                name: ProjectName::new("新名称").unwrap(),
                root: relocated_root.clone(),
                client_request_id: "rename-and-relocate".into(),
            })
            .unwrap();

        assert_eq!(renamed.name.as_str(), "新名称");
        assert_eq!(renamed.root, fs::canonicalize(&relocated_root).unwrap());
        assert_eq!(renamed.created_at, original.created_at);
        original.created_at
    };

    let reopened = WorkspaceDatabase::open(&database_path).unwrap();
    let projects = service(&reopened).list_projects().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].id.as_str(), "project-a");
    assert_eq!(projects[0].name.as_str(), "新名称");
    assert_eq!(projects[0].root, fs::canonicalize(relocated_root).unwrap());
    assert_eq!(projects[0].created_at, original_created_at);
}

#[test]
fn removing_a_project_detaches_linked_threads_without_deleting_local_files() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    let project_root = directory.path().join("project");
    fs::create_dir(&project_root).unwrap();
    let project = service(&database)
        .open_project(OpenProjectCommand {
            id: ProjectId::new("project-a"),
            name: ProjectName::new("A").unwrap(),
            root: project_root.clone(),
            client_request_id: "open-a".into(),
        })
        .unwrap();
    database
        .connection()
        .execute(
            "INSERT INTO thread_placements(thread_id, project_id, task_id, revision, updated_at) \
             VALUES ('thread-a', ?1, NULL, 2, 10)",
            [project.id.as_str()],
        )
        .unwrap();
    service(&database)
        .remove_project(&project.id, "remove-a")
        .unwrap();

    assert!(service(&database).list_projects().unwrap().is_empty());
    let placement = database
        .connection()
        .query_row(
            "SELECT project_id, task_id, revision FROM thread_placements WHERE thread_id = 'thread-a'",
            [],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, i64>(2)?)),
        )
        .unwrap();
    assert_eq!(placement, (None, None, 3));
    assert!(project_root.is_dir());
}

#[test]
fn nested_tasks_cannot_form_a_cycle() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    let project_root = directory.path().join("project");
    fs::create_dir(&project_root).unwrap();
    let project = service(&database)
        .open_project(OpenProjectCommand {
            id: ProjectId::new("project-a"),
            name: ProjectName::new("A").unwrap(),
            root: project_root,
            client_request_id: "open-a".into(),
        })
        .unwrap();
    let root_task = service(&database)
        .create_task(CreateTaskCommand {
            id: TaskId::new("task-root"),
            project_id: project.id.clone(),
            parent_task_id: None,
            title: "根任务".into(),
            client_request_id: "task-1".into(),
        })
        .unwrap();
    let child = service(&database)
        .create_task(CreateTaskCommand {
            id: TaskId::new("task-child"),
            project_id: project.id,
            parent_task_id: Some(root_task.id.clone()),
            title: "子任务".into(),
            client_request_id: "task-2".into(),
        })
        .unwrap();

    let cycle = service(&database).move_task(&root_task.id, Some(&child.id));
    assert!(matches!(cycle, Err(ProjectServiceError::TaskCycle)));
}

#[test]
fn archiving_a_non_empty_task_requires_an_explicit_strategy() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    let project_root = directory.path().join("project");
    fs::create_dir(&project_root).unwrap();
    let project = service(&database)
        .open_project(OpenProjectCommand {
            id: ProjectId::new("project-a"),
            name: ProjectName::new("A").unwrap(),
            root: project_root,
            client_request_id: "open-a".into(),
        })
        .unwrap();
    let parent = service(&database)
        .create_task(CreateTaskCommand {
            id: TaskId::new("parent"),
            project_id: project.id.clone(),
            parent_task_id: None,
            title: "父任务".into(),
            client_request_id: "task-parent".into(),
        })
        .unwrap();
    service(&database)
        .create_task(CreateTaskCommand {
            id: TaskId::new("child"),
            project_id: project.id,
            parent_task_id: Some(parent.id.clone()),
            title: "子任务".into(),
            client_request_id: "task-child".into(),
        })
        .unwrap();

    let missing_strategy = service(&database).archive_task(ArchiveTaskCommand {
        task_id: parent.id.clone(),
        strategy: None,
    });
    assert!(matches!(
        missing_strategy,
        Err(ProjectServiceError::ArchiveStrategyRequired)
    ));

    service(&database)
        .archive_task(ArchiveTaskCommand {
            task_id: parent.id,
            strategy: Some(ArchiveTaskStrategy::ReparentChildren),
        })
        .unwrap();
}

#[test]
fn duplicate_client_request_returns_the_original_result() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    let first_root = directory.path().join("first");
    let second_root = directory.path().join("second");
    fs::create_dir(&first_root).unwrap();
    fs::create_dir(&second_root).unwrap();
    let projects = service(&database);

    let first = projects
        .open_project(OpenProjectCommand {
            id: ProjectId::new("project-a"),
            name: ProjectName::new("First").unwrap(),
            root: first_root,
            client_request_id: "same-request".into(),
        })
        .unwrap();
    let replay = projects
        .open_project(OpenProjectCommand {
            id: ProjectId::new("project-b"),
            name: ProjectName::new("Second").unwrap(),
            root: second_root,
            client_request_id: "same-request".into(),
        })
        .unwrap();

    assert_eq!(replay, first);
    assert_eq!(projects.list_projects().unwrap(), vec![first]);
}

#[test]
fn task_rename_trims_the_title_and_rejects_empty_names() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("state.sqlite3")).unwrap();
    let project_root = directory.path().join("project");
    fs::create_dir(&project_root).unwrap();
    let projects = service(&database);
    let project = projects
        .open_project(OpenProjectCommand {
            id: ProjectId::new("project-a"),
            name: ProjectName::new("A").unwrap(),
            root: project_root,
            client_request_id: "open-a".into(),
        })
        .unwrap();
    let task = projects
        .create_task(CreateTaskCommand {
            id: TaskId::new("task-a"),
            project_id: project.id,
            parent_task_id: None,
            title: "旧名称".into(),
            client_request_id: "task-a".into(),
        })
        .unwrap();

    let renamed = projects
        .rename_task(RenameTaskCommand {
            task_id: task.id.clone(),
            title: "  新名称  ".into(),
        })
        .unwrap();
    assert_eq!(renamed.title, "新名称");
    assert!(matches!(
        projects.rename_task(RenameTaskCommand {
            task_id: task.id,
            title: "  ".into(),
        }),
        Err(ProjectServiceError::EmptyTaskTitle)
    ));
}
