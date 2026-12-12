use catalyst_desktop_core::infrastructure::fs::artifact_copy_gateway::LocalArtifactCopyGateway;
use catalyst_desktop_core::infrastructure::sqlite::artifact_copy_repository::SqliteArtifactCopyRepository;
use std::fs;

use catalyst_desktop_core::application::artifact_copy_service::{
    ArtifactConflictStrategy, ArtifactCopyError, ArtifactCopyService, CopyArtifactCommand,
};
use catalyst_desktop_core::application::artifact_service::{
    ArtifactService, FinalizeArtifactCommand,
};
use catalyst_desktop_core::application::ports::artifact_copy::{
    ArtifactCopyFilesystem, ArtifactCopyRepository,
};
use catalyst_desktop_core::application::project_service::{OpenProjectCommand, ProjectService};
use catalyst_desktop_core::domain::artifacts::{
    ArtifactCaptureKind, ArtifactCompletionStatus, ArtifactProvenance,
};
use catalyst_desktop_core::domain::projects::{ProjectId, ProjectName};
use catalyst_desktop_core::infrastructure::fs::{
    NativeProjectFilesystem, artifact_store::FilesystemArtifactStore,
};
use catalyst_desktop_core::infrastructure::sqlite::{
    WorkspaceDatabase, project_repository::SqliteProjectRepository,
};

#[test]
fn copies_to_open_project_with_explicit_conflict_policy_and_no_linkage() {
    let directory = tempfile::tempdir().unwrap();
    let project_root = directory.path().join("project");
    fs::create_dir(&project_root).unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    ProjectService::new(
        SqliteProjectRepository::new(database.connection()),
        NativeProjectFilesystem,
    )
    .open_project(OpenProjectCommand {
        client_request_id: "open-project".to_string(),
        id: ProjectId::new("project-1"),
        name: ProjectName::new("Project").unwrap(),
        root: project_root.clone(),
    })
    .unwrap();
    let artifact_root = directory.path().join("artifacts");
    let artifacts = ArtifactService::new(
        FilesystemArtifactStore::new(artifact_root.clone(), database.connection()).unwrap(),
    );
    artifacts
        .stage_bytes("run-1", "memo.md", b"original")
        .unwrap();
    let artifact = artifacts
        .finalize(FinalizeArtifactCommand {
            client_request_id: "finalize".to_string(),
            run_id: "run-1".to_string(),
            relative_name: "memo.md".to_string(),
            mime_type: "text/markdown".to_string(),
            provenance: ArtifactProvenance {
                thread_id: "t".to_string(),
                turn_id: "turn".to_string(),
                quickstart_id: None,
                config_version: None,
                skill_releases: vec![],
            },
            source_relative_path: "memo.md".to_string(),
            capture_kind: ArtifactCaptureKind::ExplicitModified,
            completion_status: ArtifactCompletionStatus::Complete,
            created_at: 2,
            finalized_at: 2,
        })
        .unwrap();
    let repository = SqliteArtifactCopyRepository::new(database.connection());
    let files = LocalArtifactCopyGateway::new(artifact_root);
    let copies = ArtifactCopyService::new(&repository, &files);
    let base = CopyArtifactCommand {
        client_request_id: "copy-1".to_string(),
        artifact_id: artifact.id.clone(),
        project_id: "project-1".to_string(),
        relative_destination: "deliverables/memo.md".to_string(),
        conflict: ArtifactConflictStrategy::Fail,
        copied_at: 3,
    };

    let first = copies.copy(base.clone()).unwrap();
    assert_eq!(first.relative_path, "deliverables/memo.md");
    assert_eq!(
        fs::read(project_root.join(&first.relative_path)).unwrap(),
        b"original"
    );
    assert_eq!(copies.copy(base).unwrap(), first);

    fs::write(project_root.join("deliverables/memo.md"), "user edit").unwrap();
    assert!(
        copies
            .copy(CopyArtifactCommand {
                client_request_id: "copy-fail".to_string(),
                ..copy_command(&artifact.id, ArtifactConflictStrategy::Fail)
            })
            .is_err()
    );
    let renamed = copies
        .copy(CopyArtifactCommand {
            client_request_id: "copy-rename".to_string(),
            ..copy_command(&artifact.id, ArtifactConflictStrategy::Rename)
        })
        .unwrap();
    assert_eq!(renamed.relative_path, "deliverables/memo (1).md");
    let overwritten = copies
        .copy(CopyArtifactCommand {
            client_request_id: "copy-overwrite".to_string(),
            ..copy_command(&artifact.id, ArtifactConflictStrategy::Overwrite)
        })
        .unwrap();
    assert_eq!(
        fs::read(project_root.join(overwritten.relative_path)).unwrap(),
        b"original"
    );
    assert_eq!(artifacts.list().unwrap()[0], artifact);
}

