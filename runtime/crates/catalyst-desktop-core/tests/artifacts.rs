use std::fs;

use catalyst_desktop_core::application::artifact_service::{
    ArtifactService, FinalizeArtifactCommand,
};
use catalyst_desktop_core::domain::artifacts::{
    ArtifactCaptureKind, ArtifactCompletionStatus, ArtifactProvenance,
};
use catalyst_desktop_core::infrastructure::fs::artifact_store::FilesystemArtifactStore;
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use serde_json::Value;

fn provenance(turn_id: &str) -> ArtifactProvenance {
    ArtifactProvenance {
        thread_id: "thread-1".to_string(),
        turn_id: turn_id.to_string(),
        quickstart_id: Some("professional-memo".to_string()),
        config_version: Some("1.0.0".to_string()),
        skill_releases: vec!["evidence-draft@1.0.9".to_string()],
    }
}

#[test]
fn staging_is_private_until_finalize_and_metadata_matches_immutable_blob() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let store =
        FilesystemArtifactStore::new(directory.path().join("artifacts"), database.connection())
            .unwrap();
    let service = ArtifactService::new(store);

    service
        .stage_bytes("run-1", "memo.md", b"private memo")
        .unwrap();
    assert!(service.list().unwrap().is_empty());

    let artifact = service
        .finalize(FinalizeArtifactCommand {
            client_request_id: "finalize-1".to_string(),
            run_id: "run-1".to_string(),
            relative_name: "memo.md".to_string(),
            mime_type: "text/markdown".to_string(),
            provenance: provenance("turn-1"),
            source_relative_path: "reports/memo.md".to_string(),
            capture_kind: ArtifactCaptureKind::AutoCreated,
            completion_status: ArtifactCompletionStatus::Complete,
            created_at: 10,
            finalized_at: 11,
        })
        .unwrap();

    assert_eq!(database.schema_version().unwrap(), 24);
    let artifact_columns = database
        .connection()
        .prepare("PRAGMA table_info(artifacts)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(!artifact_columns.contains(&"source_relative_path".to_string()));
    assert!(!artifact_columns.contains(&"capture_kind".to_string()));
    assert!(!artifact_columns.contains(&"completion_status".to_string()));
    assert!(!artifact_columns.contains(&"finalized_at".to_string()));

    let stored_provenance: String = database
        .connection()
        .query_row(
            "SELECT provenance_json FROM artifacts WHERE id = ?1",
            [&artifact.id],
            |row| row.get(0),
        )
        .unwrap();
    let stored_provenance: Value = serde_json::from_str(&stored_provenance).unwrap();
    assert_eq!(stored_provenance["source_relative_path"], "reports/memo.md");
    assert_eq!(stored_provenance["capture_kind"], "autoCreated");
    assert_eq!(stored_provenance["completion_status"], "complete");
    assert_eq!(stored_provenance["finalized_at"], 11);

    assert_eq!(artifact.name, "memo.md");
    assert_eq!(artifact.source_relative_path, "reports/memo.md");
    assert_eq!(artifact.capture_kind, ArtifactCaptureKind::AutoCreated);
    assert_eq!(
        artifact.completion_status,
        ArtifactCompletionStatus::Complete
    );
    assert_eq!(artifact.finalized_at, 11);
    assert_eq!(artifact.size, 12);
    assert_eq!(artifact.mime_type, "text/markdown");
    assert_eq!(artifact.provenance.turn_id, "turn-1");
    assert_eq!(artifact.digest.len(), 64);
    let object = directory
        .path()
        .join("artifacts/objects")
        .join(&artifact.digest);
    assert_eq!(fs::read(&object).unwrap(), b"private memo");
    assert!(fs::metadata(object).unwrap().permissions().readonly());
    let stable_file = directory
        .path()
        .join("artifacts/conversations/thread-1/turn-1")
        .join(&artifact.id)
        .join("memo.md");
    assert_eq!(
        artifact.materialized_path,
        fs::canonicalize(&stable_file).unwrap()
    );
    assert_eq!(fs::read(stable_file).unwrap(), b"private memo");
    assert!(
        !directory
            .path()
            .join("artifacts/staging/run-1/memo.md")
            .exists()
    );
}

