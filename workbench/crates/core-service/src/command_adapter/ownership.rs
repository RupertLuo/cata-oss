// Boundary: owner registry enforcement for runtime, workspace, credential, transfer, and PPT resources.

use super::*;

impl LocalBackendCommandPort {
    pub(crate) fn current_ppt_pro_store(&self) -> Option<Arc<PptProStore>> {
        let store = read_lock(&self.ppt_pro_store).clone()?;
        if read_lock(&self.owner_registry).is_none() {
            return Some(store);
        }
        let access = self.current_owner_access()?;
        self.ensure_active_epoch(access.epoch).ok()?;
        (store.owner().account_id() == access.owner.account_id()
            && store.owner().owner_namespace_id() == access.owner.owner_namespace_id())
        .then_some(store)
    }

    pub(crate) fn active_ppt_owner_context(
        &self,
    ) -> Option<(catalyst_ppt_pro::PptOwnerContext, bool)> {
        let access = self.current_owner_access()?;
        self.ensure_active_epoch(access.epoch).ok()?;
        let context = catalyst_ppt_pro::PptOwnerContext::new(
            access.owner.account_id(),
            access.owner.owner_namespace_id(),
        )
        .ok()?;
        let legacy_owner_matches = access
            .registry
            .legacy_claim_owner()
            .ok()
            .flatten()
            .is_some_and(|owner| owner == access.owner);
        Some((context, legacy_owner_matches))
    }

    #[doc(hidden)]
    pub fn with_account_owner_registry(
        self,
        registry: Arc<AccountOwnerRegistry>,
        owner: Option<AccountOwner>,
    ) -> Self {
        *write_lock(&self.owner_registry) = Some(registry);
        *write_lock(&self.legacy_workspace_recovered) = None;
        *write_lock(&self.active_owner) = owner;
        self
    }

    pub(crate) fn mount_degraded_account_owner_registry(
        &self,
        registry: Arc<AccountOwnerRegistry>,
        owner: AccountOwner,
    ) -> Result<(), AccountOwnerRegistryError> {
        if !self.startup_degraded || !registry.is_read_only() {
            return Err(AccountOwnerRegistryError::InvalidInput);
        }
        *write_lock(&self.owner_registry) = Some(registry);
        *write_lock(&self.active_owner) = Some(owner);
        Ok(())
    }

    #[doc(hidden)]
    pub async fn initialize_account_owner_registry(
        &self,
        registry: Arc<AccountOwnerRegistry>,
    ) -> Result<(), AccountOwnerRegistryError> {
        *write_lock(&self.owner_registry) = Some(Arc::clone(&registry));
        *write_lock(&self.legacy_workspace_recovered) = None;
        self.legacy_claim_enabled.store(true, Ordering::Release);
        let created_at = owner_registry_time_ms()?;
        let status = read_lock(&self.account).clone();
        if live_active_account_id(&status).is_none() {
            registry.require_explicit_claim_for_empty_evidence(created_at)?;
            *write_lock(&self.active_owner) = None;
            return Ok(());
        }
        if let Err(error) = self.claim_legacy_threads_for_status(&status, &[]).await {
            log_hidden_legacy_claim(&error);
        }
        Ok(())
    }

