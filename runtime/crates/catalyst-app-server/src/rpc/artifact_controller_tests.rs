use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use catalyst_desktop_core::application::artifact_service::{
    ArtifactService, FinalizeArtifactCommand,
};
use catalyst_desktop_core::application::project_service::{OpenProjectCommand, ProjectService};
use catalyst_desktop_core::domain::artifacts::ArtifactProvenance;
use catalyst_desktop_core::domain::projects::{ProjectId, ProjectName};
use catalyst_desktop_core::infrastructure::fs::{
    NativeProjectFilesystem, artifact_store::FilesystemArtifactStore,
};
use catalyst_desktop_core::infrastructure::sqlite::{
    WorkspaceDatabase, project_repository::SqliteProjectRepository,
};
use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};
use serde_json::json;

use crate::bootstrap::artifacts::build_artifact_controller;
use crate::infrastructure::sqlite::SharedDatabase;

struct Fixture {
    // Drop the controller and its SQLite connection before removing the owned directory.
    controller: ArtifactController,
    database: SharedDatabase,
    root: PathBuf,
    directory: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let database = Arc::new(Mutex::new(
            WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap(),
        ));
        let root = directory.path().join("artifacts");
        Self {
            controller: build_artifact_controller(Arc::clone(&database), root.clone()),
            database,
            root,
            directory,
        }
    }

    fn finalize(&self) -> Artifact {
        let database = self.database.lock().unwrap();
        let service = ArtifactService::new(
            FilesystemArtifactStore::new(self.root.clone(), database.connection()).unwrap(),
        );
        service
            .stage_bytes("run-1", "memo.md", b"artifact body\n")
            .unwrap();
        service
            .finalize(FinalizeArtifactCommand {
                client_request_id: "finalize-1".into(),
                run_id: "run-1".into(),
                relative_name: "memo.md".into(),
                mime_type: "text/markdown".into(),
                provenance: ArtifactProvenance {
                    thread_id: "thread-1".into(),
                    turn_id: "turn-1".into(),
                    quickstart_id: Some("quickstart-1".into()),
                    config_version: Some("config-2".into()),
                    skill_releases: vec!["analyst@1.0.0".into()],
                },
                source_relative_path: "drafts/memo.md".into(),
                capture_kind: ArtifactCaptureKind::ExplicitModified,
                completion_status: ArtifactCompletionStatus::Incomplete,
                created_at: 11,
                finalized_at: 17,
            })
            .unwrap()
    }

    async fn call(
        &self,
        method: &str,
        params: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, codex_app_server_protocol::JSONRPCErrorError> {
        self.controller
            .handle(
                &AppServerRpcContext::new(AppServerRpcTransportContext::Stdio),
                method,
                params,
            )
            .await
    }
}

