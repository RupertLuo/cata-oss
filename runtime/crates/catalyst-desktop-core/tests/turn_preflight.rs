use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use catalyst_desktop_core::application::ports::turn_gateway::{
    NativeCapabilityRelease, NativeSkillSelection, NativeTurnAccepted, NativeTurnAttachment,
    NativeTurnAttachmentKind, NativeTurnRequest, TurnGateway, TurnGatewayFuture,
};
use catalyst_desktop_core::application::prompt_assembly::{PromptBlock, PromptProvenance};
use catalyst_desktop_core::application::turn_preflight::{
    AcceptedTurn, PlacementContextResolver, PreparedSkills, RunMetadataStore, SkillPreparer,
    TurnInputAttachment, TurnInputAttachmentEntryKind, TurnInputAttachmentKind, TurnInputSnapshot,
    TurnPreflightError, TurnPreflightPipeline, TurnPreflightRequest, TurnRunSnapshot,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::skills::AtomicSkillRef;
use catalyst_desktop_core::domain::turn_presentations::{
    TurnPresentationDraft, TurnPresentationProfile, TurnPresentationSelectedSkill,
    TurnPresentationSkillSource, TurnPresentationVisibleSkill,
};
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::infrastructure::sqlite::run_metadata_store::SqliteRunMetadataStore;

type TestFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Clone, Default)]
struct Scenario {
    events: Arc<Mutex<Vec<&'static str>>>,
    accepted: Arc<Mutex<Option<AcceptedTurn>>>,
    request_digests: Arc<Mutex<Vec<String>>>,
    fail_placement: bool,
    resolved_cwd: Option<PathBuf>,
    gateway_cwd: Arc<Mutex<Option<PathBuf>>>,
}

impl Scenario {
    fn event(&self, event: &'static str) {
        self.events.lock().unwrap().push(event);
    }
}

impl PlacementContextResolver for Scenario {
    fn resolve(
        &self,
        _thread_id: &ThreadId,
        _revision: i64,
    ) -> Result<Option<PathBuf>, TurnPreflightError> {
        self.event("placement");
        if self.fail_placement {
            return Err(TurnPreflightError::PlacementInvalid);
        }
        Ok(self.resolved_cwd.clone())
    }
}

impl SkillPreparer for Scenario {
    fn prepare<'a>(
        &'a self,
        _thread_id: &'a ThreadId,
    ) -> TestFuture<'a, Result<PreparedSkills, TurnPreflightError>> {
        Box::pin(async move {
            self.event("skills");
            Ok(PreparedSkills {
                atomics: vec![
                    AtomicSkillRef::new("private-research", "1.0.9", "a".repeat(64)).unwrap(),
                ],
                selected_skills: vec![
                    NativeSkillSelection::new(
                        "private-research",
                        "skill://catalyst-private/private-research/1.0.9/SKILL.md",
                    )
                    .unwrap(),
                ],
                policy_revision: "policy-revision".to_string(),
                allowed_skill_releases: vec![
                    NativeCapabilityRelease::new("private-research", "1.0.9", "a".repeat(64))
                        .unwrap(),
                ],
                selected_plugin_ids: vec!["drive".to_string()],
                presentation: presentation(),
            })
        })
    }
}

impl RunMetadataStore for Scenario {
    fn accepted(
        &self,
        _client_request_id: &str,
    ) -> Result<Option<AcceptedTurn>, TurnPreflightError> {
        self.event("lookup");
        Ok(self.accepted.lock().unwrap().clone())
    }

    fn begin(&self, snapshot: &TurnRunSnapshot) -> Result<(), TurnPreflightError> {
        self.event("pending");
        assert_eq!(snapshot.atomic_skills.len(), 1);
        assert_eq!(snapshot.policy_revision, "policy-revision");
        assert_eq!(snapshot.request_digest.len(), 64);
        self.request_digests
            .lock()
            .unwrap()
            .push(snapshot.request_digest.clone());
        let encoded = format!("{snapshot:?}");
        assert!(!encoded.contains("DECRYPTED PRIVATE SKILL BODY"));
        Ok(())
    }

    fn accept(
        &self,
        snapshot: &TurnRunSnapshot,
        accepted: &NativeTurnAccepted,
        _accepted_at: i64,
    ) -> Result<AcceptedTurn, TurnPreflightError> {
        self.event("accepted");
        let result = AcceptedTurn {
            client_request_id: snapshot.client_request_id.clone(),
            thread_id: snapshot.thread_id.clone(),
            turn_id: accepted.turn_id.clone(),
            presentation: snapshot.presentation.clone(),
            input: TurnInputSnapshot {
                client_request_id: snapshot.client_request_id.clone(),
                thread_id: snapshot.thread_id.clone(),
                turn_id: accepted.turn_id.clone(),
                attachments: snapshot.attachments.clone(),
            },
        };
        *self.accepted.lock().unwrap() = Some(result.clone());
        Ok(result)
    }
}