#[test]
fn list_restores_a_missing_stable_file_from_the_immutable_snapshot() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let store =
        FilesystemArtifactStore::new(directory.path().join("artifacts"), database.connection())
            .unwrap();
    let service = ArtifactService::new(store);
    service
        .stage_bytes("run-1", "memo.md", b"snapshot")
        .unwrap();
    let artifact = service
        .finalize(FinalizeArtifactCommand {
            client_request_id: "restore-1".to_string(),
            run_id: "run-1".to_string(),
            relative_name: "memo.md".to_string(),
            mime_type: "text/markdown".to_string(),
            provenance: provenance("turn-1"),
            source_relative_path: "memo.md".to_string(),
            capture_kind: ArtifactCaptureKind::ExplicitModified,
            completion_status: ArtifactCompletionStatus::Complete,
            created_at: 10,
            finalized_at: 10,
        })
        .unwrap();
    fs::remove_file(&artifact.materialized_path).unwrap();

    let listed = service.list().unwrap();
    assert_eq!(listed, vec![artifact.clone()]);
    assert_eq!(fs::read(artifact.materialized_path).unwrap(), b"snapshot");
}

#[test]
fn finalize_is_idempotent_and_blob_lifetime_follows_reference_count() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let store =
        FilesystemArtifactStore::new(directory.path().join("artifacts"), database.connection())
            .unwrap();
    let service = ArtifactService::new(store);

    service.stage_bytes("run-1", "same.txt", b"same").unwrap();
    let command = FinalizeArtifactCommand {
        client_request_id: "request-1".to_string(),
        run_id: "run-1".to_string(),
        relative_name: "same.txt".to_string(),
        mime_type: "text/plain".to_string(),
        provenance: provenance("turn-1"),
        source_relative_path: "same.txt".to_string(),
        capture_kind: ArtifactCaptureKind::ExplicitModified,
        completion_status: ArtifactCompletionStatus::Complete,
        created_at: 11,
        finalized_at: 11,
    };
    let first = service.finalize(command.clone()).unwrap();
    assert_eq!(service.finalize(command).unwrap(), first);

    service.stage_bytes("run-2", "other.txt", b"same").unwrap();
    let second = service
        .finalize(FinalizeArtifactCommand {
            client_request_id: "request-2".to_string(),
            run_id: "run-2".to_string(),
            relative_name: "other.txt".to_string(),
            mime_type: "text/plain".to_string(),
            provenance: provenance("turn-2"),
            source_relative_path: "other.txt".to_string(),
            capture_kind: ArtifactCaptureKind::ExplicitModified,
            completion_status: ArtifactCompletionStatus::Complete,
            created_at: 12,
            finalized_at: 12,
        })
        .unwrap();
    assert_eq!(first.digest, second.digest);

    service.delete(&first.id).unwrap();
    assert!(
        directory
            .path()
            .join("artifacts/objects")
            .join(&first.digest)
            .exists()
    );
    service.delete(&second.id).unwrap();
    assert!(
        !directory
            .path()
            .join("artifacts/objects")
            .join(&first.digest)
            .exists()
    );
}

#[test]
fn rejects_escape_paths_and_cleans_only_abandoned_staging_runs() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let store =
        FilesystemArtifactStore::new(directory.path().join("artifacts"), database.connection())
            .unwrap();
    let service = ArtifactService::new(store);

    assert!(
        service
            .stage_bytes("run-1", "../escape.txt", b"no")
            .is_err()
    );
    assert!(service.stage_bytes("../escape", "file.txt", b"no").is_err());
    service
        .stage_bytes("abandoned", "partial.txt", b"partial")
        .unwrap();
    service.cleanup_staging(&[]).unwrap();
    assert!(
        !directory
            .path()
            .join("artifacts/staging/abandoned")
            .exists()
    );
    assert!(!directory.path().join("escape.txt").exists());
}