#[test]
fn rejects_unknown_projects_traversal_and_symlink_targets() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqliteArtifactCopyRepository::new(database.connection());
    let files = LocalArtifactCopyGateway::new(directory.path().join("artifacts"));
    let copies = ArtifactCopyService::new(&repository, &files);
    for (project, destination) in [("missing", "memo.md"), ("missing", "../escape.md")] {
        assert!(
            copies
                .copy(CopyArtifactCommand {
                    client_request_id: format!("{project}-{destination}"),
                    artifact_id: "missing".to_string(),
                    project_id: project.to_string(),
                    relative_destination: destination.to_string(),
                    conflict: ArtifactConflictStrategy::Fail,
                    copied_at: 1,
                })
                .is_err()
        );
    }
    assert!(!directory.path().join("escape.md").exists());
}

fn copy_command(artifact_id: &str, conflict: ArtifactConflictStrategy) -> CopyArtifactCommand {
    CopyArtifactCommand {
        client_request_id: "unused".to_string(),
        artifact_id: artifact_id.to_string(),
        project_id: "project-1".to_string(),
        relative_destination: "deliverables/memo.md".to_string(),
        conflict,
        copied_at: 4,
    }
}

struct CopyFixture {
    directory: tempfile::TempDir,
    project_root: std::path::PathBuf,
    artifact_root: std::path::PathBuf,
    artifact_id: String,
}

impl CopyFixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let project_root = directory.path().join("project");
        fs::create_dir_all(project_root.join("deliverables")).unwrap();
        let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
        ProjectService::new(
            SqliteProjectRepository::new(database.connection()),
            NativeProjectFilesystem,
        )
        .open_project(OpenProjectCommand {
            client_request_id: "fixture-project".into(),
            id: ProjectId::new("project-1"),
            name: ProjectName::new("Fixture").unwrap(),
            root: project_root.clone(),
        })
        .unwrap();
        let artifact_root = directory.path().join("artifacts");
        let artifacts = ArtifactService::new(
            FilesystemArtifactStore::new(artifact_root.clone(), database.connection()).unwrap(),
        );
        artifacts
            .stage_bytes("run", "memo.md", b"artifact bytes")
            .unwrap();
        let artifact = artifacts
            .finalize(FinalizeArtifactCommand {
                client_request_id: "fixture-artifact".into(),
                run_id: "run".into(),
                relative_name: "memo.md".into(),
                mime_type: "text/markdown".into(),
                provenance: ArtifactProvenance {
                    thread_id: "thread".into(),
                    turn_id: "turn".into(),
                    quickstart_id: None,
                    config_version: None,
                    skill_releases: vec![],
                },
                source_relative_path: "memo.md".into(),
                capture_kind: ArtifactCaptureKind::ExplicitModified,
                completion_status: ArtifactCompletionStatus::Complete,
                created_at: 1,
                finalized_at: 1,
            })
            .unwrap();
        Self {
            directory,
            project_root,
            artifact_root,
            artifact_id: artifact.id,
        }
    }

    fn open(&self) -> WorkspaceDatabase {
        WorkspaceDatabase::open(self.directory.path().join("workspace.sqlite3")).unwrap()
    }
}

