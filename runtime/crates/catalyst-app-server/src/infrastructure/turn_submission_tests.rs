use crate::application::turns::{
    TurnSubmissionCommand, TurnSubmissionError, TurnSubmissionService,
};
use crate::infrastructure::sqlite::SharedDatabase;
use catalyst_desktop_core::application::ports::plugin_grant_repository::PluginGrantRepository;
use catalyst_desktop_core::application::ports::turn_gateway::{
    NativeTurnAccepted, NativeTurnRequest, TurnGateway, TurnGatewayError, TurnGatewayFuture,
};
use catalyst_desktop_core::application::turn_preflight::TurnPreflightError;
use catalyst_desktop_core::domain::plugins::{PluginCapabilityRoot, PluginDescriptor, PluginTrust};
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::infrastructure::sqlite::plugin_grant_repository::SqlitePluginGrantRepository;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

struct SubmissionFixture {
    _home: tempfile::TempDir,
    service: TurnSubmissionService,
    database: SharedDatabase,
    calls: Arc<AtomicUsize>,
}

impl SubmissionFixture {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let database = Arc::new(Mutex::new(
            WorkspaceDatabase::open(home.path().join("workspace.sqlite3")).unwrap(),
        ));
        let runtime = catalyst_runtime::test_support::test_product_runtime();
        let service =
            TurnSubmissionService::new(crate::application::turns::ports::TurnSubmissionPorts {
                placement: Arc::new(
                    super::sqlite::placement_context_resolver::SqlitePlacementContextResolver::new(
                        database.clone(),
                    ),
                ),
                runs: Arc::new(
                    super::sqlite::run_metadata_store::SharedRunMetadataStore::new(
                        database.clone(),
                    ),
                ),
                grants: Arc::new(
                    super::sqlite::plugin_grant_repository::SharedPluginGrantRepository::new(
                        database.clone(),
                    ),
                ),
                skills: Arc::new(
                    super::skills::private_skill_preparation::PrivateSkillPreparation::new(
                        database.clone(),
                        runtime.private_skill_provider.clone(),
                    ),
                ),
                attachments: Arc::new(
                    super::filesystem::local_attachment_normalizer::LocalAttachmentNormalizer,
                ),
            });
        Self {
            _home: home,
            service,
            database,
            calls: Arc::new(AtomicUsize::new(0)),
        }
    }

    fn command(&self) -> TurnSubmissionCommand {
        TurnSubmissionCommand {
            client_request_id: "request-1".into(),
            thread_id: "thread-1".into(),
            placement_revision: 0,
            prompt: "hello".into(),
            attachments: vec![],
            explicit_skills: vec![],
            external_capabilities: vec![],
        }
    }

    fn plugins(&self) -> Vec<PluginDescriptor> {
        vec![
            PluginDescriptor::new(
                "drive",
                "1.2.3",
                PluginTrust::Reviewed,
                true,
                true,
                vec![PluginCapabilityRoot::new("drive", "Drive").unwrap()],
            )
            .unwrap(),
        ]
    }

    fn gateway(&self, fail: bool) -> RecordingGateway {
        RecordingGateway {
            database: self.database.clone(),
            calls: self.calls.clone(),
            fail,
        }
    }

    fn frozen_grants(
        &self,
    ) -> Option<
        catalyst_desktop_core::application::ports::plugin_grant_repository::PluginGrantRunSnapshot,
    > {
        let db = self.database.lock().unwrap();
        SqlitePluginGrantRepository::new(db.connection())
            .run("native-turn-1")
            .unwrap()
    }
}

struct RecordingGateway {
    database: SharedDatabase,
    calls: Arc<AtomicUsize>,
    fail: bool,
}

impl TurnGateway for RecordingGateway {
    fn start<'a>(&'a self, request: NativeTurnRequest) -> TurnGatewayFuture<'a> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            assert_eq!(request.selected_plugin_ids(), &["drive".to_string()]);
            let db = self.database.lock().unwrap();
            assert!(
                SqlitePluginGrantRepository::new(db.connection())
                    .run("native-turn-1")
                    .unwrap()
                    .is_none(),
                "grants must not freeze before native acceptance"
            );
            if self.fail {
                Err(TurnGatewayError)
            } else {
                Ok(NativeTurnAccepted {
                    turn_id: "native-turn-1".into(),
                })
            }
        })
    }
}

#[tokio::test]
async fn accepted_submission_freezes_grants_and_replay_does_not_resubmit() {
    let fixture = SubmissionFixture::new();
    let accepted = fixture
        .service
        .start(
            fixture.command(),
            vec![],
            fixture.plugins(),
            fixture.gateway(false),
        )
        .await
        .unwrap();
    let frozen = fixture
        .frozen_grants()
        .expect("native acceptance freezes grants");
    assert_eq!(frozen.thread_id.as_str(), "thread-1");
    assert_eq!(frozen.grants.len(), 1);
    assert_eq!(frozen.grants[0].plugin_id, "drive");
    assert_eq!(frozen.grants[0].version, "1.2.3");
    assert_eq!(frozen.grants[0].capability_root_id, "drive");
    let replay = fixture
        .service
        .start(
            fixture.command(),
            vec![],
            fixture.plugins(),
            fixture.gateway(false),
        )
        .await
        .unwrap();
    assert_eq!(replay, accepted);
    assert_eq!(fixture.calls.load(Ordering::SeqCst), 1);
    assert_eq!(fixture.frozen_grants().unwrap(), frozen);
}

#[tokio::test]
async fn failed_native_submission_does_not_freeze_grants() {
    let fixture = SubmissionFixture::new();
    let error = fixture
        .service
        .start(
            fixture.command(),
            vec![],
            fixture.plugins(),
            fixture.gateway(true),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        TurnSubmissionError::Preflight(TurnPreflightError::NativeTurnUnavailable)
    ));
    assert_eq!(fixture.calls.load(Ordering::SeqCst), 1);
    assert!(fixture.frozen_grants().is_none());
    // Native failure may mean a lost acceptance reply. Preserve its request
    // identity without issuing another native submission or freezing grants.
    let retry = fixture
        .service
        .start(
            fixture.command(),
            vec![],
            fixture.plugins(),
            fixture.gateway(false),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        retry,
        TurnSubmissionError::Preflight(TurnPreflightError::NativeTurnUnavailable)
    ));
    assert_eq!(fixture.calls.load(Ordering::SeqCst), 1);
    assert!(fixture.frozen_grants().is_none());
}
