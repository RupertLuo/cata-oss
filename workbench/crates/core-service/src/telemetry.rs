//! Best-effort product telemetry primitives.
//! This module deliberately contains no network or business-transaction dependency.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const MAX_EVENT_BYTES: usize = 2 * 1024;
pub const MAX_QUEUE_BYTES: u64 = 10 * 1024 * 1024;
pub const QUEUE_RECLAIM_BYTES: u64 = 8 * 1024 * 1024;

const ACTIONS: &[&str] = &[
    TelemetryAction::ThreadCreated.as_str(),
    TelemetryAction::ThreadOpened.as_str(),
    TelemetryAction::ThreadArchived.as_str(),
    TelemetryAction::ThreadUnarchived.as_str(),
    TelemetryAction::TurnStarted.as_str(),
    TelemetryAction::TurnCompleted.as_str(),
    TelemetryAction::TurnFailed.as_str(),
    TelemetryAction::TaskStarted.as_str(),
    TelemetryAction::TaskCompleted.as_str(),
    TelemetryAction::TaskFailed.as_str(),
    TelemetryAction::RecordStarted.as_str(),
    TelemetryAction::RecordStopped.as_str(),
    TelemetryAction::TranscriptCompleted.as_str(),
    TelemetryAction::GenerationCompleted.as_str(),
    TelemetryAction::ArticleOpened.as_str(),
    TelemetryAction::ReportOpened.as_str(),
    TelemetryAction::ItemStarted.as_str(),
    TelemetryAction::CatalogOpened.as_str(),
    TelemetryAction::NotificationSeen.as_str(),
    TelemetryAction::NotificationDismissed.as_str(),
    TelemetryAction::Created.as_str(),
    TelemetryAction::Opened.as_str(),
    TelemetryAction::Navigated.as_str(),
    TelemetryAction::LoadCompleted.as_str(),
    TelemetryAction::LoadFailed.as_str(),
    TelemetryAction::Zoomed.as_str(),
    TelemetryAction::Exported.as_str(),
    TelemetryAction::SessionStarted.as_str(),
    TelemetryAction::Saved.as_str(),
    TelemetryAction::Closed.as_str(),
    TelemetryAction::FileCreated.as_str(),
    TelemetryAction::FileOpened.as_str(),
    TelemetryAction::FileDeleted.as_str(),
    TelemetryAction::WorkspaceOpened.as_str(),
    TelemetryAction::ContextSubmitted.as_str(),
    TelemetryAction::ContextSubmissionFailed.as_str(),
    TelemetryAction::ContextCancelled.as_str(),
    TelemetryAction::Refreshed.as_str(),
    TelemetryAction::Searched.as_str(),
    TelemetryAction::Favorited.as_str(),
    TelemetryAction::Unfavorited.as_str(),
    TelemetryAction::ChartLoaded.as_str(),
    TelemetryAction::RelatedReportOpened.as_str(),
];

const MODULES: &[&str] = &[
    TelemetryModule::Conversation.as_str(),
    TelemetryModule::Meeting.as_str(),
    TelemetryModule::PptPro.as_str(),
    TelemetryModule::SelectedChannel.as_str(),
    TelemetryModule::ResearchRepository.as_str(),
    TelemetryModule::Quickstart.as_str(),
    TelemetryModule::Automation.as_str(),
    TelemetryModule::Browser.as_str(),
    TelemetryModule::Preview.as_str(),
    TelemetryModule::OfficeEditor.as_str(),
    TelemetryModule::WorkspaceFiles.as_str(),
    TelemetryModule::CardConversation.as_str(),
    TelemetryModule::HomeFeed.as_str(),
    TelemetryModule::Market.as_str(),
    TelemetryModule::PrivateMarkets.as_str(),
];

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ProductTelemetryEvent {
    pub event_id: String,
    pub module: String,
    pub action: String,
    pub occurred_at: String,
    pub success: Option<bool>,
    pub duration_ms: Option<u64>,
    pub error_code: Option<String>,
}