#[tokio::test]
async fn artifact_rpc_projects_content_copies_and_deletes_through_real_services() {
    let fixture = Fixture::new();
    let artifact = fixture.finalize();
    let expected = ArtifactSnapshot {
        id: artifact.id.clone(),
        digest: artifact.digest.clone(),
        name: "memo.md".into(),
        size: 14,
        mime_type: "text/markdown".into(),
        materialized_path: artifact.materialized_path.to_string_lossy().into_owned(),
        source_relative_path: "drafts/memo.md".into(),
        capture_kind: ArtifactCaptureKindSnapshot::ExplicitModified,
        completion_status: ArtifactCompletionStatusSnapshot::Incomplete,
        created_at: 11,
        finalized_at: 17,
        provenance: ArtifactProvenanceSnapshot {
            thread_id: "thread-1".into(),
            turn_id: "turn-1".into(),
            quickstart_id: Some("quickstart-1".into()),
            config_version: Some("config-2".into()),
            skill_releases: vec!["analyst@1.0.0".into()],
        },
    };
    let list: ArtifactListResponse =
        serde_json::from_value(fixture.call(ARTIFACT_LIST_METHOD, None).await.unwrap()).unwrap();
    assert_eq!(list.artifacts, vec![expected.clone()]);
    let params = Some(json!({"artifactId": artifact.id}));
    let get: ArtifactGetResponse = serde_json::from_value(
        fixture
            .call(ARTIFACT_GET_METHOD, params.clone())
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(get.artifact, Some(expected));
    let content: ArtifactContentResponse = serde_json::from_value(
        fixture
            .call(ARTIFACT_CONTENT_METHOD, params.clone())
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(content.artifact_id, artifact.id);
    assert_eq!(content.digest, artifact.digest);
    assert_eq!(content.mime_type, "text/markdown");
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(content.content_base64)
            .unwrap(),
        b"artifact body\n"
    );

    let project = fixture.directory.path().join("project");
    fs::create_dir(&project).unwrap();
    {
        let database = fixture.database.lock().unwrap();
        ProjectService::new(
            SqliteProjectRepository::new(database.connection()),
            NativeProjectFilesystem,
        )
        .open_project(OpenProjectCommand {
            client_request_id: "open-project".into(),
            id: ProjectId::new("project-1"),
            name: ProjectName::new("Project").unwrap(),
            root: project.clone(),
        })
        .unwrap();
    }
    fs::write(project.join("memo.md"), b"user draft").unwrap();
    let copied: ArtifactCopyResponse = serde_json::from_value(
        fixture
            .call(
                ARTIFACT_COPY_METHOD,
                Some(json!({
                    "clientRequestId": "copy-1",
                    "artifactId": artifact.id,
                    "projectId": "project-1",
                    "relativeDestination": "memo.md",
                    "conflict": "rename"
                })),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(copied.artifact_id, artifact.id);
    assert_eq!(copied.project_id, "project-1");
    assert_eq!(copied.relative_path, "memo (1).md");
    assert_eq!(fs::read(project.join("memo.md")).unwrap(), b"user draft");
    assert_eq!(
        fs::read(project.join(copied.relative_path)).unwrap(),
        b"artifact body\n"
    );

    for expected_deleted in [true, false] {
        let deleted: ArtifactDeleteResponse = serde_json::from_value(
            fixture
                .call(ARTIFACT_DELETE_METHOD, params.clone())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(deleted.deleted, expected_deleted);
    }
    let get: ArtifactGetResponse = serde_json::from_value(
        fixture
            .call(ARTIFACT_GET_METHOD, params.clone())
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(get.artifact, None);
    let missing = fixture
        .call(ARTIFACT_CONTENT_METHOD, params)
        .await
        .unwrap_err();
    assert_eq!(missing.data.unwrap()["code"], "artifact_not_found");
}

#[tokio::test]
async fn artifact_content_rejects_corruption_without_returning_file_contents() {
    let fixture = Fixture::new();
    let artifact = fixture.finalize();
    let object = fixture.root.join("objects").join(&artifact.digest);
    let mut permissions = fs::metadata(&object).unwrap().permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        permissions.set_mode(0o600);
    }
    #[cfg(windows)]
    permissions.set_readonly(false);
    fs::set_permissions(&object, permissions).unwrap();
    fs::write(&object, b"corrupted private bytes").unwrap();

    let error = fixture
        .call(
            ARTIFACT_CONTENT_METHOD,
            Some(json!({"artifactId": artifact.id})),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, -32000);
    assert_eq!(error.message, "Artifact content is unavailable.");
    assert_eq!(
        error.data,
        Some(json!({"code": "artifact_content_integrity_failed"}))
    );
}

#[tokio::test]
async fn copy_receipt_failure_recovers_registration_without_rewriting_destination() {
    let fixture = Fixture::new();
    let artifact = fixture.finalize();
    let project = fixture.directory.path().join("project");
    fs::create_dir(&project).unwrap();
    {
        let database = fixture.database.lock().unwrap();
        ProjectService::new(
            SqliteProjectRepository::new(database.connection()),
            NativeProjectFilesystem,
        )
        .open_project(OpenProjectCommand {
            client_request_id: "open-project".into(),
            id: ProjectId::new("project-1"),
            name: ProjectName::new("Project").unwrap(),
            root: project.clone(),
        })
        .unwrap();
        database
            .connection()
            .execute_batch(
                "CREATE TRIGGER fail_copy_receipt BEFORE INSERT ON artifact_copies
             BEGIN SELECT RAISE(ABORT, 'injected'); END;",
            )
            .unwrap();
    }
    let params = json!({
        "clientRequestId": "copy-unknown", "artifactId": artifact.id,
        "projectId": "project-1", "relativeDestination": "memo.md", "conflict": "overwrite"
    });
    let failure = fixture
        .call(ARTIFACT_COPY_METHOD, Some(params.clone()))
        .await
        .unwrap_err();
    assert_eq!(
        fs::read(project.join("memo.md")).unwrap(),
        b"artifact body\n"
    );
    assert_eq!(failure.code, -32000);
    assert_eq!(
        failure.data,
        Some(json!({"code": "artifact_storage_unavailable", "outcome": "unknown"}))
    );
    assert!(failure.message.contains("outcome is unknown"));
    assert!(failure.message.contains("Verify the destination"));
    assert!(!failure.message.contains(project.to_str().unwrap()));
    fixture
        .database
        .lock()
        .unwrap()
        .connection()
        .execute_batch("DROP TRIGGER fail_copy_receipt")
        .unwrap();
    fs::write(project.join("memo.md"), b"later user edit").unwrap();
    let replay = fixture
        .call(ARTIFACT_COPY_METHOD, Some(params))
        .await
        .unwrap();
    assert_eq!(replay["relativePath"], "memo.md");
    assert_eq!(
        fs::read(project.join("memo.md")).unwrap(),
        b"later user edit"
    );
}

#[tokio::test]
async fn artifact_storage_failure_precedes_invalid_params_and_releases_request_lock() {
    let fixture = Fixture::new();
    fs::write(&fixture.root, b"not a directory").unwrap();
    let invalid = Some(json!({"unexpected": true}));
    let error = fixture
        .call(ARTIFACT_GET_METHOD, invalid.clone())
        .await
        .unwrap_err();
    assert_eq!(error.code, -32000);
    assert_eq!(
        error.data,
        Some(json!({"code": "artifact_storage_unavailable"}))
    );
    assert!(fixture.database.try_lock().is_ok());

    fs::remove_file(&fixture.root).unwrap();
    let error = fixture
        .call(ARTIFACT_GET_METHOD, invalid)
        .await
        .unwrap_err();
    assert_eq!(error.code, -32602);
    assert!(fixture.database.try_lock().is_ok());
}
