//! Receipt-bound workspace recovery, separate from login's thread-only enumeration.
use super::*;

impl LocalBackendCommandPort {
    // Command dispatch already holds the account authority gate. Never run this from login:
    // non-chat enumeration must not decide whether a verified account transition succeeds.
    pub(super) async fn recover_legacy_workspace_ownership(&self) -> Result<(), ApiCommandError> {
        if self.authority_degraded.load(Ordering::Acquire) {
            return Ok(());
        }
        let Some(access) = self.current_owner_access() else {
            return Ok(());
        };
        if read_lock(&self.legacy_workspace_recovered).as_ref() == Some(&access.owner) {
            return Ok(());
        }
        let Some(cutoff) = access
            .registry
            .legacy_workspace_cutoff(&access.owner)
            .map_err(map_owner_registry_error)?
        else {
            return Ok(());
        };
        self.ensure_active_epoch(access.epoch)?;
        let projects = self
            .runtime
            .list_projects()
            .await
            .map_err(map_runtime_error)?;
        let mut resources = Vec::new();
        for project in projects.projects {
            // Do not turn later failed creates into legacy memberships.
            if project.created_at <= 0 || project.created_at > cutoff {
                continue;
            }
            if access
                .registry
                .lookup(RUNTIME_PROJECT_OWNER_KIND, &project.id)
                .map_err(map_owner_registry_error)?
                .is_some_and(|record| record.owner() != &access.scope())
            {
                continue;
            }
            let tasks = self
                .runtime
                .list_tasks(&project.id)
                .await
                .map_err(map_runtime_error)?;
            let mut project_resources = vec![
                LegacyResource::account(RUNTIME_PROJECT_OWNER_KIND, project.id.clone())
                    .map_err(map_owner_registry_error)?,
            ];
            let mut conflict = false;
            for task in tasks.tasks {
                if task.project_id != project.id {
                    return Err(runtime_response_invalid());
                }
                if access
                    .registry
                    .lookup(RUNTIME_TASK_OWNER_KIND, &task.id)
                    .map_err(map_owner_registry_error)?
                    .is_some_and(|record| record.owner() != &access.scope())
                {
                    conflict = true;
                    break;
                }
                if task.created_at > 0 && task.created_at <= cutoff {
                    project_resources.push(
                        LegacyResource::account(RUNTIME_TASK_OWNER_KIND, task.id)
                            .map_err(map_owner_registry_error)?,
                    );
                }
            }
            // Conflicting child ownership is not evidence for claiming its unowned parent.
            if !conflict {
                resources.extend(project_resources);
            }
        }
        self.ensure_active_epoch(access.epoch)?;
        // The receipt is immutable and was checked above; this only extends that same owner's
        // claim. Registry transaction conflict checks keep the entire backfill atomic.
        access
            .registry
            .claim_legacy_once_for_single_account_upgrade(
                &access.owner,
                &resources,
                &[],
                OWNER_REGISTRY_OWNERSHIP_VERSION,
                owner_registry_time_ms().map_err(map_owner_registry_error)?,
            )
            .map_err(map_owner_registry_error)?;
        *write_lock(&self.legacy_workspace_recovered) = Some(access.owner);
        Ok(())
    }
}