impl ProductTelemetryEvent {
    /// Typed constructor: module/action come from the enums so they always pass
    /// `validate_event`. Prefer this over building the struct with string literals
    /// so the compiler rejects unknown module/action at the call site.
    pub fn typed(
        module: TelemetryModule,
        action: TelemetryAction,
        event_id: impl Into<String>,
        success: bool,
        duration_ms: Option<u64>,
        error_code: Option<String>,
    ) -> Self {
        Self {
            event_id: event_id.into(),
            module: module.as_str().to_owned(),
            action: action.as_str().to_owned(),
            occurred_at: chrono::Utc::now().to_rfc3339(),
            success: Some(success),
            duration_ms,
            error_code,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct TelemetryBucket {
    pub bucket_start: String,
    pub bucket_end: String,
    pub module: String,
    pub action: String,
    pub success_count: u64,
    pub failure_count: u64,
    pub total_duration_ms: u64,
    pub unknown_count: u64,
    pub duration_count: u64,
}

pub fn validate_event(event: &ProductTelemetryEvent) -> bool {
    if event.event_id.is_empty()
        || event.event_id.len() > 128
        || !MODULES.contains(&event.module.as_str())
    {
        return false;
    }
    if event.action.is_empty()
        || event.action.len() > 64
        || !ACTIONS.contains(&event.action.as_str())
        || event.occurred_at.is_empty()
    {
        return false;
    }
    if event.error_code.as_ref().is_some_and(|v| {
        v.len() > 64
            || !v
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    }) {
        return false;
    }
    serde_json::to_vec(event).is_ok_and(|bytes| bytes.len() <= MAX_EVENT_BYTES)
}

pub fn bucket_start_utc(occurred_at: &str) -> Option<String> {
    let parsed = chrono::DateTime::parse_from_rfc3339(occurred_at)
        .ok()?
        .with_timezone(&chrono::Utc);
    let timestamp = parsed.timestamp() - parsed.timestamp().rem_euclid(600);
    chrono::DateTime::from_timestamp(timestamp, 0).map(|v| v.to_rfc3339())
}

pub fn aggregate(
    events: impl IntoIterator<Item = ProductTelemetryEvent>,
) -> BTreeMap<(String, String, String), TelemetryBucket> {
    let mut result = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for event in events {
        if !validate_event(&event) || !seen.insert(event.event_id.clone()) {
            continue;
        }
        let Some(bucket_start) = bucket_start_utc(&event.occurred_at) else {
            continue;
        };
        let key = (
            bucket_start.clone(),
            event.module.clone(),
            event.action.clone(),
        );
        let bucket = result.entry(key).or_insert_with(|| TelemetryBucket {
            bucket_start: bucket_start.clone(),
            bucket_end: chrono::DateTime::from_timestamp(
                chrono::DateTime::parse_from_rfc3339(&bucket_start)
                    .map(|v| v.timestamp())
                    .unwrap_or_default()
                    + 600,
                0,
            )
            .map(|v| v.to_rfc3339())
            .unwrap_or_default(),
            module: event.module.clone(),
            action: event.action.clone(),
            ..Default::default()
        });
        match event.success {
            Some(true) => bucket.success_count += 1,
            Some(false) => bucket.failure_count += 1,
            None => bucket.unknown_count += 1,
        }
        bucket.duration_count += u64::from(event.duration_ms.is_some());
        bucket.total_duration_ms = bucket
            .total_duration_ms
            .saturating_add(event.duration_ms.unwrap_or_default());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn event(time: &str, success: Option<bool>) -> ProductTelemetryEvent {
        ProductTelemetryEvent {
            event_id: format!("id-{time}-{success:?}"),
            module: "meeting".into(),
            action: "record_started".into(),
            occurred_at: time.into(),
            success,
            duration_ms: Some(10),
            error_code: None,
        }
    }
    #[test]
    fn aggregates_into_ten_minute_utc_buckets() {
        let result = aggregate([
            event("2026-09-12T01:02:03+08:00", Some(true)),
            event("2026-09-11T17:09:59Z", Some(false)),
        ]);
        let bucket = result.values().next().unwrap();
        assert_eq!(bucket.success_count, 1);
        assert_eq!(bucket.failure_count, 1);
        assert_eq!(bucket.total_duration_ms, 20);
    }
    #[test]
    fn deduplicates_event_ids_and_sets_bucket_end() {
        let value = event("2026-09-12T00:01:00Z", Some(true));
        let result = aggregate([value.clone(), value]);
        let bucket = result.values().next().unwrap();
        assert_eq!(bucket.success_count, 1);
        assert_eq!(bucket.bucket_end, "2026-09-12T00:10:00+00:00");
    }
    #[test]
    fn rejects_unknown_module_and_free_form_error() {
        let mut value = event("2026-09-12T00:00:00Z", Some(true));
        value.module = "secret".into();
        assert!(!validate_event(&value));
        value.module = "meeting".into();
        value.error_code = Some("自由文本".into());
        assert!(!validate_event(&value));
    }

    #[test]
    fn accepts_browser_preview_editor_and_workspace_catalog_actions() {
        let cases = [
            ("conversation", "thread_created"),
            ("conversation", "thread_opened"),
            ("conversation", "thread_archived"),
            ("conversation", "thread_unarchived"),
            ("conversation", "turn_started"),
            ("conversation", "turn_completed"),
            ("conversation", "turn_failed"),
            ("browser", "navigated"),
            ("browser", "load_failed"),
            ("preview", "zoomed"),
            ("preview", "exported"),
            ("office_editor", "session_started"),
            ("office_editor", "saved"),
            ("office_editor", "closed"),
            ("workspace_files", "file_opened"),
            ("workspace_files", "file_created"),
            ("workspace_files", "file_deleted"),
            ("workspace_files", "workspace_opened"),
            ("home_feed", "opened"),
            ("home_feed", "refreshed"),
            ("home_feed", "searched"),
            ("home_feed", "favorited"),
            ("home_feed", "unfavorited"),
            ("market", "opened"),
            ("market", "searched"),
            ("market", "chart_loaded"),
            ("market", "related_report_opened"),
        ];
        for (module, action) in cases {
            let value = ProductTelemetryEvent {
                event_id: format!("{module}-{action}-opaque-id"),
                module: module.into(),
                action: action.into(),
                occurred_at: "2026-09-12T00:00:00Z".into(),
                success: Some(action != "load_failed"),
                duration_ms: Some(12),
                error_code: None,
            };
            assert!(validate_event(&value), "{module}/{action}");
        }
    }
}

use std::future::Future;
use std::pin::Pin;

pub type TelemetryRecordFuture = Pin<Box<dyn Future<Output = ()> + Send>>;

/// Business owners use this best-effort port; implementations must never change the caller's result.
pub trait TelemetryPort: Send + Sync {
    fn record(&self, event: ProductTelemetryEvent) -> TelemetryRecordFuture;
}

#[derive(Clone, Copy, Debug, Default)]
pub struct NoopTelemetry;
impl TelemetryPort for NoopTelemetry {
    fn record(&self, _event: ProductTelemetryEvent) -> TelemetryRecordFuture {
        Box::pin(async {})
    }
}

/// Test-only telemetry port that captures events in memory so multi-module
/// crate's unit tests can reuse it.
#[derive(Default)]
pub struct RecordingTelemetry {
    events: std::sync::Mutex<Vec<ProductTelemetryEvent>>,
}
impl RecordingTelemetry {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn captured(&self) -> Vec<ProductTelemetryEvent> {
        self.events
            .lock()
            .expect("recording telemetry lock poisoned")
            .clone()
    }
}
impl TelemetryPort for RecordingTelemetry {
    fn record(&self, event: ProductTelemetryEvent) -> TelemetryRecordFuture {
        let mut events = self.events.lock().expect("recording telemetry lock poisoned");
        events.push(event);
        Box::pin(async {})
    }
}

#[cfg(test)]
mod port_tests {
    use super::*;
    #[tokio::test]
    async fn noop_port_is_best_effort() {
        let event = ProductTelemetryEvent {
            event_id: "id".into(),
            module: "meeting".into(),
            action: "record_started".into(),
            occurred_at: "2026-09-12T00:00:00Z".into(),
            success: Some(true),
            duration_ms: None,
            error_code: None,
        };
        NoopTelemetry.record(event).await;
    }
}

use crate::telemetry_store::TelemetryStore;
use std::sync::Arc;

pub struct SqliteTelemetry {
    pub(crate) store: Arc<TelemetryStore>,
    pub(crate) context: std::sync::RwLock<Option<(String, u64, i64, i64)>>,
    pub(crate) authority:
        std::sync::RwLock<Option<std::sync::Weak<crate::LocalBackendCommandPort>>>,
    pub(crate) generation: std::sync::atomic::AtomicU64,
    pub(crate) changed: tokio::sync::Notify,
}
impl SqliteTelemetry {
    pub fn new(store: Arc<TelemetryStore>, _session_binding: impl Into<String>) -> Self {
        Self {
            store,
            context: std::sync::RwLock::new(None),
            authority: std::sync::RwLock::new(None),
            generation: std::sync::atomic::AtomicU64::new(0),
            changed: tokio::sync::Notify::new(),
        }
    }
    pub(crate) fn identity(&self) -> Option<(String, String, u64)> {
        self.authority
            .read()
            .ok()?
            .as_ref()?
            .upgrade()?
            .telemetry_identity()
    }
}
impl crate::account_session_lifecycle::AccountSessionInvalidator for SqliteTelemetry {
    fn invalidate_account_session(&self) {
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if let Ok(mut context) = self.context.write() {
            *context = None;
        }
        self.changed.notify_one();
    }
}
impl TelemetryPort for SqliteTelemetry {
    fn record(&self, event: ProductTelemetryEvent) -> TelemetryRecordFuture {
        if !validate_event(&event) {
            return Box::pin(async {});
        }
        let Some((_, binding, epoch)) = self.identity() else {
            return Box::pin(async {});
        };
        let allowed = self.context.read().ok().is_some_and(|c| {
            c.as_ref().is_some_and(|(b, e, since, expires)| {
                b == &binding
                    && *e == epoch
                    && chrono::Utc::now().timestamp_millis() < *expires
                    && chrono::DateTime::parse_from_rfc3339(&event.occurred_at)
                        .is_ok_and(|at| at.timestamp_millis() >= *since)
            })
        });
        if !allowed {
            return Box::pin(async {});
        }
        let store = Arc::clone(&self.store);
        Box::pin(async move {
            let _ = tokio::task::spawn_blocking(move || store.record(&binding, &event)).await;
        })
    }
}

#[cfg(test)]
mod sqlite_tests {
    use super::*;
    use tempfile::tempdir;
    #[tokio::test]
    async fn sqlite_port_drops_events_without_live_account_and_policy() {
        let dir = tempdir().unwrap();
        let store = Arc::new(TelemetryStore::open(dir.path().join("telemetry.sqlite3")).unwrap());
        let port = SqliteTelemetry::new(Arc::clone(&store), "session");
        port.record(ProductTelemetryEvent {
            event_id: "event-1".into(),
            module: "meeting".into(),
            action: "record_started".into(),
            occurred_at: "2026-09-12T00:00:00Z".into(),
            success: Some(true),
            duration_ms: Some(2),
            error_code: None,
        })
        .await;
        assert_eq!(store.pending_count().unwrap(), 0);
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TelemetryModule {
    Conversation,
    Meeting,
    PptPro,
    SelectedChannel,
    ResearchRepository,
    Quickstart,
    Browser,
    Preview,
    OfficeEditor,
    WorkspaceFiles,
    HomeFeed,
    Market,
    Automation,
    PrivateMarkets,
    CardConversation,
}
impl TelemetryModule {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Conversation => "conversation",
            Self::Meeting => "meeting",
            Self::PptPro => "ppt_pro",
            Self::SelectedChannel => "selected_channel",
            Self::ResearchRepository => "research_repository",
            Self::Quickstart => "quickstart",
            Self::Browser => "browser",
            Self::Preview => "preview",
            Self::OfficeEditor => "office_editor",
            Self::WorkspaceFiles => "workspace_files",
            Self::HomeFeed => "home_feed",
            Self::Market => "market",
            Self::Automation => "automation",
            Self::PrivateMarkets => "private_markets",
            Self::CardConversation => "card_conversation",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TelemetryAction {
    ThreadCreated,
    ThreadOpened,
    ThreadArchived,
    ThreadUnarchived,
    TurnStarted,
    TurnCompleted,
    TurnFailed,
    TaskStarted,
    TaskCompleted,
    TaskFailed,
    RecordStarted,
    RecordStopped,
    TranscriptCompleted,
    GenerationCompleted,
    ArticleOpened,
    ReportOpened,
    ItemStarted,
    CatalogOpened,
    NotificationSeen,
    NotificationDismissed,
    Created,
    Opened,
    Navigated,
    LoadCompleted,
    LoadFailed,
    Zoomed,
    Exported,
    SessionStarted,
    Saved,
    Closed,
    FileCreated,
    FileOpened,
    FileDeleted,
    WorkspaceOpened,
    ContextSubmitted,
    ContextSubmissionFailed,
    ContextCancelled,
    Refreshed,
    Searched,
    Favorited,
    Unfavorited,
    ChartLoaded,
    RelatedReportOpened,
}
impl TelemetryAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ThreadCreated => "thread_created",
            Self::ThreadOpened => "thread_opened",
            Self::ThreadArchived => "thread_archived",
            Self::ThreadUnarchived => "thread_unarchived",
            Self::TurnStarted => "turn_started",
            Self::TurnCompleted => "turn_completed",
            Self::TurnFailed => "turn_failed",
            Self::TaskStarted => "task_started",
            Self::TaskCompleted => "task_completed",
            Self::TaskFailed => "task_failed",
            Self::RecordStarted => "record_started",
            Self::RecordStopped => "record_stopped",
            Self::TranscriptCompleted => "transcript_completed",
            Self::GenerationCompleted => "generation_completed",
            Self::ArticleOpened => "article_opened",
            Self::ReportOpened => "report_opened",
            Self::ItemStarted => "item_started",
            Self::CatalogOpened => "catalog_opened",
            Self::NotificationSeen => "notification_seen",
            Self::NotificationDismissed => "notification_dismissed",
            Self::Created => "created",
            Self::Opened => "opened",
            Self::Navigated => "navigated",
            Self::LoadCompleted => "load_completed",
            Self::LoadFailed => "load_failed",
            Self::Zoomed => "zoomed",
            Self::Exported => "exported",
            Self::SessionStarted => "session_started",
            Self::Saved => "saved",
            Self::Closed => "closed",
            Self::FileCreated => "file_created",
            Self::FileOpened => "file_opened",
            Self::FileDeleted => "file_deleted",
            Self::WorkspaceOpened => "workspace_opened",
            Self::ContextSubmitted => "context_submitted",
            Self::ContextSubmissionFailed => "context_submission_failed",
            Self::ContextCancelled => "context_cancelled",
            Self::Refreshed => "refreshed",
            Self::Searched => "searched",
            Self::Favorited => "favorited",
            Self::Unfavorited => "unfavorited",
            Self::ChartLoaded => "chart_loaded",
            Self::RelatedReportOpened => "related_report_opened",
        }
    }
}

#[cfg(test)]
mod whitelist_tests {
    use super::*;

    // The MODULES/ACTIONS whitelists are derived from the enums via `as_str`, so a
    // string can never drift from a variant. These tests guard the other direction:
    // every variant must appear in the whitelist, catching a variant that was added
    // to the enum but forgotten in the derived array.
    #[test]
    fn every_module_variant_is_in_whitelist() {
        for module in [
            TelemetryModule::Conversation,
            TelemetryModule::Meeting,
            TelemetryModule::PptPro,
            TelemetryModule::SelectedChannel,
            TelemetryModule::ResearchRepository,
            TelemetryModule::Quickstart,
            TelemetryModule::Automation,
            TelemetryModule::Browser,
            TelemetryModule::Preview,
            TelemetryModule::OfficeEditor,
            TelemetryModule::WorkspaceFiles,
            TelemetryModule::CardConversation,
            TelemetryModule::HomeFeed,
            TelemetryModule::Market,
            TelemetryModule::PrivateMarkets,
        ] {
            assert!(
                MODULES.contains(&module.as_str()),
                "module {} missing from MODULES whitelist",
                module.as_str()
            );
        }
        assert_eq!(MODULES.len(), 15);
    }

    #[test]
    fn every_action_variant_is_in_whitelist() {
        for action in [
            TelemetryAction::ThreadCreated,
            TelemetryAction::ThreadOpened,
            TelemetryAction::ThreadArchived,
            TelemetryAction::ThreadUnarchived,
            TelemetryAction::TurnStarted,
            TelemetryAction::TurnCompleted,
            TelemetryAction::TurnFailed,
            TelemetryAction::TaskStarted,
            TelemetryAction::TaskCompleted,
            TelemetryAction::TaskFailed,
            TelemetryAction::RecordStarted,
            TelemetryAction::RecordStopped,
            TelemetryAction::TranscriptCompleted,
            TelemetryAction::GenerationCompleted,
            TelemetryAction::ArticleOpened,
            TelemetryAction::ReportOpened,
            TelemetryAction::ItemStarted,
            TelemetryAction::CatalogOpened,
            TelemetryAction::NotificationSeen,
            TelemetryAction::NotificationDismissed,
            TelemetryAction::Created,
            TelemetryAction::Opened,
            TelemetryAction::Navigated,
            TelemetryAction::LoadCompleted,
            TelemetryAction::LoadFailed,
            TelemetryAction::Zoomed,
            TelemetryAction::Exported,
            TelemetryAction::SessionStarted,
            TelemetryAction::Saved,
            TelemetryAction::Closed,
            TelemetryAction::FileCreated,
            TelemetryAction::FileOpened,
            TelemetryAction::FileDeleted,
            TelemetryAction::WorkspaceOpened,
            TelemetryAction::ContextSubmitted,
            TelemetryAction::ContextSubmissionFailed,
            TelemetryAction::ContextCancelled,
            TelemetryAction::Refreshed,
            TelemetryAction::Searched,
            TelemetryAction::Favorited,
            TelemetryAction::Unfavorited,
            TelemetryAction::ChartLoaded,
            TelemetryAction::RelatedReportOpened,
        ] {
            assert!(
                ACTIONS.contains(&action.as_str()),
                "action {} missing from ACTIONS whitelist",
                action.as_str()
            );
        }
        assert_eq!(ACTIONS.len(), 43);
    }
}

pub struct TelemetryFacade {
    port: Arc<dyn TelemetryPort>,
}
impl TelemetryFacade {
    pub fn new(port: Arc<dyn TelemetryPort>) -> Self {
        Self { port }
    }
    pub fn completed(&self, module: TelemetryModule, event_id: impl Into<String>) {
        self.emit(
            module,
            TelemetryAction::TaskCompleted,
            event_id,
            true,
            None,
            None,
        )
    }
    pub fn failed(
        &self,
        module: TelemetryModule,
        event_id: impl Into<String>,
        error_code: impl Into<String>,
    ) {
        self.emit(
            module,
            TelemetryAction::TaskFailed,
            event_id,
            false,
            None,
            Some(error_code.into()),
        )
    }

    /// Records a best-effort start marker for a long-running module operation.
    /// The caller remains responsible for emitting the matching completion/failure marker.
    pub fn started(&self, module: TelemetryModule, event_id: impl Into<String>) {
        self.emit(
            module,
            TelemetryAction::TaskStarted,
            event_id,
            true,
            None,
            None,
        )
    }

    /// Records an article open without exposing title, URL, or other user content.
    pub fn article_opened(&self, module: TelemetryModule, event_id: impl Into<String>) {
        self.emit(
            module,
            TelemetryAction::ArticleOpened,
            event_id,
            true,
            None,
            None,
        )
    }

    /// Records a report open without exposing report metadata or file paths.
    pub fn report_opened(&self, module: TelemetryModule, event_id: impl Into<String>) {
        self.emit(
            module,
            TelemetryAction::ReportOpened,
            event_id,
            true,
            None,
            None,
        )
    }

    /// Records an item start (for example, a QuickStart workflow item).
    pub fn item_started(&self, module: TelemetryModule, event_id: impl Into<String>) {
        self.emit(
            module,
            TelemetryAction::ItemStarted,
            event_id,
            true,
            None,
            None,
        )
    }

    pub fn catalog_opened(&self, module: TelemetryModule, event_id: impl Into<String>) {
        self.emit(
            module,
            TelemetryAction::CatalogOpened,
            event_id,
            true,
            None,
            None,
        )
    }

    pub fn completed_with_duration(
        &self,
        module: TelemetryModule,
        event_id: impl Into<String>,
        duration_ms: u64,
    ) {
        self.emit(
            module,
            TelemetryAction::TaskCompleted,
            event_id,
            true,
            Some(duration_ms),
            None,
        )
    }

    pub fn failed_with_duration(
        &self,
        module: TelemetryModule,
        event_id: impl Into<String>,
        duration_ms: u64,
        error_code: impl Into<String>,
    ) {
        self.emit(
            module,
            TelemetryAction::TaskFailed,
            event_id,
            false,
            Some(duration_ms),
            Some(error_code.into()),
        )
    }

    /// Records a browser action. Callers must pass an opaque tab/navigation id;
    /// URLs, query strings and page text are intentionally not accepted here.
    pub fn browser(&self, action: TelemetryAction, opaque_id: impl Into<String>, success: bool) {
        self.emit(
            TelemetryModule::Browser,
            action,
            opaque_id,
            success,
            None,
            None,
        );
    }

    pub fn preview(&self, action: TelemetryAction, opaque_id: impl Into<String>, success: bool) {
        self.emit(
            TelemetryModule::Preview,
            action,
            opaque_id,
            success,
            None,
            None,
        );
    }

    pub fn office_editor(
        &self,
        action: TelemetryAction,
        opaque_id: impl Into<String>,
        success: bool,
        duration_ms: Option<u64>,
    ) {
        self.emit(
            TelemetryModule::OfficeEditor,
            action,
            opaque_id,
            success,
            duration_ms,
            None,
        );
    }

    pub fn workspace_file(
        &self,
        action: TelemetryAction,
        opaque_id: impl Into<String>,
        success: bool,
    ) {
        self.emit(
            TelemetryModule::WorkspaceFiles,
            action,
            opaque_id,
            success,
            None,
            None,
        );
    }
    pub fn emit(
        &self,
        module: TelemetryModule,
        action: TelemetryAction,
        event_id: impl Into<String>,
        success: bool,
        duration_ms: Option<u64>,
        error_code: Option<String>,
    ) {
        let event = ProductTelemetryEvent {
            event_id: event_id.into(),
            module: module.as_str().into(),
            action: action.as_str().into(),
            occurred_at: chrono::Utc::now().to_rfc3339(),
            success: Some(success),
            duration_ms,
            error_code,
        };
        let port = Arc::clone(&self.port);
        tokio::spawn(async move {
            port.record(event).await;
        });
    }
}
