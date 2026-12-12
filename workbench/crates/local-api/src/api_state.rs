//! Shared Local API state, mutation authority, and account projection transitions.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};

use crate::conversation_routes::CachedCommandResponse;
use crate::desktop_browser::SharedDesktopBrowserAuthorityPort;
use crate::ppt_pro::CachedPptProResponse;
use crate::settings_routes::CachedSettingsMutation;
use crate::todo_routes::CachedTodoMutation;
use crate::{
    AccountMutationLeasePort, AccountSnapshot, ApiCommandPort, BootstrapSnapshot, EventEnvelope,
    EventJournal, ExpectedAccountAuthority, MutationLedger, ProductSnapshot, RequestAuthenticator,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct MutationAuthority {
    service_instance_id: String,
    account: AccountSnapshot,
}

impl MutationAuthority {
    fn new(service_instance_id: impl Into<String>, account: AccountSnapshot) -> Self {
        Self {
            service_instance_id: service_instance_id.into(),
            account,
        }
    }

    pub(crate) fn ledger_scope(&self, resource_scope: &str) -> String {
        let account_id = self.account.account_id().unwrap_or_default();
        format!(
            "{resource_scope}:serviceInstance:{}:{}:account:{}:{}:accountEpoch:{}:state:{:?}:authoritySource:{:?}",
            self.service_instance_id.len(),
            self.service_instance_id,
            account_id.len(),
            account_id,
            self.account.account_epoch(),
            self.account.product_state(),
            self.account.authority_source(),
        )
    }

    pub(crate) fn account_transition_scope(&self, resource_scope: &str) -> String {
        format!(
            "{resource_scope}:serviceInstance:{}:{}",
            self.service_instance_id.len(),
            self.service_instance_id,
        )
    }

    pub(crate) fn expected_account_authority(&self) -> Option<ExpectedAccountAuthority> {
        ExpectedAccountAuthority::new(
            self.account.active_account_id()?.to_owned(),
            self.account.account_epoch(),
            self.account.authority_source(),
        )
    }

    pub(crate) fn account(&self) -> &AccountSnapshot {
        &self.account
    }

    fn matches(&self, service_instance_id: &str, account: &AccountSnapshot) -> bool {
        self.service_instance_id == service_instance_id && self.account.has_same_authority(account)
    }
}

#[derive(Clone)]
pub struct ApiState {
    authenticator: RequestAuthenticator,
    desktop_host_authenticator: Option<RequestAuthenticator>,
    bootstrap: BootstrapSnapshot,
    snapshot: Arc<RwLock<ProductSnapshot>>,
    journal: EventJournal,
    commands: Option<Arc<dyn ApiCommandPort>>,
    account_mutation_leases: Option<Arc<dyn AccountMutationLeasePort>>,
    desktop_browser_authority: Option<SharedDesktopBrowserAuthorityPort>,
    meeting_transcription: Option<Arc<dyn crate::MeetingTranscriptionPort>>,
    meeting: crate::MeetingApi,
    mutations: Arc<MutationLedger<CachedCommandResponse>>,
    settings: Option<Arc<dyn crate::SettingsPort>>,
    settings_mutations: Arc<MutationLedger<CachedSettingsMutation>>,
    todos: Option<Arc<dyn crate::TodoPort>>,
    todo_mutations: Arc<MutationLedger<CachedTodoMutation>>,
    ppt_pro: Option<Arc<dyn crate::ppt_pro::PptProPort>>,
    ppt_pro_mutations: Arc<MutationLedger<CachedPptProResponse>>,
    local_profiles: Option<Arc<dyn crate::LocalProfilePort>>,
    data_root: Option<std::path::PathBuf>,
    product_authority_degraded: Option<Arc<AtomicBool>>,
    #[cfg(feature = "mock-product-account")]
    mock_product_account: Option<Arc<dyn crate::MockProductAccountControlPort>>,
    revision: Arc<AtomicU64>,
}

impl ApiState {
    pub(crate) fn authenticator(&self) -> &RequestAuthenticator {
        &self.authenticator
    }

    pub(crate) fn into_bootstrap(self) -> BootstrapSnapshot {
        self.bootstrap
    }

    pub(crate) fn into_event_journal(self) -> EventJournal {
        self.journal
    }

    pub fn new(
        authenticator: RequestAuthenticator,
        bootstrap: BootstrapSnapshot,
        snapshot: ProductSnapshot,
        journal: EventJournal,
    ) -> Self {
        let revision = snapshot.revision();
        Self {
            authenticator,
            desktop_host_authenticator: None,
            bootstrap,
            snapshot: Arc::new(RwLock::new(snapshot)),
            journal,
            commands: None,
            account_mutation_leases: None,
            desktop_browser_authority: None,
            meeting_transcription: None,
            meeting: crate::MeetingApi::default(),
            mutations: Arc::new(MutationLedger::default()),
            settings: None,
            settings_mutations: Arc::new(MutationLedger::default()),
            todos: None,
            todo_mutations: Arc::new(MutationLedger::default()),
            ppt_pro: None,
            ppt_pro_mutations: Arc::new(MutationLedger::default()),
            local_profiles: None,
            data_root: None,
            product_authority_degraded: None,
            #[cfg(feature = "mock-product-account")]
            mock_product_account: None,
            revision: Arc::new(AtomicU64::new(revision)),
        }
    }

    pub fn with_command_port(mut self, commands: Arc<dyn ApiCommandPort>) -> Self {
        self.commands = Some(commands);
        self
    }

    pub fn with_account_mutation_lease_port(
        mut self,
        port: Arc<dyn AccountMutationLeasePort>,
    ) -> Self {
        self.account_mutation_leases = Some(port);
        self
    }

    pub fn with_desktop_host_authenticator(mut self, authenticator: RequestAuthenticator) -> Self {
        self.desktop_host_authenticator = Some(authenticator);
        self
    }

    pub fn with_desktop_browser_authority_port(
        mut self,
        port: SharedDesktopBrowserAuthorityPort,
    ) -> Self {
        self.desktop_browser_authority = Some(port);
        self
    }

    pub fn with_product_authority_degraded(mut self, degraded: Arc<AtomicBool>) -> Self {
        self.product_authority_degraded = Some(degraded);
        self
    }

    #[cfg(feature = "mock-product-account")]
    pub fn with_mock_product_account_control(
        mut self,
        control: Arc<dyn crate::MockProductAccountControlPort>,
    ) -> Self {
        self.mock_product_account = Some(control);
        self
    }

    #[cfg(feature = "mock-product-account")]
    pub(crate) fn mock_product_account_control(
        &self,
    ) -> Option<Arc<dyn crate::MockProductAccountControlPort>> {
        self.mock_product_account.clone()
    }

    pub fn with_meeting_transcription_port(
        mut self,
        port: Arc<dyn crate::MeetingTranscriptionPort>,
    ) -> Self {
        self.meeting_transcription = Some(port);
        self
    }

    pub fn with_meeting(mut self, meeting: crate::MeetingApi) -> Self {
        self.meeting = meeting;
        self
    }

    pub fn with_settings_port(mut self, settings: Arc<dyn crate::SettingsPort>) -> Self {
        self.settings = Some(settings);
        self
    }

    pub fn with_todo_port(mut self, todos: Arc<dyn crate::TodoPort>) -> Self {
        self.todos = Some(todos);
        self
    }

    pub fn with_ppt_pro_port(mut self, ppt_pro: Arc<dyn crate::ppt_pro::PptProPort>) -> Self {
        self.ppt_pro = Some(ppt_pro);
        self
    }

    pub fn with_local_profile_port(mut self, port: Arc<dyn crate::LocalProfilePort>) -> Self {
        self.local_profiles = Some(port);
        self
    }

    pub fn with_data_root(mut self, data_root: std::path::PathBuf) -> Self {
        self.data_root = Some(data_root);
        self
    }

    pub fn data_root(&self) -> Option<&std::path::Path> {
        self.data_root.as_deref()
    }

    pub fn replace_snapshot(&self, snapshot: ProductSnapshot) {
        let mut current = write_lock(&self.snapshot);
        if snapshot.revision() > current.revision()
            && (snapshot.account_epoch() > current.account_epoch()
                || snapshot.has_same_account_authority(&current))
        {
            self.revision
                .fetch_max(snapshot.revision(), Ordering::AcqRel);
            *current = snapshot;
        }
    }

    pub fn snapshot(&self) -> ProductSnapshot {
        read_lock(&self.snapshot).clone()
    }

    pub(crate) fn command_port(&self) -> Option<Arc<dyn ApiCommandPort>> {
        self.commands.clone()
    }

    pub(crate) fn desktop_browser_authority_port(
        &self,
    ) -> Option<SharedDesktopBrowserAuthorityPort> {
        self.desktop_browser_authority.clone()
    }

    pub(crate) fn service_instance_id(&self) -> &str {
        self.bootstrap.service_instance_id()
    }

    pub(crate) fn capture_mutation_authority(&self) -> MutationAuthority {
        MutationAuthority::new(
            self.bootstrap.service_instance_id(),
            read_lock(&self.snapshot).account(),
        )
    }

    pub(crate) fn capture_active_mutation_authority(&self) -> Option<(MutationAuthority, String)> {
        if self.product_authority_is_degraded() {
            return None;
        }
        let snapshot = read_lock(&self.snapshot);
        if !snapshot.account_is_active() {
            return None;
        }
        let account_id = snapshot.active_account_id()?.to_owned();
        Some((
            MutationAuthority::new(self.bootstrap.service_instance_id(), snapshot.account()),
            account_id,
        ))
    }

    pub(crate) fn mutation_authority_is_current(&self, authority: &MutationAuthority) -> bool {
        authority.matches(
            self.bootstrap.service_instance_id(),
            &read_lock(&self.snapshot).account(),
        )
    }

    pub(crate) fn desktop_host_request_is_authorized(&self, headers: &http::HeaderMap) -> bool {
        self.desktop_host_authenticator
            .as_ref()
            .is_some_and(|authenticator| {
                authenticator
                    .authorize_desktop_host(
                        headers,
                        crate::desktop_browser::DESKTOP_HOST_REQUEST_HEADER,
                    )
                    .is_ok()
            })
    }

    pub(crate) fn meeting_transcription_port(
        &self,
    ) -> Option<Arc<dyn crate::MeetingTranscriptionPort>> {
        self.meeting_transcription.clone()
    }

    pub(crate) fn meeting(&self) -> &crate::MeetingApi {
        &self.meeting
    }

    pub(crate) fn account_is_active(&self) -> bool {
        !self
            .product_authority_degraded
            .as_ref()
            .is_some_and(|degraded| degraded.load(Ordering::Acquire))
            && read_lock(&self.snapshot).account_is_active()
    }

    pub fn product_authority_is_degraded(&self) -> bool {
        self.product_authority_degraded
            .as_ref()
            .is_some_and(|degraded| degraded.load(Ordering::Acquire))
    }

    pub(crate) fn active_account_id(&self) -> Option<String> {
        self.account_is_active()
            .then(|| {
                read_lock(&self.snapshot)
                    .active_account_id()
                    .map(str::to_owned)
            })
            .flatten()
    }

    pub(crate) fn mutation_ledger(&self) -> Arc<MutationLedger<CachedCommandResponse>> {
        Arc::clone(&self.mutations)
    }

    pub(crate) fn settings_port(&self) -> Option<Arc<dyn crate::SettingsPort>> {
        self.settings.clone()
    }

    pub(crate) fn settings_mutation_ledger(&self) -> Arc<MutationLedger<CachedSettingsMutation>> {
        Arc::clone(&self.settings_mutations)
    }

    pub(crate) fn todo_port(&self) -> Option<Arc<dyn crate::TodoPort>> {
        self.todos.clone()
    }

    pub(crate) fn todo_mutation_ledger(&self) -> Arc<MutationLedger<CachedTodoMutation>> {
        Arc::clone(&self.todo_mutations)
    }

    pub(crate) fn ppt_pro_port(&self) -> Option<Arc<dyn crate::ppt_pro::PptProPort>> {
        self.ppt_pro.clone()
    }

    pub(crate) fn ppt_pro_mutation_ledger(&self) -> Arc<MutationLedger<CachedPptProResponse>> {
        Arc::clone(&self.ppt_pro_mutations)
    }

    pub(crate) fn local_profile_port(&self) -> Option<Arc<dyn crate::LocalProfilePort>> {
        self.local_profiles.clone()
    }

    pub(crate) fn private_protocol_version(&self) -> u32 {
        self.bootstrap.private_protocol_version()
    }

    pub(crate) fn product_state_label(&self) -> &'static str {
        let state = read_lock(&self.snapshot).state();
        if state == crate::ProductState::Ready
            && self
                .product_authority_degraded
                .as_ref()
                .is_some_and(|degraded| degraded.load(Ordering::Acquire))
        {
            return "degraded";
        }
        match state {
            crate::ProductState::Starting => "starting",
            crate::ProductState::SignedOut => "signedOut",
            crate::ProductState::InviteRequired => "inviteRequired",
            crate::ProductState::Expired => "expired",
            crate::ProductState::Revoked => "revoked",
            crate::ProductState::Switching => "switching",
            crate::ProductState::Ready => "ready",
            crate::ProductState::Degraded => "degraded",
            crate::ProductState::Fatal => "fatal",
        }
    }

    pub(crate) fn apply_account(&self, account: crate::AccountSnapshot) -> bool {
        let mut current = write_lock(&self.snapshot);
        if account.account_epoch() < current.account_epoch()
            || (account.account_epoch() == current.account_epoch()
                && !account.has_same_authority(&current.account()))
        {
            return false;
        }
        let revision = self.next_revision();
        let next = current.with_account(revision, account.product_state(), account.clone());
        *current = next;
        self.journal.publish(
            revision,
            "account.updated",
            serde_json::to_value(&account).unwrap_or_else(|_| serde_json::json!({})),
        );
        true
    }

    pub fn publish_event(
        &self,
        kind: impl Into<String>,
        payload: serde_json::Value,
    ) -> EventEnvelope {
        self.journal.publish(self.next_revision(), kind, payload)
    }

    pub(crate) fn publish_event_for_authority(
        &self,
        authority: &MutationAuthority,
        kind: impl Into<String>,
        payload: serde_json::Value,
    ) -> Option<EventEnvelope> {
        let current = read_lock(&self.snapshot);
        authority
            .matches(self.bootstrap.service_instance_id(), &current.account())
            .then(|| self.journal.publish(self.next_revision(), kind, payload))
    }

    /// Clone of the event journal, for the stdio transport's event stream.
    pub fn event_journal(&self) -> EventJournal {
        self.journal.clone()
    }

    pub fn apply_product_state(&self, state: crate::ProductState) -> EventEnvelope {
        let revision = self.next_revision();
        let current = read_lock(&self.snapshot).clone();
        self.replace_snapshot(current.with_state(revision, state));
        self.journal.publish(
            revision,
            "runtime.stateChanged",
            serde_json::json!({"state": state}),
        )
    }

    fn next_revision(&self) -> u64 {
        self.revision
            .fetch_add(1, Ordering::AcqRel)
            .saturating_add(1)
    }
}

