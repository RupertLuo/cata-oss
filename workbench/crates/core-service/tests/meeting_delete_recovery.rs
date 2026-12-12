use std::future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use catalyst_core_service::{
    ConversationWorkspaceStore, MeetingConversationError, MeetingConversationFuture,
    MeetingConversationPort, MeetingConversationStart, MeetingJobSupervisor,
    MeetingTurnObservation, MeetingTurnRequest, MeetingTurnState,
};
use catalyst_meeting::{ImportSource, MeetingId, MeetingService, MeetingTitle};
use tempfile::TempDir;
use tokio::sync::Mutex as AsyncMutex;

struct DeletionConversation {
    fail_delete: AtomicBool,
    deleted: Mutex<Vec<String>>,
    #[cfg(unix)]
    lock_record_staging: Mutex<Option<std::path::PathBuf>>,
}

impl MeetingConversationPort for DeletionConversation {
    fn start_thread(
        &self,
        _request: MeetingConversationStart,
    ) -> MeetingConversationFuture<String> {
        Box::pin(future::pending())
    }

    fn delete_thread(&self, thread_id: String) -> MeetingConversationFuture<()> {
        self.deleted.lock().unwrap().push(thread_id);
        #[cfg(unix)]
        if let Some(path) = self.lock_record_staging.lock().unwrap().take() {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o500)).unwrap();
        }
        let fail = self.fail_delete.load(Ordering::SeqCst);
        Box::pin(async move {
            if fail {
                Err(MeetingConversationError::Runtime)
            } else {
                Ok(())
            }
        })
    }

    fn start_turn(
        &self,
        _thread_id: String,
        _request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        Box::pin(future::pending())
    }

    fn observe_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation> {
        Box::pin(future::pending())
    }

    fn inspect_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState> {
        Box::pin(async { Ok(MeetingTurnState::InProgress) })
    }
}

struct DeleteFixture {
    _temp: TempDir,
    meeting_root: std::path::PathBuf,
    workspace_store: std::path::PathBuf,
    workspace: std::path::PathBuf,
    record: std::path::PathBuf,
    meeting_id: MeetingId,
    service: Arc<AsyncMutex<MeetingService>>,
    conversation: Arc<DeletionConversation>,
    supervisor: MeetingJobSupervisor,
}

impl DeleteFixture {
    fn trashed() -> Self {
        let temp = TempDir::new().unwrap();
        let meeting_root = temp.path().join("meetings");
        let workspace_store = temp.path().join("workspaces");
        let workspace = workspace_store.join("0123456789abcdef").join("w");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(workspace.join("thread.txt"), "hidden thread workspace").unwrap();
        let source = temp.path().join("source.txt");
        std::fs::write(&source, "会议逐字稿").unwrap();
        let mut service = MeetingService::open(&meeting_root).unwrap();
        let detail = service
            .import_sources(
                "account-1",
                MeetingTitle::new("待永久删除").unwrap(),
                vec![ImportSource {
                    path: source,
                    original_name: None,
                }],
                1,
            )
            .unwrap();
        service
            .bind_thread(
                "account-1",
                &detail.meeting.meeting_id,
                "thread-delete",
                workspace.to_str().unwrap(),
                2,
            )
            .unwrap();
        service
            .trash("account-1", &detail.meeting.meeting_id, 3)
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        let record = service.record_directory(&meeting_id);
        let service = Arc::new(AsyncMutex::new(service));
        let conversation = Arc::new(DeletionConversation {
            fail_delete: AtomicBool::new(false),
            deleted: Mutex::new(Vec::new()),
            #[cfg(unix)]
            lock_record_staging: Mutex::new(None),
        });
        let supervisor = MeetingJobSupervisor::new(
            service.clone(),
            ConversationWorkspaceStore::new(workspace_store.clone()),
            conversation.clone(),
            None,
        );
        Self {
            _temp: temp,
            meeting_root,
            workspace_store,
            workspace,
            record,
            meeting_id,
            service,
            conversation,
            supervisor,
        }
    }

    fn record_staging(&self) -> std::path::PathBuf {
        self.meeting_root
            .join(".delete")
            .join(self.meeting_id.as_str())
            .join("record")
    }

