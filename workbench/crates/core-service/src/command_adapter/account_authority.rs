// Boundary: Product Account authority epochs, degraded-mode transitions, and publication barriers.

use super::*;

impl LocalBackendCommandPort {
    pub(super) fn business_authority_is_blocked(&self) -> bool {
        self.account_transition_in_progress.load(Ordering::Acquire)
            || self
                .account_authority_failure_latched
                .load(Ordering::Acquire)
    }

    pub(super) async fn complete_account_transition_under_usage_barrier(
        &self,
        status: AccountStatusResponse,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        self.reject_account_outage(&status)?;
        let next_epoch = fail_closed_after_authority_publish(
            &self.authority_degraded,
            &self.account_authority_failure_latched,
            self.publish_account_authority(&status),
        )?;
        if let Err(error) = self.replace_active_owner(&status) {
            self.authority_degraded.store(true, Ordering::Release);
            self.account_authority_failure_latched
                .store(true, Ordering::Release);
            return Err(error);
        }
        let identity_changed = self.replace_account_state(status.clone(), next_epoch);
        let claim = if read_lock(&self.owner_registry).is_some()
            && self.legacy_claim_enabled.load(Ordering::Acquire)
        {
            match self.claim_legacy_threads_for_status(&status, &[]).await {
                Ok(claim) => claim,
                Err(error) => {
                    log_hidden_legacy_claim(&error);
                    None
                }
            }
        } else {
            None
        };
        self.reject_ready_without_product_modules(&status)?;
        self.runtime
            .synchronize_account_under_usage_barrier(&status, identity_changed)
            .await;
        self.clear_account_authority_failure_after_transition();
        let claimed_thread_count = claim.map_or(0, |claim| match claim {
            LegacyClaimOutcome::Claimed {
                added_resource_count,
                ..
            }
            | LegacyClaimOutcome::AlreadyClaimed {
                added_resource_count,
                ..
            } => added_resource_count,
        });
        Ok(ApiCommandResult::AccountCommand(
            AccountCommandOutcome::new(
                self.map_live_account_resource(&status),
                claimed_thread_count,
            ),
        ))
    }

    #[doc(hidden)]
    pub fn with_account_authority(
        mut self,
        store: Option<AccountAuthorityStore>,
        epoch: u64,
        degraded: bool,
    ) -> Self {
        self.authority_store = store;
        self.authority_epoch.store(epoch, Ordering::Release);
        self.authority_degraded.store(degraded, Ordering::Release);
        self.account_authority_failure_latched
            .store(degraded, Ordering::Release);
        self.startup_degraded = degraded;
        self
    }

    #[cfg(feature = "mock-product-account")]
    #[doc(hidden)]
    pub fn with_mock_product_account(mut self) -> Self {
        self.mock_product_account = true;
        let snapshot = self.map_live_account_resource(&read_lock(&self.account));
        *write_lock(&self.mock_account_snapshot) = Some(snapshot);
        self
    }