fn read_lock<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|error| error.into_inner())
}

fn write_lock<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(|error| error.into_inner())
}

#[cfg(test)]
mod tests {
    use crate::{
        AccountAuthoritySource, AccountSnapshot, AccountUserResource, BootstrapSnapshot,
        CapabilityToken, ProductState, Replay, RuntimeSnapshot,
    };

    use super::*;

    fn account(id: &str) -> AccountSnapshot {
        AccountSnapshot::active_user(
            AccountUserResource {
                id: id.to_owned(),
                email: format!("{id}@example.com"),
                name: id.to_owned(),
                role: "member".to_owned(),
            },
            Vec::new(),
        )
    }

    fn account_at(id: &str, epoch: u64) -> AccountSnapshot {
        account(id).with_authority(epoch, AccountAuthoritySource::Live)
    }

    fn state(account: AccountSnapshot) -> ApiState {
        let product_state = account.product_state();
        ApiState::new(
            RequestAuthenticator::new(
                CapabilityToken::generate().expect("generate capability"),
                ["http://tauri.localhost"],
            ),
            BootstrapSnapshot::new("service-1", product_state, 36),
            ProductSnapshot::new(1, product_state, account, RuntimeSnapshot::ready(36)),
            EventJournal::new("service-1", 32),
        )
    }