    fn workspace_staging(&self) -> std::path::PathBuf {
        self.workspace_store
            .join(".meeting-delete")
            .join(self.meeting_id.as_str())
    }

    fn stage_record_and_workspace(&self) {
        std::fs::create_dir_all(self.record_staging().parent().unwrap()).unwrap();
        std::fs::rename(&self.record, self.record_staging()).unwrap();
        std::fs::create_dir_all(self.workspace_staging().parent().unwrap()).unwrap();
        std::fs::rename(&self.workspace, self.workspace_staging()).unwrap();
    }

    async fn meeting_exists(&self) -> bool {
        self.service
            .lock()
            .await
            .detail("account-1", &self.meeting_id)
            .is_ok()
    }
}

#[tokio::test]
async fn sqlite_failure_restores_staged_record_and_workspace_before_any_tail_cleanup() {
    let fixture = DeleteFixture::trashed();
    rusqlite::Connection::open(fixture.meeting_root.join("meeting-v1.sqlite3"))
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_meeting_delete
             BEFORE DELETE ON meetings
             BEGIN
                 SELECT RAISE(ABORT, 'injected delete failure');
             END;",
        )
        .unwrap();

    assert!(
        fixture
            .supervisor
            .permanently_delete("account-1", &fixture.meeting_id)
            .await
            .is_err()
    );

    assert!(fixture.record.is_dir());
    assert!(fixture.workspace.is_dir());
    assert!(fixture.meeting_exists().await);
    assert!(!fixture.record_staging().exists());
    assert!(!fixture.record_staging().parent().unwrap().exists());
    assert!(!fixture.workspace_staging().exists());
    assert!(fixture.conversation.deleted.lock().unwrap().is_empty());
}

#[tokio::test]
async fn thread_delete_failure_does_not_change_sqlite_delete_success() {
    let fixture = DeleteFixture::trashed();
    fixture
        .conversation
        .fail_delete
        .store(true, Ordering::SeqCst);

    fixture
        .supervisor
        .permanently_delete("account-1", &fixture.meeting_id)
        .await
        .unwrap();

    assert!(!fixture.meeting_exists().await);
    assert!(!fixture.record.exists());
    assert!(!fixture.workspace.exists());
    assert_eq!(
        fixture.conversation.deleted.lock().unwrap().as_slice(),
        ["thread-delete"]
    );
}

#[cfg(unix)]
#[tokio::test]
async fn tail_record_cleanup_failure_does_not_change_sqlite_delete_success() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = DeleteFixture::trashed();
    *fixture.conversation.lock_record_staging.lock().unwrap() = Some(fixture.record_staging());

    fixture
        .supervisor
        .permanently_delete("account-1", &fixture.meeting_id)
        .await
        .unwrap();

    assert!(!fixture.meeting_exists().await);
    assert!(fixture.record_staging().is_dir());
    assert!(!fixture.workspace.exists());
    std::fs::set_permissions(
        fixture.record_staging(),
        std::fs::Permissions::from_mode(0o700),
    )
    .unwrap();
}

#[tokio::test]
async fn startup_restores_staging_when_sqlite_still_owns_the_meeting() {
    let fixture = DeleteFixture::trashed();
    fixture.stage_record_and_workspace();

    fixture.supervisor.recover_deletions().await.unwrap();

    assert!(fixture.meeting_exists().await);
    assert!(fixture.record.is_dir());
    assert!(fixture.workspace.is_dir());
    assert!(!fixture.record_staging().exists());
    assert!(!fixture.workspace_staging().exists());
}

#[tokio::test]
async fn startup_cleans_staging_after_sqlite_delete_success() {
    let fixture = DeleteFixture::trashed();
    fixture.stage_record_and_workspace();
    fixture
        .service
        .lock()
        .await
        .permanently_delete("account-1", &fixture.meeting_id)
        .unwrap();

    fixture.supervisor.recover_deletions().await.unwrap();

    assert!(!fixture.meeting_exists().await);
    assert!(!fixture.record.exists());
    assert!(!fixture.workspace.exists());
    assert!(!fixture.record_staging().exists());
    assert!(!fixture.workspace_staging().exists());
}