    pub(crate) fn account_authority_degraded(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.account_authority_failure_latched)
    }

    pub(crate) async fn account_event_publication_lease(
        &self,
        state: &catalyst_local_api::ApiState,
    ) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        // A same-account transition can leave both snapshots unchanged after this wait.
        let transition_was_in_progress =
            self.account_transition_in_progress.load(Ordering::Acquire);
        let guard = Arc::clone(&self.authority_transition_gate)
            .lock_owned()
            .await;
        if transition_was_in_progress
            || self
                .account_authority_failure_latched
                .load(Ordering::Acquire)
        {
            return None;
        }
        let live_account = self.map_live_account_resource(&read_lock(&self.account));
        (live_account == state.snapshot().account()).then_some(guard)
    }

    pub(crate) fn started_with_degraded_authority(&self) -> bool {
        self.startup_degraded
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn replace_active_owner(
        &self,
        status: &AccountStatusResponse,
    ) -> Result<(), ApiCommandError> {
        let Some(registry) = read_lock(&self.owner_registry).clone() else {
            return Ok(());
        };
        let owner = if self.startup_degraded {
            live_active_account_id(status)
                .map(|account_id| registry.resolve_existing_owner_for_degraded(account_id))
                .transpose()
                .map_err(map_owner_registry_error)?
                .flatten()
        } else {
            live_active_account_id(status)
                .map(|account_id| {
                    registry.resolve_or_create_owner(account_id, owner_registry_time_ms()?)
                })
                .transpose()
                .map_err(map_owner_registry_error)?
        };
        let ppt_pro_root = read_lock(&self.ppt_pro_root).clone();
        let store = match (&owner, ppt_pro_root) {
            (Some(owner), Some(root)) => {
                let context = catalyst_ppt_pro::PptOwnerContext::new(
                    owner.account_id(),
                    owner.owner_namespace_id(),
                )
                .map_err(|_| product_account_authority_storage_failed())?;
                match PptProStore::open_for_owner(root, context) {
                    Ok(store) => Some(Arc::new(store)),
                    Err(error) => {
                        tracing::warn!(
                            code = "ppt_pro_owner_store_unavailable",
                            ?error,
                            "PPT Pro owner storage is unavailable"
                        );
                        None
                    }
                }
            }
            _ => None,
        };
        // Publish the target store before the owner. Readers validate that both owner identities
        // match, so the transition can only be temporarily unavailable, never cross-account.
        self.replace_ppt_pro_store(store);
        *write_lock(&self.active_owner) = owner;
        Ok(())
    }

    pub(super) fn map_live_account_resource(
        &self,
        status: &AccountStatusResponse,
    ) -> AccountSnapshot {
        map_account_resource(
            status,
            self.authority_epoch.load(Ordering::Acquire),
            AccountAuthoritySource::Live,
        )
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(crate) fn require_active(&self) -> Result<(), ApiCommandError> {
        if self.business_authority_is_blocked() {
            return Err(product_account_authority_unavailable());
        }
        let account = read_lock(&self.account);
        match (account.authenticated, account.access) {
            (true, Some(AccountAccessState::Active)) => Ok(()),
            (true, Some(AccountAccessState::InviteRequired)) => Err(invite_required()),
            _ => Err(account_required()),
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn require_active_epoch(&self) -> Result<u64, ApiCommandError> {
        if self.business_authority_is_blocked() {
            return Err(product_account_authority_unavailable());
        }
        let account = read_lock(&self.account);
        match (account.authenticated, account.access) {
            (true, Some(AccountAccessState::Active)) => {
                Ok(self.authority_epoch.load(Ordering::Acquire))
            }
            (true, Some(AccountAccessState::InviteRequired)) => Err(invite_required()),
            _ => Err(account_required()),
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn ensure_active_epoch(&self, expected: u64) -> Result<(), ApiCommandError> {
        if self.runtime.state() != RuntimeState::Ready {
            return Err(map_runtime_error(RuntimeError::Degraded));
        }
        if self.business_authority_is_blocked() {
            return Err(product_account_authority_unavailable());
        }
        let account = read_lock(&self.account);
        if account.authenticated
            && account.access == Some(AccountAccessState::Active)
            && self.authority_epoch.load(Ordering::Acquire) == expected
        {
            Ok(())
        } else {
            Err(account_changed())
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn ensure_expected_account_authority(
        &self,
        expected: &ExpectedAccountAuthority,
    ) -> Result<(), ApiCommandError> {
        if expected.authority_source() != AccountAuthoritySource::Live
            || self.runtime.state() != RuntimeState::Ready
            || self.business_authority_is_blocked()
        {
            return Err(account_changed());
        }
        let account = read_lock(&self.account);
        if live_active_account_id(&account) == Some(expected.account_id())
            && self.authority_epoch.load(Ordering::Acquire) == expected.account_epoch()
        {
            Ok(())
        } else {
            Err(account_changed())
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn ensure_read_epoch(&self, expected: u64) -> Result<(), ApiCommandError> {
        if !self.authority_degraded.load(Ordering::Acquire) {
            return self.ensure_active_epoch(expected);
        }
        if !self.read_only_degraded_authority() {
            return Err(product_account_authority_unavailable());
        }
        if self.runtime.state() != RuntimeState::Ready {
            return Err(map_runtime_error(RuntimeError::Degraded));
        }
        let account = read_lock(&self.account);
        if account.authenticated
            && account.access == Some(AccountAccessState::Active)
            && self.authority_epoch.load(Ordering::Acquire) == expected
            && read_lock(&self.owner_registry).is_some()
            && read_lock(&self.active_owner).is_some()
        {
            Ok(())
        } else {
            Err(account_changed())
        }
    }

    pub(super) fn read_only_degraded_authority(&self) -> bool {
        #[cfg(feature = "mock-product-account")]
        if self.mock_product_account {
            return read_lock(&self.mock_account_snapshot)
                .as_ref()
                .is_some_and(|account| {
                    account.authority_source() == AccountAuthoritySource::LastKnownGood
                        && account.product_state() == catalyst_local_api::ProductState::Ready
                });
        }
        self.startup_degraded
    }

    fn clear_account_authority_failure_after_transition(&self) {
        let owner_failure_latched = self
            .provider_credential_owner_blocked
            .load(Ordering::Acquire)
            || self.workspace_owner_blocked.load(Ordering::Acquire);
        self.authority_degraded
            .store(owner_failure_latched, Ordering::Release);
        self.account_authority_failure_latched
            .store(owner_failure_latched, Ordering::Release);
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn replace_account_state(
        &self,
        status: AccountStatusResponse,
        persisted_epoch: Option<u64>,
    ) -> bool {
        let mut current = write_lock(&self.account);
        let identity_changed = current.authenticated != status.authenticated
            || current.access != status.access
            || current.user.as_ref().map(|user| &user.id)
                != status.user.as_ref().map(|user| &user.id)
            || current.device_id != status.device_id;
        *current = status;
        if let Some(epoch) = persisted_epoch {
            self.authority_epoch.store(epoch, Ordering::Release);
        } else if identity_changed {
            self.authority_epoch.fetch_add(1, Ordering::AcqRel);
        }
        identity_changed
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn publish_account_authority(
        &self,
        status: &AccountStatusResponse,
    ) -> Result<Option<u64>, ApiCommandError> {
        let Some(store) = self.authority_store.as_ref() else {
            return Ok(None);
        };
        let current = read_lock(&self.account);
        let identity_changed = account_identity_changed(&current, status)
            || self.authority_degraded.load(Ordering::Acquire);
        drop(current);
        let current_epoch = self.authority_epoch.load(Ordering::Acquire);
        let next_epoch = if identity_changed {
            current_epoch
                .checked_add(1)
                .ok_or_else(product_account_authority_storage_failed)?
        } else {
            current_epoch
        };
        let authority = StoredAccountAuthority::from_live_status(
            next_epoch,
            status,
            current_time_ms().map_err(|_| product_account_authority_storage_failed())?,
        )
        .map_err(|_| product_account_authority_storage_failed())?;
        store
            .publish(&authority)
            .map_err(|_| product_account_authority_storage_failed())?;
        Ok(Some(next_epoch))
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn reject_account_outage(
        &self,
        status: &AccountStatusResponse,
    ) -> Result<(), ApiCommandError> {
        if status
            .code
            .as_deref()
            .is_some_and(|code| code.eq_ignore_ascii_case("auth_server_unavailable"))
        {
            Err(auth_server_unavailable())
        } else {
            Ok(())
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn reject_ready_without_product_modules(
        &self,
        status: &AccountStatusResponse,
    ) -> Result<(), ApiCommandError> {
        if degraded_boot_restart_required(self.startup_degraded, status) {
            Err(product_account_restart_required())
        } else {
            Ok(())
        }
    }

    #[cfg(feature = "mock-product-account")]
    pub(super) async fn transition_mock_product_account(
        &self,
        next: catalyst_local_api::MockProductAccountState,
    ) -> Result<catalyst_local_api::MockProductAccountTransition, ApiCommandError> {
        if !self.mock_product_account {
            return Err(mock_product_account_control_failed());
        }
        let _transition = self.authority_transition_gate.lock().await;
        self.account_session_lifecycle.invalidate_all();
        self.authority_degraded.store(true, Ordering::Release);
        self.account_authority_failure_latched
            .store(true, Ordering::Release);
        let next_epoch = self
            .authority_epoch
            .load(Ordering::Acquire)
            .checked_add(1)
            .ok_or_else(product_account_authority_storage_failed)?;
        let current_active = read_lock(&self.mock_last_active_status).clone();
        let (status, snapshot, product_state, persist, active_owner, blocked) = match next {
            catalyst_local_api::MockProductAccountState::SignedOut => {
                let status = mock_signed_out_status();
                (
                    status,
                    AccountSnapshot::signed_out()
                        .with_authority(next_epoch, AccountAuthoritySource::Live),
                    catalyst_local_api::ProductState::SignedOut,
                    Some((StoredProductAccountState::SignedOut, None)),
                    false,
                    false,
                )
            }
            catalyst_local_api::MockProductAccountState::ActiveA
            | catalyst_local_api::MockProductAccountState::ActiveB => {
                let status = mock_active_status(matches!(
                    next,
                    catalyst_local_api::MockProductAccountState::ActiveB
                ));
                let account_id = status.user.as_ref().map(|user| user.id.clone());
                (
                    status.clone(),
                    map_account_resource(&status, next_epoch, AccountAuthoritySource::Live),
                    catalyst_local_api::ProductState::Ready,
                    Some((StoredProductAccountState::Active, account_id)),
                    true,
                    false,
                )
            }
            catalyst_local_api::MockProductAccountState::Switching => {
                let status = current_active.ok_or_else(mock_product_account_control_failed)?;
                (
                    status,
                    AccountSnapshot::switching(None)
                        .with_authority(next_epoch, AccountAuthoritySource::Live),
                    catalyst_local_api::ProductState::Switching,
                    None,
                    false,
                    true,
                )
            }
            catalyst_local_api::MockProductAccountState::Expired
            | catalyst_local_api::MockProductAccountState::Revoked => {
                let status = current_active.ok_or_else(mock_product_account_control_failed)?;
                let account_id = status
                    .user
                    .as_ref()
                    .map(|user| user.id.clone())
                    .ok_or_else(mock_product_account_control_failed)?;
                let revoked = matches!(next, catalyst_local_api::MockProductAccountState::Revoked);
                let snapshot = if revoked {
                    AccountSnapshot::revoked(&account_id)
                } else {
                    AccountSnapshot::expired(&account_id)
                }
                .with_authority(next_epoch, AccountAuthoritySource::Live);
                (
                    status,
                    snapshot,
                    if revoked {
                        catalyst_local_api::ProductState::Revoked
                    } else {
                        catalyst_local_api::ProductState::Expired
                    },
                    Some((
                        if revoked {
                            StoredProductAccountState::Revoked
                        } else {
                            StoredProductAccountState::Expired
                        },
                        Some(account_id),
                    )),
                    false,
                    true,
                )
            }
            catalyst_local_api::MockProductAccountState::Degraded => {
                let status = current_active.ok_or_else(mock_product_account_control_failed)?;
                let account_id = status
                    .user
                    .as_ref()
                    .map(|user| user.id.clone())
                    .ok_or_else(mock_product_account_control_failed)?;
                (
                    status,
                    AccountSnapshot::active_account(&account_id)
                        .with_authority(next_epoch, AccountAuthoritySource::LastKnownGood),
                    catalyst_local_api::ProductState::Degraded,
                    Some((StoredProductAccountState::Active, Some(account_id))),
                    false,
                    true,
                )
            }
            catalyst_local_api::MockProductAccountState::ServiceRecovery => {
                let status = current_active.ok_or_else(mock_product_account_control_failed)?;
                let current = read_lock(&self.mock_account_snapshot)
                    .clone()
                    .ok_or_else(mock_product_account_control_failed)?;
                if current.authority_source() != AccountAuthoritySource::LastKnownGood {
                    return Err(mock_product_account_control_failed());
                }
                let account_id = status.user.as_ref().map(|user| user.id.clone());
                (
                    status.clone(),
                    map_account_resource(&status, next_epoch, AccountAuthoritySource::Live),
                    catalyst_local_api::ProductState::Ready,
                    Some((StoredProductAccountState::Active, account_id)),
                    true,
                    false,
                )
            }
        };
        if let Some((stored_state, account_id)) = persist {
            let store = self
                .authority_store
                .as_ref()
                .ok_or_else(product_account_authority_storage_failed)?;
            let authority = StoredAccountAuthority::verified(
                next_epoch,
                stored_state,
                account_id,
                current_time_ms().map_err(|_| product_account_authority_storage_failed())?,
            )
            .map_err(|_| product_account_authority_storage_failed())?;
            store
                .publish(&authority)
                .map_err(|_| product_account_authority_storage_failed())?;
        }
        if active_owner {
            self.replace_active_owner(&status)?;
        } else if matches!(next, catalyst_local_api::MockProductAccountState::SignedOut) {
            self.replace_ppt_pro_store(None);
            *write_lock(&self.active_owner) = None;
        }
        if matches!(
            next,
            catalyst_local_api::MockProductAccountState::ActiveA
                | catalyst_local_api::MockProductAccountState::ActiveB
                | catalyst_local_api::MockProductAccountState::ServiceRecovery
        ) {
            *write_lock(&self.mock_last_active_status) = Some(status.clone());
        } else if matches!(next, catalyst_local_api::MockProductAccountState::SignedOut) {
            *write_lock(&self.mock_last_active_status) = None;
        }
        *write_lock(&self.account) = status;
        self.authority_epoch.store(next_epoch, Ordering::Release);
        *write_lock(&self.mock_account_snapshot) = Some(snapshot.clone());
        let _usage = self.runtime.usage_session_barrier().write_owned().await;
        self.runtime
            .advance_account_epoch_under_usage_barrier()
            .await;
        self.authority_degraded.store(blocked, Ordering::Release);
        self.account_authority_failure_latched
            .store(blocked, Ordering::Release);
        Ok(catalyst_local_api::MockProductAccountTransition::new(
            snapshot,
            product_state,
        ))
    }
}

#[cfg(feature = "mock-product-account")]
impl catalyst_local_api::MockProductAccountControlPort for LocalBackendCommandPort {
    fn transition(
        &self,
        state: catalyst_local_api::MockProductAccountState,
    ) -> futures_util::future::BoxFuture<
        '_,
        Result<catalyst_local_api::MockProductAccountTransition, ApiCommandError>,
    > {
        Box::pin(self.transition_mock_product_account(state))
    }
}

pub(super) fn degraded_authority_recovery_command(command: &ApiCommand) -> bool {
    matches!(
        command,
        ApiCommand::AccountStatus
            | ApiCommand::AccountLogin(_)
            | ApiCommand::AccountRegister(_)
            | ApiCommand::AccountRedeem(_)
            | ApiCommand::AccountRegisterStart(_)
            | ApiCommand::AccountRegisterVerify(_)
            | ApiCommand::AccountPasswordResetStart(_)
            | ApiCommand::AccountPasswordResetComplete(_)
            | ApiCommand::AccountLoginV2(_)
            | ApiCommand::AccountLogout
    )
}

#[cfg(feature = "mock-product-account")]
pub(super) fn mock_remote_command(command: &ApiCommand) -> bool {
    matches!(
        command,
        ApiCommand::ProviderList
            | ApiCommand::CredentialList
            | ApiCommand::CredentialStore { .. }
            | ApiCommand::CredentialRevalidate { .. }
            | ApiCommand::CredentialDelete { .. }
            | ApiCommand::CapabilityCatalog
            | ApiCommand::LauncherCatalog
            | ApiCommand::CapabilityPrewarm(_)
            | ApiCommand::IntegrationCatalog
            | ApiCommand::IntegrationMcp
            | ApiCommand::McpServerUpsert { .. }
            | ApiCommand::McpServerRemove { .. }
            | ApiCommand::McpOauthStart { .. }
            | ApiCommand::McpReload
            | ApiCommand::PluginInstall { .. }
            | ApiCommand::PluginUninstall { .. }
            | ApiCommand::SkillEnabled { .. }
            | ApiCommand::ThreadCompact { .. }
            | ApiCommand::TurnStart { .. }
            | ApiCommand::TurnSteer { .. }
            | ApiCommand::TurnInterrupt { .. }
            | ApiCommand::InteractionRespond { .. }
    )
}

#[cfg(feature = "mock-product-account")]
pub(super) fn mock_signed_out_status() -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: false,
        code: None,
        user: None,
        device_id: None,
        access: None,
        capabilities: Vec::new(),
    }
}

#[cfg(feature = "mock-product-account")]
pub(super) fn mock_active_status(second: bool) -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: true,
        code: None,
        user: Some(catalyst_protocol::AccountUserSnapshot {
            id: if second {
                "fixture-b-v1"
            } else {
                "fixture-a-v1"
            }
            .to_owned(),
            email: String::new(),
            name: if second { "Account B" } else { "Account A" }.to_owned(),
            role: AccountRoleSnapshot::User,
        }),
        device_id: Some("fixture-device-v1".to_owned()),
        access: Some(AccountAccessState::Active),
        capabilities: Vec::new(),
    }
}

pub(super) fn degraded_authority_read_command(command: &ApiCommand) -> bool {
    if matches!(
        command,
        ApiCommand::EvidenceReview {
            operation: catalyst_local_api::EvidenceReviewOperation::Read,
            ..
        }
    ) {
        return true;
    }
    matches!(
        command,
        ApiCommand::ThreadList { .. }
            | ApiCommand::ThreadSummaryList { .. }
            | ApiCommand::ThreadRead { .. }
            | ApiCommand::ThreadHistoryRead { .. }
            | ApiCommand::ThreadMetadataList(_)
            | ApiCommand::ArtifactCatalog
            | ApiCommand::ArtifactContent { .. }
            | ApiCommand::ArtifactExportSource { .. }
    )
}

pub(super) fn account_identity_changed(
    current: &AccountStatusResponse,
    next: &AccountStatusResponse,
) -> bool {
    current.authenticated != next.authenticated
        || current.access != next.access
        || current.user.as_ref().map(|user| &user.id) != next.user.as_ref().map(|user| &user.id)
        || current.device_id != next.device_id
}

pub(super) fn live_active_account_id(status: &AccountStatusResponse) -> Option<&str> {
    (status.authenticated && status.access == Some(AccountAccessState::Active))
        .then(|| status.user.as_ref().map(|user| user.id.as_str()))
        .flatten()
}

pub(super) struct AccountTransitionGuard<'a> {
    in_progress: &'a AtomicBool,
}

impl<'a> AccountTransitionGuard<'a> {
    pub(super) fn begin(in_progress: &'a AtomicBool) -> Self {
        debug_assert!(!in_progress.swap(true, Ordering::AcqRel));
        Self { in_progress }
    }
}

impl Drop for AccountTransitionGuard<'_> {
    fn drop(&mut self) {
        self.in_progress.store(false, Ordering::Release);
    }
}

pub(super) fn log_hidden_legacy_claim(error: &AccountOwnerRegistryError) {
    let code = match error {
        AccountOwnerRegistryError::LegacyAlreadyClaimed => "legacy_already_claimed",
        AccountOwnerRegistryError::OwnershipConflict => "legacy_ownership_conflict",
        AccountOwnerRegistryError::AmbiguousAccountEvidence => "legacy_evidence_ambiguous",
        AccountOwnerRegistryError::ExplicitLegacyClaimRequired => "legacy_claim_not_qualified",
        AccountOwnerRegistryError::LegacyResourceEnumerationFailed => {
            "legacy_resource_enumeration_failed"
        }
        AccountOwnerRegistryError::Io(_) | AccountOwnerRegistryError::Sqlite(_) => {
            "legacy_owner_registry_storage_failed"
        }
        _ => "legacy_claim_invalid",
    };
    tracing::warn!(
        code,
        "legacy account history remains hidden after account transition"
    );
}

pub(super) fn current_time_ms() -> Result<i64, AccountAuthorityError> {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| AccountAuthorityError::Invalid)?
        .as_millis();
    i64::try_from(milliseconds).map_err(|_| AccountAuthorityError::Invalid)
}

pub(super) fn degraded_boot_restart_required(
    startup_degraded: bool,
    status: &AccountStatusResponse,
) -> bool {
    startup_degraded && status.authenticated
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn fail_closed_after_authority_publish<T>(
    degraded: &AtomicBool,
    business_blocked: &AtomicBool,
    result: Result<T, ApiCommandError>,
) -> Result<T, ApiCommandError> {
    if result.is_err() {
        degraded.store(true, Ordering::Release);
        business_blocked.store(true, Ordering::Release);
    }
    result
}

#[cfg(test)]
mod account_authority_command_tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use catalyst_protocol::{AccountAccessState, AccountStatusResponse};

    use super::{
        degraded_boot_restart_required, fail_closed_after_authority_publish,
        product_account_authority_storage_failed, product_account_restart_required,
    };

    #[test]
    fn post_runtime_authority_publish_failure_latches_fail_closed_mode() {
        let degraded = AtomicBool::new(false);
        let business_blocked = AtomicBool::new(false);

        let result = fail_closed_after_authority_publish::<()>(
            &degraded,
            &business_blocked,
            Err(product_account_authority_storage_failed()),
        );

        assert!(result.is_err());
        assert!(degraded.load(Ordering::Acquire));
        assert!(business_blocked.load(Ordering::Acquire));
    }

    #[test]
    fn degraded_boot_live_revalidation_requires_restart_before_business_ready() {
        let active = AccountStatusResponse {
            authenticated: true,
            code: None,
            user: None,
            device_id: None,
            access: Some(AccountAccessState::Active),
            capabilities: Vec::new(),
        };
        let signed_out = AccountStatusResponse {
            authenticated: false,
            code: None,
            user: None,
            device_id: None,
            access: None,
            capabilities: Vec::new(),
        };

        assert!(degraded_boot_restart_required(true, &active));
        assert!(!degraded_boot_restart_required(true, &signed_out));
        assert!(!degraded_boot_restart_required(false, &active));
        let error = product_account_restart_required();
        assert_eq!(error.code, "product_account_restart_required");
        assert_eq!(error.status, 503);
        assert_eq!(error.retryable, Some(false));
    }
}