impl TurnGateway for Scenario {
    fn start<'a>(&'a self, request: NativeTurnRequest) -> TurnGatewayFuture<'a> {
        Box::pin(async move {
            *self.gateway_cwd.lock().unwrap() = request.cwd().map(Path::to_path_buf);
            self.event("gateway");
            assert_eq!(request.thread_id.as_str(), "thread-1");
            assert_eq!(request.visible_prompt(), "visible user prompt");
            assert!(request.application_context().contains("quickstart prompt"));
            assert!(
                !request
                    .application_context()
                    .contains("DECRYPTED PRIVATE SKILL BODY")
            );
            assert_eq!(request.selected_skills().len(), 1);
            assert_eq!(request.attachments().len(), 2);
            assert_eq!(request.attachments()[0].name(), "brief.pdf");
            assert_eq!(
                Path::new(request.attachments()[0].path())
                    .file_name()
                    .and_then(|name| name.to_str()),
                Some("brief.pdf")
            );
            assert_eq!(
                request.attachments()[0].kind(),
                NativeTurnAttachmentKind::File
            );
            assert_eq!(
                request.attachments()[1].kind(),
                NativeTurnAttachmentKind::Image
            );
            assert_eq!(request.allowed_skills().len(), 1);
            assert_eq!(request.selected_plugin_ids(), ["drive"]);
            assert_eq!(request.selected_skills()[0].name(), "private-research");
            assert_eq!(
                request.selected_skills()[0].path(),
                "skill://catalyst-private/private-research/1.0.9/SKILL.md"
            );
            let prompt = request.application_context();
            assert!(prompt.contains("quickstart prompt"));
            assert!(!prompt.contains("visible user prompt"));
            let debug = format!("{request:?}");
            assert!(!debug.contains("visible user prompt"));
            assert!(!debug.contains("skill://"));
            assert!(!debug.contains("/tmp/brief.pdf"));
            assert!(!debug.contains("plugin_member_count"));
            Ok(NativeTurnAccepted {
                turn_id: "turn-native-1".to_string(),
            })
        })
    }
}

fn request() -> TurnPreflightRequest {
    TurnPreflightRequest {
        client_request_id: "request-1".to_string(),
        thread_id: ThreadId::new("thread-1"),
        placement_revision: 7,
        visible_prompt: "visible user prompt".to_string(),
        contributed_blocks: vec![PromptBlock::new(
            PromptProvenance::QuickStart,
            "quickstart prompt",
        )],
        input_attachments: vec![
            input_attachment("brief.pdf", "/tmp/brief.pdf", TurnInputAttachmentKind::File),
            input_attachment(
                "chart.png",
                "/tmp/chart.png",
                TurnInputAttachmentKind::Image,
            ),
        ],
        attachments: vec![
            NativeTurnAttachment::new(
                "brief.pdf",
                "/tmp/brief.pdf",
                NativeTurnAttachmentKind::File,
            )
            .unwrap(),
            NativeTurnAttachment::new(
                "chart.png",
                "/tmp/chart.png",
                NativeTurnAttachmentKind::Image,
            )
            .unwrap(),
        ],
        requested_at: 100,
    }
}

fn input_attachment(name: &str, path: &str, kind: TurnInputAttachmentKind) -> TurnInputAttachment {
    TurnInputAttachment {
        name: name.to_string(),
        path: path.to_string(),
        kind,
        entry_kind: TurnInputAttachmentEntryKind::File,
        files: Vec::new(),
    }
}

fn presentation() -> TurnPresentationDraft {
    TurnPresentationDraft {
        profile: TurnPresentationProfile::Default,
        visible_skills: vec![
            TurnPresentationVisibleSkill::new("private-research", "1.0.9", "Private Research")
                .unwrap(),
        ],
        selected_skills: vec![
            TurnPresentationSelectedSkill::new(
                "private-research",
                "1.0.9",
                "Private Research",
                TurnPresentationSkillSource::Explicit,
            )
            .unwrap(),
        ],
    }
}

fn pipeline(scenario: Scenario) -> TurnPreflightPipeline<Scenario, Scenario, Scenario, Scenario> {
    TurnPreflightPipeline::new(
        scenario.clone(),
        scenario.clone(),
        scenario.clone(),
        scenario,
    )
}

