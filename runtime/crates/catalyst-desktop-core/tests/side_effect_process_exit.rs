//! Real process exits at application side-effect boundaries. These use SQLite and
//! the local copy adapter, but do not exercise a Provider or power-loss durability.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use catalyst_desktop_core::application::artifact_copy_service::{
    ArtifactConflictStrategy, ArtifactCopyError, ArtifactCopyService, CopyArtifactCommand,
};
use catalyst_desktop_core::application::artifact_service::{
    ArtifactService, FinalizeArtifactCommand,
};
use catalyst_desktop_core::application::ports::artifact_copy::ArtifactCopyFilesystem;
use catalyst_desktop_core::application::ports::turn_gateway::{
    NativeTurnAccepted, NativeTurnRequest, TurnGateway, TurnGatewayFuture,
};
use catalyst_desktop_core::application::project_service::{OpenProjectCommand, ProjectService};
use catalyst_desktop_core::application::turn_preflight::{
    PlacementContextResolver, PreparedSkills, SkillPreparationFuture, SkillPreparer,
    TurnPreflightError, TurnPreflightPipeline, TurnPreflightRequest,
};
use catalyst_desktop_core::domain::artifacts::{
    ArtifactCaptureKind, ArtifactCompletionStatus, ArtifactProvenance,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::projects::{ProjectId, ProjectName};
use catalyst_desktop_core::domain::turn_presentations::{
    TurnPresentationDraft, TurnPresentationProfile,
};
use catalyst_desktop_core::infrastructure::fs::artifact_copy_gateway::LocalArtifactCopyGateway;
use catalyst_desktop_core::infrastructure::fs::{
    NativeProjectFilesystem, artifact_store::FilesystemArtifactStore,
};
use catalyst_desktop_core::infrastructure::sqlite::artifact_copy_repository::SqliteArtifactCopyRepository;
use catalyst_desktop_core::infrastructure::sqlite::run_metadata_store::SqliteRunMetadataStore;
use catalyst_desktop_core::infrastructure::sqlite::{
    WorkspaceDatabase, project_repository::SqliteProjectRepository,
};

const CHILD_CASE: &str = "CATALYST_SIDE_EFFECT_EXIT_CASE";
const CHILD_ROOT: &str = "CATALYST_SIDE_EFFECT_EXIT_ROOT";
const EXIT_AT_SIDE_EFFECT: i32 = 73;

fn child_root(case: &str) -> Option<PathBuf> {
    (std::env::var(CHILD_CASE).as_deref() == Ok(case))
        .then(|| PathBuf::from(std::env::var_os(CHILD_ROOT).expect("child fixture root")))
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn run_child(case: &str, root: &Path) {
    let mut child = ChildGuard(
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", case, "--nocapture"])
            .env(CHILD_CASE, case)
            .env(CHILD_ROOT, root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.0.try_wait().unwrap() {
            // The exit code is the handshake: only the side-effect adapter exits
            // with this code. A panic, zero matching tests or normal return fails.
            assert_eq!(status.code(), Some(EXIT_AT_SIDE_EFFECT));
            break;
        }
        assert!(Instant::now() < deadline, "side-effect child timed out");
        // Poll only for bounded process cleanup, never to choose the fault window.
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn record_call(path: &Path) {
    let mut calls = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap();
    calls.write_all(b"call\n").unwrap();
    calls.sync_all().unwrap();
}

fn database(root: &Path) -> WorkspaceDatabase {
    WorkspaceDatabase::open(root.join("workspace.sqlite3")).unwrap()
}

struct ReadyPreflight;

impl PlacementContextResolver for ReadyPreflight {
    fn resolve(&self, _: &ThreadId, _: i64) -> Result<Option<PathBuf>, TurnPreflightError> {
        Ok(None)
    }
}

impl SkillPreparer for ReadyPreflight {
    fn prepare<'a>(&'a self, _: &'a ThreadId) -> SkillPreparationFuture<'a> {
        Box::pin(async {
            Ok(PreparedSkills {
                atomics: vec![],
                selected_skills: vec![],
                policy_revision: "fixture-policy".into(),
                allowed_skill_releases: vec![],
                selected_plugin_ids: vec![],
                presentation: TurnPresentationDraft {
                    profile: TurnPresentationProfile::Default,
                    visible_skills: vec![],
                    selected_skills: vec![],
                },
            })
        })
    }
}

struct RecordingTurnGateway {
    calls: PathBuf,
    exit_after_submission: bool,
}

impl TurnGateway for RecordingTurnGateway {
    fn start<'a>(&'a self, _: NativeTurnRequest) -> TurnGatewayFuture<'a> {
        Box::pin(async move {
            record_call(&self.calls);
            if self.exit_after_submission {
                // Native submission has happened, but no acceptance can reach
                // the caller. process::exit skips the live connection's Drop.
                std::process::exit(EXIT_AT_SIDE_EFFECT);
            }
            Ok(NativeTurnAccepted {
                turn_id: "fixture-native-turn".into(),
            })
        })
    }
}

fn turn_request() -> TurnPreflightRequest {
    TurnPreflightRequest {
        client_request_id: "exit-turn-request".into(),
        thread_id: ThreadId::new("fixture-thread"),
        placement_revision: 1,
        visible_prompt: "fixture input".into(),
        contributed_blocks: vec![],
        input_attachments: vec![],
        attachments: vec![],
        requested_at: 1,
    }
}

#[tokio::test]
async fn process_exit_after_turn_submission_blocks_same_id_after_restart() {
    const CASE: &str = "process_exit_after_turn_submission_blocks_same_id_after_restart";
    if let Some(root) = child_root(CASE) {
        let database = database(&root);
        let pipeline = TurnPreflightPipeline::new(
            ReadyPreflight,
            ReadyPreflight,
            SqliteRunMetadataStore::new(database.connection()),
            RecordingTurnGateway {
                calls: root.join("gateway-calls"),
                exit_after_submission: true,
            },
        );
        let result = pipeline.start(turn_request()).await;
        panic!("child missed submission exit: {result:?}");
    }

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    run_child(CASE, root);
    assert_eq!(fs::read(root.join("gateway-calls")).unwrap(), b"call\n");
    let reopened = database(root);
    let pending = reopened
        .connection()
        .query_row(
            "SELECT status, turn_id FROM turn_preflight_runs WHERE client_request_id = ?1",
            [turn_request().client_request_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .unwrap();
    assert_eq!(pending, ("pending".into(), None));
    let pipeline = TurnPreflightPipeline::new(
        ReadyPreflight,
        ReadyPreflight,
        SqliteRunMetadataStore::new(reopened.connection()),
        RecordingTurnGateway {
            calls: root.join("gateway-calls"),
            exit_after_submission: false,
        },
    );
    assert_eq!(
        pipeline.start(turn_request()).await.unwrap_err(),
        TurnPreflightError::NativeTurnUnavailable
    );
    assert_eq!(fs::read(root.join("gateway-calls")).unwrap(), b"call\n");
}

struct RecordingCopyGateway {
    inner: LocalArtifactCopyGateway,
    calls: PathBuf,
    exit_after_write: bool,
}

impl ArtifactCopyFilesystem for RecordingCopyGateway {
    fn canonical_project_root(&self, root: &Path) -> Result<PathBuf, ArtifactCopyError> {
        self.inner.canonical_project_root(root)
    }

    fn copy_object(
        &self,
        digest: &str,
        project_root: &Path,
        relative_destination: &str,
        conflict: ArtifactConflictStrategy,
    ) -> Result<String, ArtifactCopyError> {
        record_call(&self.calls);
        let relative_path =
            self.inner
                .copy_object(digest, project_root, relative_destination, conflict)?;
        if self.exit_after_write {
            // The real adapter has replaced the destination; the service has
            // not received its result and cannot have committed a copy receipt.
            std::process::exit(EXIT_AT_SIDE_EFFECT);
        }
        Ok(relative_path)
    }
}

fn prepare_artifact(root: &Path) {
    let database = database(root);
    let project_root = root.join("project");
    fs::create_dir(&project_root).unwrap();
    ProjectService::new(
        SqliteProjectRepository::new(database.connection()),
        NativeProjectFilesystem,
    )
    .open_project(OpenProjectCommand {
        client_request_id: "fixture-project".into(),
        id: ProjectId::new("project-1"),
        name: ProjectName::new("Fixture").unwrap(),
        root: project_root,
    })
    .unwrap();
    let artifacts = ArtifactService::new(
        FilesystemArtifactStore::new(root.join("artifacts"), database.connection()).unwrap(),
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
    fs::write(root.join("artifact-id"), artifact.id).unwrap();
}

fn copy_command(root: &Path) -> CopyArtifactCommand {
    CopyArtifactCommand {
        client_request_id: "exit-copy-request".into(),
        artifact_id: fs::read_to_string(root.join("artifact-id")).unwrap(),
        project_id: "project-1".into(),
        relative_destination: "memo.md".into(),
        conflict: ArtifactConflictStrategy::Overwrite,
        copied_at: 2,
    }
}

#[test]
fn process_exit_after_artifact_write_preserves_user_edit_on_same_id_retry() {
    const CASE: &str = "process_exit_after_artifact_write_preserves_user_edit_on_same_id_retry";
    if let Some(root) = child_root(CASE) {
        let database = database(&root);
        let repository = SqliteArtifactCopyRepository::new(database.connection());
        let files = RecordingCopyGateway {
            inner: LocalArtifactCopyGateway::new(root.join("artifacts")),
            calls: root.join("copy-calls"),
            exit_after_write: true,
        };
        let result = ArtifactCopyService::new(&repository, &files).copy(copy_command(&root));
        panic!("child missed destination-write exit: {result:?}");
    }

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    prepare_artifact(root);
    let destination = root.join("project/memo.md");
    fs::write(&destination, b"original destination").unwrap();
    run_child(CASE, root);
    assert_eq!(fs::read(&destination).unwrap(), b"artifact bytes");
    assert_eq!(fs::read(root.join("copy-calls")).unwrap(), b"call\n");
    fs::write(&destination, b"user edit after process exit").unwrap();

    let reopened = database(root);
    let connection = reopened.connection();
    assert_eq!(
        connection
            .query_row("SELECT count(*) FROM artifact_copies", [], |row| row
                .get::<_, i64>(0),)
            .unwrap(),
        0
    );
    assert_eq!(
        connection
            .query_row(
                "SELECT count(*) FROM idempotency_keys WHERE scope = 'artifact.copy.pending'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        1
    );
    let repository = SqliteArtifactCopyRepository::new(connection);
    let files = RecordingCopyGateway {
        inner: LocalArtifactCopyGateway::new(root.join("artifacts")),
        calls: root.join("copy-calls"),
        exit_after_write: false,
    };
    assert!(matches!(
        ArtifactCopyService::new(&repository, &files).copy(copy_command(root)),
        Err(ArtifactCopyError::OutcomeUnknown)
    ));
    assert_eq!(fs::read(root.join("copy-calls")).unwrap(), b"call\n");
    assert_eq!(
        fs::read(&destination).unwrap(),
        b"user edit after process exit"
    );
    assert_eq!(fs::read_dir(root.join("project")).unwrap().count(), 1);
}