    pub(super) async fn claim_legacy_threads_for_status(
        &self,
        status: &AccountStatusResponse,
        evidence: &[ExistingAccountEvidence],
    ) -> Result<Option<LegacyClaimOutcome>, AccountOwnerRegistryError> {
        let Some(account_id) = live_active_account_id(status) else {
            return Ok(None);
        };
        let registry = read_lock(&self.owner_registry)
            .clone()
            .ok_or(AccountOwnerRegistryError::InvalidInput)?;
        let created_at = owner_registry_time_ms()?;
        let owner = registry.resolve_or_create_owner(account_id, created_at)?;
        *write_lock(&self.active_owner) = Some(owner.clone());

        let mut cursor = None;
        let mut seen_cursors = BTreeSet::new();
        let mut legacy_resources = Vec::new();
        loop {
            let response = self
                .runtime
                .list_threads(ThreadListParams::state_db(
                    cursor.clone(),
                    OWNER_REGISTRY_LIST_PAGE_SIZE,
                    None,
                ))
                .await
                .map_err(|_| AccountOwnerRegistryError::LegacyResourceEnumerationFailed)?;
            for thread in response
                .data
                .into_iter()
                .filter(|thread| !crate::is_internal_thread_source(thread.thread_source.as_deref()))
            {
                if registry
                    .lookup(RUNTIME_THREAD_OWNER_KIND, &thread.id)?
                    .is_some()
                {
                    continue;
                }
                legacy_resources.push(LegacyResource::account(
                    RUNTIME_THREAD_OWNER_KIND,
                    thread.id,
                )?);
            }
            let Some(next_cursor) = response.next_cursor else {
                break;
            };
            if !seen_cursors.insert(next_cursor.clone()) {
                return Err(AccountOwnerRegistryError::InvalidData);
            }
            cursor = Some(next_cursor);
        }

        let outcome = registry.claim_legacy_once_for_single_account_upgrade(
            &owner,
            &legacy_resources,
            evidence,
            OWNER_REGISTRY_OWNERSHIP_VERSION,
            created_at,
        )?;
        Ok(Some(outcome))
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(crate) fn capture_qcc_browser_owner_authority(
        &self,
        expected_account_id: &str,
        expected_epoch: u64,
    ) -> Result<QccBrowserOwnerAuthority, ApiCommandError> {
        let access = self
            .require_owner_access()?
            .ok_or_else(product_account_authority_unavailable)?;
        if access.epoch != expected_epoch || access.owner.account_id() != expected_account_id {
            return Err(account_changed());
        }
        self.ensure_active_epoch(expected_epoch)?;
        Ok(QccBrowserOwnerAuthority {
            account_epoch: access.epoch,
            owner_namespace_id: access.owner.owner_namespace_id().to_owned(),
        })
    }

    pub(crate) fn thread_visible_to_active_owner(&self, thread_id: &str) -> bool {
        let Some(access) = self.current_owner_access() else {
            return read_lock(&self.owner_registry).is_none();
        };
        access
            .registry
            .verify_owner(RUNTIME_THREAD_OWNER_KIND, thread_id, &access.scope())
            .unwrap_or(false)
            && self.ensure_active_epoch(access.epoch).is_ok()
    }

    pub(super) fn current_owner_access(&self) -> Option<ActiveOwnerAccess> {
        let registry = read_lock(&self.owner_registry).clone()?;
        let owner = read_lock(&self.active_owner).clone()?;
        Some(ActiveOwnerAccess {
            epoch: self.authority_epoch.load(Ordering::Acquire),
            registry,
            owner,
        })
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(crate) fn require_owner_access(
        &self,
    ) -> Result<Option<ActiveOwnerAccess>, ApiCommandError> {
        let epoch = self.require_active_epoch()?;
        let Some(registry) = read_lock(&self.owner_registry).clone() else {
            return Ok(None);
        };
        let owner = read_lock(&self.active_owner)
            .clone()
            .ok_or_else(thread_not_found)?;
        Ok(Some(ActiveOwnerAccess {
            epoch,
            registry,
            owner,
        }))
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn require_read_owner_access(
        &self,
    ) -> Result<Option<ActiveOwnerAccess>, ApiCommandError> {
        if !self.authority_degraded.load(Ordering::Acquire) {
            return self.require_owner_access();
        }
        if !self.read_only_degraded_authority() {
            return Err(product_account_authority_unavailable());
        }
        let account = read_lock(&self.account);
        if !account.authenticated || account.access != Some(AccountAccessState::Active) {
            return Err(account_required());
        }
        drop(account);
        let registry = read_lock(&self.owner_registry)
            .clone()
            .ok_or_else(product_account_authority_unavailable)?;
        let owner = read_lock(&self.active_owner)
            .clone()
            .ok_or_else(product_account_authority_unavailable)?;
        Ok(Some(ActiveOwnerAccess {
            epoch: self.authority_epoch.load(Ordering::Acquire),
            registry,
            owner,
        }))
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn require_owned_thread(
        &self,
        thread_id: &str,
    ) -> Result<Option<ActiveOwnerAccess>, ApiCommandError> {
        let access = self.require_owner_access()?;
        if let Some(access) = &access {
            let owned = access
                .registry
                .verify_owner(RUNTIME_THREAD_OWNER_KIND, thread_id, &access.scope())
                .map_err(map_owner_registry_error)?;
            if !owned || self.ensure_active_epoch(access.epoch).is_err() {
                return Err(thread_not_found());
            }
        }
        Ok(access)
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn require_read_owned_thread(
        &self,
        thread_id: &str,
    ) -> Result<Option<ActiveOwnerAccess>, ApiCommandError> {
        let access = self.require_read_owner_access()?;
        if let Some(access) = &access {
            let owned = access
                .registry
                .verify_owner(RUNTIME_THREAD_OWNER_KIND, thread_id, &access.scope())
                .map_err(map_owner_registry_error)?;
            if !owned || self.ensure_read_epoch(access.epoch).is_err() {
                return Err(thread_not_found());
            }
        }
        Ok(access)
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(crate) fn bind_thread_owner(
        &self,
        thread_id: &str,
        access: Option<&ActiveOwnerAccess>,
    ) -> Result<(), ApiCommandError> {
        let Some(access) = access else {
            return Ok(());
        };
        self.ensure_active_epoch(access.epoch)?;
        if access
            .registry
            .verify_owner(RUNTIME_THREAD_OWNER_KIND, thread_id, &access.scope())
            .map_err(map_owner_registry_error)?
        {
            return Ok(());
        }
        let ownership = ResourceOwnership::new(
            RUNTIME_THREAD_OWNER_KIND,
            thread_id,
            access.scope(),
            OWNER_REGISTRY_OWNERSHIP_VERSION,
            owner_registry_time_ms().map_err(map_owner_registry_error)?,
        )
        .map_err(map_owner_registry_error)?;
        access
            .registry
            .bind_new_resource(&ownership)
            .map_err(map_owner_registry_error)?;
        self.ensure_active_epoch(access.epoch)
    }

    pub(crate) fn workspace_event_visible_to_active_owner(
        &self,
        method: &str,
        params: &serde_json::Value,
    ) -> bool {
        if read_lock(&self.owner_registry).is_none() {
            return true;
        }
        let Some(access) = self.current_owner_access() else {
            return false;
        };
        let mut project_ids = BTreeSet::new();
        let mut task_ids = BTreeSet::new();
        collect_workspace_resource_ids(params, &mut project_ids, &mut task_ids);
        let workspace_notification = method.contains("project")
            || method.contains("task")
            || method.contains("placement")
            || !project_ids.is_empty()
            || !task_ids.is_empty();
        if !workspace_notification {
            return true;
        }
        if project_ids.is_empty() && task_ids.is_empty() {
            return params
                .get("threadId")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|thread_id| self.thread_visible_to_active_owner(thread_id));
        }
        let scope = access.scope();
        let visible = project_ids.iter().all(|id| {
            access
                .registry
                .verify_owner(RUNTIME_PROJECT_OWNER_KIND, id, &scope)
                .unwrap_or(false)
        }) && task_ids.iter().all(|id| {
            access
                .registry
                .verify_owner(RUNTIME_TASK_OWNER_KIND, id, &scope)
                .unwrap_or(false)
        });
        visible && self.ensure_active_epoch(access.epoch).is_ok()
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn require_owned_workspace_resource(
        &self,
        resource_kind: &str,
        resource_id: &str,
        not_found: fn() -> ApiCommandError,
    ) -> Result<Option<ActiveOwnerAccess>, ApiCommandError> {
        let access = self.require_owner_access()?;
        if let Some(access) = &access {
            let owned = access
                .registry
                .verify_owner(resource_kind, resource_id, &access.scope())
                .map_err(|_| workspace_owner_unavailable())?;
            if !owned || self.ensure_active_epoch(access.epoch).is_err() {
                return Err(not_found());
            }
        }
        Ok(access)
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn require_owned_project(
        &self,
        project_id: &str,
    ) -> Result<Option<ActiveOwnerAccess>, ApiCommandError> {
        self.require_owned_workspace_resource(
            RUNTIME_PROJECT_OWNER_KIND,
            project_id,
            project_not_found,
        )
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn require_owned_task(
        &self,
        task_id: &str,
    ) -> Result<Option<ActiveOwnerAccess>, ApiCommandError> {
        self.require_owned_workspace_resource(RUNTIME_TASK_OWNER_KIND, task_id, task_not_found)
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn require_creatable_workspace_resource(
        &self,
        resource_kind: &str,
        resource_id: &str,
        not_found: fn() -> ApiCommandError,
    ) -> Result<(Option<ActiveOwnerAccess>, bool), ApiCommandError> {
        let access = self.require_owner_access()?;
        let Some(access) = access else {
            return Ok((None, true));
        };
        let ownership = access
            .registry
            .lookup(resource_kind, resource_id)
            .map_err(|_| workspace_owner_unavailable())?;
        let was_unowned = ownership.is_none();
        if ownership.is_some_and(|ownership| ownership.owner() != &access.scope()) {
            return Err(not_found());
        }
        self.ensure_active_epoch(access.epoch)?;
        Ok((Some(access), was_unowned))
    }

    pub(super) fn latch_workspace_owner_failure(&self) -> ApiCommandError {
        self.workspace_owner_blocked.store(true, Ordering::Release);
        self.authority_degraded.store(true, Ordering::Release);
        self.account_authority_failure_latched
            .store(true, Ordering::Release);
        workspace_owner_unavailable()
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn filter_owned_projects(
        &self,
        projects: Vec<ProjectSnapshot>,
        access: Option<&ActiveOwnerAccess>,
    ) -> Result<Vec<ProjectSnapshot>, ApiCommandError> {
        let Some(access) = access else {
            return Ok(projects);
        };
        let ids = projects
            .iter()
            .map(|project| project.id.clone())
            .collect::<Vec<_>>();
        let owned = access
            .registry
            .filter_owned_resource_ids(RUNTIME_PROJECT_OWNER_KIND, &ids, &access.scope())
            .map_err(|_| workspace_owner_unavailable())?
            .into_iter()
            .collect::<BTreeSet<_>>();
        self.ensure_active_epoch(access.epoch)?;
        Ok(projects
            .into_iter()
            .filter(|project| owned.contains(&project.id))
            .collect())
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn filter_owned_tasks(
        &self,
        tasks: Vec<TaskSnapshot>,
        project_id: &str,
        access: Option<&ActiveOwnerAccess>,
    ) -> Result<Vec<TaskSnapshot>, ApiCommandError> {
        if tasks.iter().any(|task| task.project_id != project_id) {
            return Err(runtime_response_invalid());
        }
        let Some(access) = access else {
            return Ok(tasks);
        };
        let ids = tasks.iter().map(|task| task.id.clone()).collect::<Vec<_>>();
        let owned = access
            .registry
            .filter_owned_resource_ids(RUNTIME_TASK_OWNER_KIND, &ids, &access.scope())
            .map_err(|_| workspace_owner_unavailable())?
            .into_iter()
            .collect::<BTreeSet<_>>();
        self.ensure_active_epoch(access.epoch)?;
        Ok(tasks
            .into_iter()
            .filter(|task| owned.contains(&task.id))
            .collect())
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) async fn require_owned_placement_target(
        &self,
        target: &PlacementTargetResource,
        thread_access: Option<&ActiveOwnerAccess>,
    ) -> Result<(), ApiCommandError> {
        self.recover_legacy_workspace_ownership().await?;
        if thread_access.is_none() && read_lock(&self.owner_registry).is_none() {
            return Ok(());
        }
        let target_access = match target {
            PlacementTargetResource::Temporary => return Ok(()),
            PlacementTargetResource::ProjectRoot { project_id } => {
                self.require_owned_project(project_id)?
            }
            PlacementTargetResource::Task {
                project_id,
                task_id,
            } => {
                let access = self.require_owned_project(project_id)?;
                self.require_owned_task(task_id)?;
                let tasks = self
                    .runtime
                    .list_tasks(project_id)
                    .await
                    .map_err(map_runtime_error)?;
                let owned_tasks =
                    self.filter_owned_tasks(tasks.tasks, project_id, access.as_ref())?;
                if !owned_tasks.iter().any(|task| task.id == *task_id) {
                    return Err(task_not_found());
                }
                access
            }
        };
        if let (Some(thread_access), Some(target_access)) = (thread_access, target_access.as_ref())
            && thread_access.scope() != target_access.scope()
        {
            return Err(project_not_found());
        }
        Ok(())
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) async fn validate_owned_placement(
        &self,
        placement: &PlacementSnapshot,
        thread_access: Option<&ActiveOwnerAccess>,
    ) -> Result<(), ApiCommandError> {
        let target = match &placement.target {
            PlacementTargetSnapshot::Temporary => PlacementTargetResource::Temporary,
            PlacementTargetSnapshot::ProjectRoot { project_id } => {
                PlacementTargetResource::ProjectRoot {
                    project_id: project_id.clone(),
                }
            }
            PlacementTargetSnapshot::Task {
                project_id,
                task_id,
            } => PlacementTargetResource::Task {
                project_id: project_id.clone(),
                task_id: task_id.clone(),
            },
        };
        self.require_owned_placement_target(&target, thread_access)
            .await
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn provider_credential_is_owned_by(
        &self,
        _provider_id: &str,
        _access: Option<&ActiveOwnerAccess>,
    ) -> Result<bool, ApiCommandError> {
        // Open-source local single-user edition: machine-level BYOK credentials
        // belong to the local user without multi-account isolation.
        Ok(true)
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn filter_provider_catalog_for_owner(
        &self,
        catalog: &mut ProviderListResponse,
        access: Option<&ActiveOwnerAccess>,
    ) -> Result<(), ApiCommandError> {
        for provider in &mut catalog.model_providers {
            if matches!(
                provider.credential_status,
                CredentialStatus::Verified | CredentialStatus::Unverified
            ) && !self.provider_credential_is_owned_by(&provider.id, access)?
            {
                provider.selectable = false;
                provider.credential_status = CredentialStatus::Missing;
            }
        }
        for service in &mut catalog.search_services {
            if matches!(
                service.credential_status,
                CredentialStatus::Verified | CredentialStatus::Unverified
            ) && !self.provider_credential_is_owned_by(&service.id, access)?
            {
                service.credential_status = CredentialStatus::Missing;
            }
        }
        Ok(())
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn filter_credential_list_for_owner(
        &self,
        credentials: &mut CredentialListResponse,
        access: Option<&ActiveOwnerAccess>,
    ) -> Result<(), ApiCommandError> {
        for credential in &mut credentials.credentials {
            if matches!(
                credential.status,
                CredentialStatus::Verified | CredentialStatus::Unverified
            ) && !self.provider_credential_is_owned_by(&credential.provider_id, access)?
            {
                credential.status = CredentialStatus::Missing;
            }
        }
        Ok(())
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) async fn require_mutable_credential(
        &self,
        provider_id: &str,
        _allow_unowned_missing: bool,
    ) -> Result<Option<ActiveOwnerAccess>, ApiCommandError> {
        let access = self.require_owner_access()?;
        let credentials = self
            .runtime
            .list_credentials()
            .await
            .map_err(map_runtime_error)?;
        let Some(credential) = credentials
            .credentials
            .into_iter()
            .find(|credential| credential.provider_id == provider_id)
        else {
            return Err(credential_not_found());
        };
        match credential.status {
            CredentialStatus::Managed | CredentialStatus::EnvironmentOverride => {
                return Err(credential_read_only());
            }
            CredentialStatus::Missing
            | CredentialStatus::Verified
            | CredentialStatus::Unverified => {}
        }
        let Some(access) = access else {
            return Ok(None);
        };
        self.ensure_active_epoch(access.epoch)?;
        Ok(Some(access))
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) fn bind_provider_credential_owner(
        &self,
        _provider_id: &str,
        _access: Option<&ActiveOwnerAccess>,
    ) -> Result<(), ApiCommandError> {
        Ok(())
    }
}

pub(super) fn collect_workspace_resource_ids(
    value: &serde_json::Value,
    project_ids: &mut BTreeSet<String>,
    task_ids: &mut BTreeSet<String>,
) {
    match value {
        serde_json::Value::Object(object) => {
            for (key, value) in object {
                if key == "project"
                    && let Some(id) = value.get("id").and_then(serde_json::Value::as_str)
                {
                    project_ids.insert(id.to_owned());
                }
                if key == "task"
                    && let Some(id) = value.get("id").and_then(serde_json::Value::as_str)
                {
                    task_ids.insert(id.to_owned());
                }
                if key == "projectId"
                    && let Some(id) = value.as_str()
                {
                    project_ids.insert(id.to_owned());
                }
                if key == "taskId"
                    && let Some(id) = value.as_str()
                {
                    task_ids.insert(id.to_owned());
                }
                collect_workspace_resource_ids(value, project_ids, task_ids);
            }
        }
        serde_json::Value::Array(values) => {
            for value in values {
                collect_workspace_resource_ids(value, project_ids, task_ids);
            }
        }
        _ => {}
    }
}

pub(super) fn owner_registry_time_ms() -> Result<i64, AccountOwnerRegistryError> {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| AccountOwnerRegistryError::InvalidInput)?
        .as_millis();
    i64::try_from(milliseconds).map_err(|_| AccountOwnerRegistryError::InvalidInput)
}

pub(super) fn scoped_mutation_id(access: &ActiveOwnerAccess, request_id: &str) -> String {
    let value = format!(
        "{}\0{}\0{}",
        access.owner.owner_namespace_id(),
        access.epoch,
        request_id
    );
    format!("account-{:x}", Sha256::digest(value.as_bytes()))
}