    #[test]
    fn mutation_authority_scope_distinguishes_accounts_at_the_same_epoch() {
        let authority_a = MutationAuthority::new("service-1", account_at("account-a", 7));
        let authority_b = MutationAuthority::new("service-1", account_at("account-b", 7));
        let restarted_a = MutationAuthority::new("service-2", account_at("account-a", 7));

        assert_ne!(
            authority_a.ledger_scope("thread.delete:thread-1"),
            authority_b.ledger_scope("thread.delete:thread-1")
        );
        assert_ne!(
            authority_a.ledger_scope("thread.delete:thread-1"),
            restarted_a.ledger_scope("thread.delete:thread-1")
        );
    }

    #[test]
    fn stale_mutation_authority_cannot_publish_a_business_event() {
        let state = state(account_at("account-a", 1));
        let authority_a = state.capture_mutation_authority();

        assert!(state.apply_account(account_at("account-b", 2)));
        assert!(
            state
                .publish_event_for_authority(
                    &authority_a,
                    "workspace.updated",
                    serde_json::json!({"scope": "project"}),
                )
                .is_none()
        );
        let Replay::Events(events) = state.event_journal().replay_after(0) else {
            panic!("expected the account transition event")
        };
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind(), "account.updated");
    }

    #[test]
    fn stale_account_epoch_cannot_replace_or_publish_over_newer_authority() {
        let state = state(account_at("account-a", 1));
        let journal = state.event_journal();

        assert!(state.apply_account(account_at("account-b", 2)));
        assert!(!state.apply_account(account_at("account-a", 1)));

        let snapshot = state.snapshot();
        assert_eq!(snapshot.revision(), 2);
        assert_eq!(snapshot.account_epoch(), 2);
        assert_eq!(
            serde_json::to_value(snapshot.account()).unwrap()["accountId"],
            "account-b"
        );
        let Replay::Events(events) = journal.replay_after(0) else {
            panic!("expected one account event")
        };
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind(), "account.updated");
        assert_eq!(events[0].payload()["accountEpoch"], 2);
    }

    #[test]
    fn equal_epoch_accepts_only_the_same_account_authority() {
        let state = state(account_at("account-a", 2));
        let journal = state.event_journal();

        assert!(!state.apply_account(account_at("account-b", 2)));
        assert_eq!(state.snapshot().revision(), 1);
        assert_eq!(journal.replay_after(0), Replay::Events(Vec::new()));

        state.replace_snapshot(ProductSnapshot::new(
            3,
            ProductState::Ready,
            account_at("account-b", 2),
            RuntimeSnapshot::ready(36),
        ));
        assert_eq!(state.snapshot().revision(), 1);

        assert!(state.apply_account(account_at("account-a", 2)));
        assert_eq!(state.snapshot().revision(), 2);
        let Replay::Events(events) = journal.replay_after(0) else {
            panic!("expected same-authority refresh event")
        };
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn degraded_authority_latch_closes_direct_business_route_gate() {
        let degraded = Arc::new(AtomicBool::new(true));
        let state = state(account("account-a")).with_product_authority_degraded(degraded.clone());

        assert!(!state.account_is_active());
        assert_eq!(state.product_state_label(), "degraded");
        assert_eq!(state.active_account_id(), None);

        degraded.store(false, Ordering::Release);
        assert!(state.account_is_active());
        assert_eq!(state.product_state_label(), "ready");
    }
}