#[tokio::test]
async fn runs_the_fixed_preflight_order_and_starts_exactly_one_native_turn() {
    let scenario = Scenario::default();
    let result = pipeline(scenario.clone()).start(request()).await.unwrap();

    assert_eq!(result.turn_id, "turn-native-1");
    assert_eq!(result.presentation, presentation());
    assert_eq!(
        *scenario.events.lock().unwrap(),
        vec![
            "lookup",
            "placement",
            "skills",
            "pending",
            "gateway",
            "accepted"
        ]
    );
}

#[tokio::test]
async fn resolved_primary_workspace_reaches_the_native_gateway() {
    let scenario = Scenario {
        resolved_cwd: Some(PathBuf::from("/projects/alpha")),
        ..Scenario::default()
    };

    pipeline(scenario.clone()).start(request()).await.unwrap();

    assert_eq!(
        scenario.gateway_cwd.lock().unwrap().as_deref(),
        Some(Path::new("/projects/alpha")),
    );
}

#[tokio::test]
async fn a_preflight_failure_never_starts_a_turn_or_commits_the_selection() {
    let scenario = Scenario {
        fail_placement: true,
        ..Scenario::default()
    };

    let error = pipeline(scenario.clone())
        .start(request())
        .await
        .unwrap_err();

    assert_eq!(error, TurnPreflightError::PlacementInvalid);
    assert_eq!(
        *scenario.events.lock().unwrap(),
        vec!["lookup", "placement"]
    );
}

#[tokio::test]
async fn an_accepted_client_request_id_returns_the_original_turn_without_resubmission() {
    let scenario = Scenario::default();
    let pipeline = pipeline(scenario.clone());
    let first = pipeline.start(request()).await.unwrap();
    scenario.events.lock().unwrap().clear();

    let second = pipeline.start(request()).await.unwrap();

    assert_eq!(second, first);
    assert_eq!(*scenario.events.lock().unwrap(), vec!["lookup"]);
}

#[tokio::test]
async fn an_accepted_client_request_id_rejects_changed_display_inputs() {
    let scenario = Scenario::default();
    let pipeline = pipeline(scenario.clone());
    pipeline.start(request()).await.unwrap();

    let mut changed = request();
    changed.input_attachments[0].path = "/tmp/changed/brief.pdf".to_string();

    assert_eq!(
        pipeline.start(changed).await.unwrap_err(),
        TurnPreflightError::MetadataUnavailable
    );
    assert_eq!(
        *scenario.events.lock().unwrap(),
        vec![
            "lookup",
            "placement",
            "skills",
            "pending",
            "gateway",
            "accepted",
            "lookup"
        ]
    );
}

#[tokio::test]
async fn attachment_paths_are_part_of_the_idempotency_digest() {
    let first_scenario = Scenario::default();
    pipeline(first_scenario.clone())
        .start(request())
        .await
        .unwrap();

    let second_scenario = Scenario::default();
    let mut changed = request();
    changed.client_request_id = "request-2".to_string();
    changed.attachments[0] = NativeTurnAttachment::new(
        "brief.pdf",
        "/tmp/other/brief.pdf",
        NativeTurnAttachmentKind::File,
    )
    .unwrap();
    pipeline(second_scenario.clone())
        .start(changed)
        .await
        .unwrap();

    assert_ne!(
        first_scenario.request_digests.lock().unwrap()[0],
        second_scenario.request_digests.lock().unwrap()[0]
    );
}