#[test]
fn registration_failure_survives_restart_without_repeating_file_writes() {
    for conflict in [
        ArtifactConflictStrategy::Fail,
        ArtifactConflictStrategy::Rename,
        ArtifactConflictStrategy::Overwrite,
    ] {
        let fixture = CopyFixture::new();
        let command = copy_command(&fixture.artifact_id, conflict);
        let requested = fixture.project_root.join(&command.relative_destination);
        if conflict != ArtifactConflictStrategy::Fail {
            fs::write(&requested, b"existing destination").unwrap();
        }
        let copied_path = if conflict == ArtifactConflictStrategy::Rename {
            fixture.project_root.join("deliverables/memo (1).md")
        } else {
            requested
        };
        {
            let database = fixture.open();
            // Fail after registration INSERT. That row and marker removal roll
            // back together, while the earlier copied receipt stays durable.
            database
                .connection()
                .execute_batch(
                    "CREATE TRIGGER fail_copy_registration BEFORE DELETE ON idempotency_keys
                 WHEN OLD.scope = 'artifact.copy.pending'
                 BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END;",
                )
                .unwrap();
            let repository = SqliteArtifactCopyRepository::new(database.connection());
            let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
            assert!(matches!(
                ArtifactCopyService::new(&repository, &files).copy(command.clone()),
                Err(ArtifactCopyError::OutcomeUnknown)
            ));
            assert_eq!(fs::read(&copied_path).unwrap(), b"artifact bytes");
            assert_eq!(
                database
                    .connection()
                    .query_row("SELECT count(*) FROM artifact_copies", [], |row| row
                        .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
        fs::write(&copied_path, b"user edit after the failed response").unwrap();
        let database = fixture.open();
        let repository = SqliteArtifactCopyRepository::new(database.connection());
        let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
        let copies = ArtifactCopyService::new(&repository, &files);
        // A still-failing registration retains the receipt and remains blocked.
        assert!(matches!(
            copies.copy(command.clone()),
            Err(ArtifactCopyError::OutcomeUnknown)
        ));
        let receipt_json: String = database.connection().query_row(
            "SELECT response_json FROM idempotency_keys WHERE scope = 'artifact.copy.pending' AND client_request_id = ?1",
            [&command.client_request_id], |row| row.get(0),
        ).unwrap();
        let receipt: serde_json::Value = serde_json::from_str(&receipt_json).unwrap();
        assert_eq!(receipt["version"], 2);
        assert_eq!(receipt["phase"], "copied");
        assert_eq!(receipt["artifact_id"], command.artifact_id);
        assert_eq!(receipt["project_id"], command.project_id);
        assert_eq!(receipt["copied_at"], command.copied_at);
        assert!(!receipt_json.contains(fixture.project_root.to_str().unwrap()));
        database
            .connection()
            .execute_batch("DROP TRIGGER fail_copy_registration;")
            .unwrap();
        // Recovery replays original evidence before validating the new input.
        let recovered = copies
            .copy(CopyArtifactCommand {
                artifact_id: "changed-artifact".into(),
                project_id: "changed-project".into(),
                relative_destination: "../invalid".into(),
                copied_at: 99,
                ..command.clone()
            })
            .unwrap();
        assert_eq!(recovered.artifact_id, command.artifact_id);
        assert_eq!(recovered.project_id, command.project_id);
        assert_eq!(
            recovered.relative_path,
            copied_path
                .strip_prefix(&fixture.project_root)
                .unwrap()
                .to_str()
                .unwrap()
        );
        assert_eq!(copies.copy(command.clone()).unwrap(), recovered);
        let copied_at: i64 = database
            .connection()
            .query_row(
                "SELECT copied_at FROM artifact_copies WHERE client_request_id = ?1",
                [&command.client_request_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(copied_at, command.copied_at);
        let pending: i64 = database
            .connection()
            .query_row(
                "SELECT count(*) FROM idempotency_keys WHERE scope = 'artifact.copy.pending'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pending, 0);
        assert_eq!(
            fs::read(&copied_path).unwrap(),
            b"user edit after the failed response"
        );
        assert!(
            !fixture
                .project_root
                .join("deliverables/memo (2).md")
                .exists()
        );
        let expected_files = if conflict == ArtifactConflictStrategy::Rename {
            2
        } else {
            1
        };
        assert_eq!(
            fs::read_dir(fixture.project_root.join("deliverables"))
                .unwrap()
                .count(),
            expected_files
        );
    }
}

#[test]
fn copied_receipt_storage_failure_blocks_replay_after_restart() {
    for failure in ["ABORT, 'injected receipt failure'", "IGNORE"] {
        let fixture = CopyFixture::new();
        let command = copy_command(&fixture.artifact_id, ArtifactConflictStrategy::Overwrite);
        let destination = fixture.project_root.join(&command.relative_destination);
        {
            let database = fixture.open();
            database
                .connection()
                .execute_batch(&format!(
                    "CREATE TRIGGER fail_copied_receipt BEFORE UPDATE ON idempotency_keys
                 WHEN OLD.scope = 'artifact.copy.pending'
                 BEGIN SELECT RAISE({failure}); END;"
                ))
                .unwrap();
            let repository = SqliteArtifactCopyRepository::new(database.connection());
            let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
            assert!(matches!(
                ArtifactCopyService::new(&repository, &files).copy(command.clone()),
                Err(ArtifactCopyError::OutcomeUnknown)
            ));
            assert_eq!(fs::read(&destination).unwrap(), b"artifact bytes");
        }
        fs::write(&destination, b"user edit after receipt failure").unwrap();
        let database = fixture.open();
        database
            .connection()
            .execute_batch("DROP TRIGGER fail_copied_receipt;")
            .unwrap();
        let repository = SqliteArtifactCopyRepository::new(database.connection());
        let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
        assert!(matches!(
            ArtifactCopyService::new(&repository, &files).copy(command.clone()),
            Err(ArtifactCopyError::OutcomeUnknown)
        ));
        assert_eq!(
            fs::read(destination).unwrap(),
            b"user edit after receipt failure"
        );
        let pending: String = database.connection().query_row(
            "SELECT response_json FROM idempotency_keys WHERE scope = 'artifact.copy.pending' AND client_request_id = ?1",
            [&command.client_request_id], |row| row.get(0),
        ).unwrap();
        assert_eq!(pending, r#"{"version":1,"phase":"pending"}"#);
        let copies: i64 = database
            .connection()
            .query_row("SELECT count(*) FROM artifact_copies", [], |row| row.get(0))
            .unwrap();
        assert_eq!(copies, 0);
    }
}

#[test]
fn malformed_copied_receipts_remain_unknown_without_touching_destination() {
    let fixture = CopyFixture::new();
    let command = copy_command(&fixture.artifact_id, ArtifactConflictStrategy::Overwrite);
    let destination = fixture.project_root.join(&command.relative_destination);
    // Matching bytes alone cannot prove that this request completed.
    fs::write(&destination, b"artifact bytes").unwrap();
    let valid = serde_json::json!({
        "version": 2, "phase": "copied", "client_request_id": command.client_request_id,
        "artifact_id": command.artifact_id, "project_id": command.project_id,
        "relative_path": command.relative_destination, "copied_at": command.copied_at
    });
    let mut invalid = vec![
        "not-json".to_string(),
        r#"{"version":1,"phase":"pending"}"#.to_string(),
    ];
    for (field, value) in [
        ("version", serde_json::json!(3)),
        ("phase", serde_json::json!("pending")),
        ("client_request_id", serde_json::json!("other-request")),
        ("artifact_id", serde_json::json!("")),
        ("project_id", serde_json::json!("")),
        ("relative_path", serde_json::json!("../escape.md")),
        ("relative_path", serde_json::json!("/absolute.md")),
        ("copied_at", serde_json::Value::Null),
    ] {
        let mut receipt = valid.clone();
        receipt[field] = value;
        invalid.push(receipt.to_string());
    }
    let mut missing = valid;
    missing.as_object_mut().unwrap().remove("copied_at");
    invalid.push(missing.to_string());
    for receipt_json in invalid {
        {
            let database = fixture.open();
            database.connection().execute(
                "INSERT OR REPLACE INTO idempotency_keys(scope, client_request_id, response_json, created_at) VALUES ('artifact.copy.pending', ?1, ?2, 1)",
                rusqlite::params![command.client_request_id, receipt_json],
            ).unwrap();
        }
        let database = fixture.open();
        let repository = SqliteArtifactCopyRepository::new(database.connection());
        let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
        assert!(matches!(
            ArtifactCopyService::new(&repository, &files).copy(command.clone()),
            Err(ArtifactCopyError::OutcomeUnknown)
        ));
        let retained: String = database.connection().query_row(
            "SELECT response_json FROM idempotency_keys WHERE scope = 'artifact.copy.pending' AND client_request_id = ?1",
            [&command.client_request_id], |row| row.get(0),
        ).unwrap();
        assert_eq!(retained, receipt_json);
        assert_eq!(fs::read(&destination).unwrap(), b"artifact bytes");
        let copies: i64 = database
            .connection()
            .query_row("SELECT count(*) FROM artifact_copies", [], |row| row.get(0))
            .unwrap();
        assert_eq!(copies, 0);
    }
}

#[test]
fn interrupted_copy_claim_blocks_replay_after_restart() {
    for write_destination in [false, true] {
        let fixture = CopyFixture::new();
        let command = copy_command(&fixture.artifact_id, ArtifactConflictStrategy::Overwrite);
        let destination = fixture.project_root.join(&command.relative_destination);
        {
            let database = fixture.open();
            let repository = SqliteArtifactCopyRepository::new(database.connection());
            repository.begin(&command).unwrap();
            if write_destination {
                let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
                let root = files.canonical_project_root(&fixture.project_root).unwrap();
                let digest = repository
                    .artifact_digest(&fixture.artifact_id)
                    .unwrap()
                    .unwrap();
                files
                    .copy_object(
                        &digest,
                        &root,
                        &command.relative_destination,
                        command.conflict,
                    )
                    .unwrap();
            }
            // Drop the process-owned connection before any success registration.
        }
        fs::write(&destination, b"user-owned content after interruption").unwrap();
        let database = fixture.open();
        let repository = SqliteArtifactCopyRepository::new(database.connection());
        let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
        assert!(matches!(
            ArtifactCopyService::new(&repository, &files).copy(command),
            Err(ArtifactCopyError::OutcomeUnknown)
        ));
        assert_eq!(
            fs::read(destination).unwrap(),
            b"user-owned content after interruption"
        );
    }
}

#[test]
fn definite_conflict_releases_claim_for_the_same_request() {
    let fixture = CopyFixture::new();
    let database = fixture.open();
    let repository = SqliteArtifactCopyRepository::new(database.connection());
    let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
    let copies = ArtifactCopyService::new(&repository, &files);
    let command = copy_command(&fixture.artifact_id, ArtifactConflictStrategy::Fail);
    let destination = fixture.project_root.join(&command.relative_destination);
    fs::write(&destination, b"existing").unwrap();
    assert!(matches!(
        copies.copy(command.clone()),
        Err(ArtifactCopyError::Conflict)
    ));
    fs::remove_file(&destination).unwrap();
    let accepted = copies.copy(command.clone()).unwrap();
    assert_eq!(copies.copy(command).unwrap(), accepted);
    assert_eq!(fs::read(destination).unwrap(), b"artifact bytes");
}

#[test]
fn claim_storage_failure_never_writes_destination() {
    let fixture = CopyFixture::new();
    let database = fixture.open();
    database
        .connection()
        .execute_batch(
            "CREATE TRIGGER fail_copy_claim BEFORE INSERT ON idempotency_keys
         WHEN NEW.scope = 'artifact.copy.pending'
         BEGIN SELECT RAISE(ABORT, 'injected claim failure'); END;",
        )
        .unwrap();
    let repository = SqliteArtifactCopyRepository::new(database.connection());
    let files = LocalArtifactCopyGateway::new(fixture.artifact_root.clone());
    let command = copy_command(&fixture.artifact_id, ArtifactConflictStrategy::Fail);
    assert!(matches!(
        ArtifactCopyService::new(&repository, &files).copy(command.clone()),
        Err(ArtifactCopyError::Storage)
    ));
    assert!(
        !fixture
            .project_root
            .join(command.relative_destination)
            .exists()
    );
}

#[cfg(unix)]
#[test]
fn copy_gateway_rejects_symlink_source_parent_and_destination() {
    use catalyst_desktop_core::application::artifact_copy_service::ArtifactCopyError;
    use catalyst_desktop_core::application::ports::artifact_copy::ArtifactCopyFilesystem;
    use std::os::unix::fs::symlink;

    let directory = tempfile::tempdir().unwrap();
    let artifact_root = directory.path().join("artifacts");
    let objects = artifact_root.join("objects");
    fs::create_dir_all(&objects).unwrap();
    fs::write(objects.join("valid"), b"artifact").unwrap();
    let outside = directory.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("existing.txt"), b"preserve").unwrap();
    let project = directory.path().join("project");
    fs::create_dir(&project).unwrap();
    let files = LocalArtifactCopyGateway::new(artifact_root);
    let project = files.canonical_project_root(&project).unwrap();

    symlink(outside.join("existing.txt"), objects.join("linked")).unwrap();
    assert!(matches!(
        files.copy_object(
            "linked",
            &project,
            "memo.txt",
            ArtifactConflictStrategy::Fail
        ),
        Err(ArtifactCopyError::InvalidSource)
    ));
    symlink(&outside, project.join("linked-parent")).unwrap();
    assert!(matches!(
        files.copy_object(
            "valid",
            &project,
            "linked-parent/memo.txt",
            ArtifactConflictStrategy::Fail
        ),
        Err(ArtifactCopyError::InvalidDestination)
    ));
    symlink(outside.join("existing.txt"), project.join("linked.txt")).unwrap();
    assert!(matches!(
        files.copy_object(
            "valid",
            &project,
            "linked.txt",
            ArtifactConflictStrategy::Overwrite
        ),
        Err(ArtifactCopyError::InvalidDestination)
    ));
    assert_eq!(fs::read(outside.join("existing.txt")).unwrap(), b"preserve");
    assert!(!outside.join("memo.txt").exists());
    assert!(!project.join("memo.txt").exists());
}