#[test]
fn sqlite_accept_is_atomic_and_survives_restart_without_storing_effective_prompt() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite3");
    let database = WorkspaceDatabase::open(&path).unwrap();
    let thread_id = ThreadId::new("thread-persisted");
    let atomic = AtomicSkillRef::new("private-research", "1.0.9", "b".repeat(64)).unwrap();
    let snapshot = TurnRunSnapshot {
        client_request_id: "request-persisted".to_string(),
        thread_id: thread_id.clone(),
        placement_revision: 3,
        attachments: vec![input_attachment(
            "brief.pdf",
            "/tmp/brief.pdf",
            TurnInputAttachmentKind::File,
        )],
        atomic_skills: vec![atomic],
        policy_revision: "policy-revision".to_string(),
        request_digest: "c".repeat(64),
        requested_at: 200,
        presentation: presentation(),
    };
    let store = SqliteRunMetadataStore::new(database.connection());
    store.begin(&snapshot).unwrap();
    let columns = database
        .connection()
        .prepare("PRAGMA table_info(turn_preflight_runs)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(columns.contains(&"policy_revision".to_string()));
    assert!(columns.contains(&"request_digest".to_string()));
    assert!(columns.contains(&"attachments_json".to_string()));
    assert!(
        columns
            .iter()
            .all(|column| !column.contains("prompt") && !column.contains("body"))
    );
    for table in ["turn_presentations", "turn_presentation_skills"] {
        let columns = database
            .connection()
            .prepare(&format!("PRAGMA table_info({table})"))
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(columns.iter().all(|column| {
            !column.contains("prompt") && !column.contains("body") && !column.contains("ciphertext")
        }));
    }
    let mut retry = snapshot.clone();
    retry.requested_at = 999;
    assert_eq!(
        store.begin(&retry).unwrap_err(),
        TurnPreflightError::NativeTurnUnavailable
    );
    let mut changed = snapshot.clone();
    changed.policy_revision = "changed-policy".to_string();
    assert_eq!(
        store.begin(&changed).unwrap_err(),
        TurnPreflightError::MetadataUnavailable
    );
    let accepted = store
        .accept(
            &snapshot,
            &NativeTurnAccepted {
                turn_id: "turn-persisted".to_string(),
            },
            201,
        )
        .unwrap();
    assert_eq!(accepted.turn_id, "turn-persisted");
    assert_eq!(accepted.presentation, presentation());
    drop(database);

    let reopened = WorkspaceDatabase::open(&path).unwrap();
    let store = SqliteRunMetadataStore::new(reopened.connection());
    let restored = store.accepted("request-persisted").unwrap().unwrap();
    assert_eq!(restored, accepted);
    assert_eq!(restored.input.attachments, snapshot.attachments);
    let bytes = std::fs::read(path).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("DECRYPTED PRIVATE SKILL BODY"));
}

// Core recovery regression: a real temporary SQLite journal and a controlled native
// gateway model acceptance followed by a lost reply, failed commit or dropped waiter.
// This does not prove a real Provider or OS crash; it proves restart cannot redispatch.
#[tokio::test]
async fn sqlite_unknown_native_submission_is_not_dispatched_again_after_restart() {
    #[derive(Clone, Copy)]
    enum Failure {
        Commit,
        Reply,
        Cancellation,
    }
    struct Gateway {
        calls: Arc<Mutex<usize>>,
        failure: Option<Failure>,
    }
    impl TurnGateway for Gateway {
        fn start<'a>(&'a self, _request: NativeTurnRequest) -> TurnGatewayFuture<'a> {
            Box::pin(async move {
                *self.calls.lock().unwrap() += 1;
                match self.failure {
                    Some(Failure::Reply) => Err(
                        catalyst_desktop_core::application::ports::turn_gateway::TurnGatewayError,
                    ),
                    Some(Failure::Cancellation) => std::future::pending().await,
                    _ => Ok(NativeTurnAccepted {
                        turn_id: "accepted-native-turn".into(),
                    }),
                }
            })
        }
    }

    for failure in [Failure::Commit, Failure::Reply, Failure::Cancellation] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("workspace.sqlite3");
        let calls = Arc::new(Mutex::new(0));
        {
            let database = WorkspaceDatabase::open(&path).unwrap();
            if matches!(failure, Failure::Commit) {
                database.connection().execute_batch(
                    "CREATE TRIGGER reject_accept BEFORE UPDATE OF status ON turn_preflight_runs
                     WHEN NEW.status = 'accepted' BEGIN SELECT RAISE(ABORT, 'injected'); END;",
                ).unwrap();
            }
            let scenario = Scenario::default();
            let pipeline = TurnPreflightPipeline::new(
                scenario.clone(),
                scenario,
                SqliteRunMetadataStore::new(database.connection()),
                Gateway {
                    calls: calls.clone(),
                    failure: Some(failure),
                },
            );
            let mut submission = Box::pin(pipeline.start(request()));
            if matches!(failure, Failure::Cancellation) {
                let mut context = std::task::Context::from_waker(std::task::Waker::noop());
                assert!(submission.as_mut().poll(&mut context).is_pending());
            } else {
                assert!(submission.as_mut().await.is_err());
            }
            drop(submission);
            assert_eq!(*calls.lock().unwrap(), 1);
        }
        let reopened = WorkspaceDatabase::open(&path).unwrap();
        reopened
            .connection()
            .execute_batch("DROP TRIGGER IF EXISTS reject_accept")
            .unwrap();
        let scenario = Scenario::default();
        let pipeline = TurnPreflightPipeline::new(
            scenario.clone(),
            scenario,
            SqliteRunMetadataStore::new(reopened.connection()),
            Gateway {
                calls: calls.clone(),
                failure: None,
            },
        );
        assert_eq!(
            pipeline.start(request()).await.unwrap_err(),
            TurnPreflightError::NativeTurnUnavailable
        );
        assert_eq!(
            *calls.lock().unwrap(),
            1,
            "unknown acceptance must not be replayed"
        );
    }
}
