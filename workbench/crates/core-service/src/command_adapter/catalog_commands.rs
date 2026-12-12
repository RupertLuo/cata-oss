// Boundary: Capability, launcher, and artifact catalog command execution.

use super::*;

impl LocalBackendCommandPort {
    pub(super) async fn execute_catalog_command(
        &self,
        command: ApiCommand,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        match command {
            ApiCommand::EvidenceReview {
                thread_id,
                artifact_id,
                digest,
                operation,
            } => {
                self.execute_evidence_review(&thread_id, &artifact_id, &digest, operation)
                    .await
            }
            ApiCommand::CapabilityCatalog => {
                self.require_active()?;
                let catalog = self
                    .runtime
                    .capability_catalog()
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Capabilities(
                    catalog
                        .packages
                        .into_iter()
                        // A reserved package belongs to one surface, which pins it by id; it is in
                        // the catalog so that surface can resolve it, not so a user can pick it.
                        // Dropping it here rather than in the Renderer keeps it out of every list
                        // at once — the resource the Renderer receives carries no exposure to
                        // filter on anyway.
                        .filter(|package| package.exposure != CapabilityExposure::Reserved)
                        .map(map_capability_resource)
                        .collect(),
                ))
            }
            ApiCommand::LauncherCatalog => {
                self.require_active()?;
                let catalog = self
                    .runtime
                    .quickstart_catalog()
                    .await
                    .map_err(map_runtime_error)?;
                if let Some(telemetry) = &self.telemetry {
                    let telemetry = Arc::clone(telemetry);
                    let event = crate::telemetry::ProductTelemetryEvent::typed(
                        crate::telemetry::TelemetryModule::Quickstart,
                        crate::telemetry::TelemetryAction::CatalogOpened,
                        "quickstart-catalog-opened",
                        true,
                        None,
                        None,
                    );
                    tokio::spawn(async move { telemetry.record(event).await });
                }
                Ok(ApiCommandResult::Launchers(LauncherListResource {
                    data: catalog
                        .quickstarts
                        .into_iter()
                        .map(map_launcher_resource)
                        .collect(),
                }))
            }
            ApiCommand::ArtifactCatalog => {
                let access = self.require_read_owner_access()?;
                let catalog = self
                    .runtime
                    .artifact_catalog()
                    .await
                    .map_err(map_runtime_error)?;
                if let Some(access) = &access {
                    self.ensure_read_epoch(access.epoch)?;
                }
                let mut data = Vec::new();
                for artifact in catalog.artifacts {
                    if let Some(access) = &access {
                        let thread_owned = access
                            .registry
                            .verify_owner(
                                RUNTIME_THREAD_OWNER_KIND,
                                &artifact.provenance.thread_id,
                                &access.scope(),
                            )
                            .map_err(map_owner_registry_error)?;
                        if !thread_owned {
                            continue;
                        }
                        let artifact_ownership = access
                            .registry
                            .lookup(RUNTIME_ARTIFACT_OWNER_KIND, &artifact.id)
                            .map_err(map_owner_registry_error)?;
                        if artifact_ownership
                            .as_ref()
                            .is_some_and(|ownership| ownership.owner() != &access.scope())
                        {
                            continue;
                        }
                        if artifact_ownership.is_none()
                            && !self.authority_degraded.load(Ordering::Acquire)
                        {
                            let ownership = ResourceOwnership::new(
                                RUNTIME_ARTIFACT_OWNER_KIND,
                                artifact.id.clone(),
                                access.scope(),
                                OWNER_REGISTRY_OWNERSHIP_VERSION,
                                owner_registry_time_ms().map_err(map_owner_registry_error)?,
                            )
                            .map_err(map_owner_registry_error)?;
                            access
                                .registry
                                .bind_new_resource(&ownership)
                                .map_err(map_owner_registry_error)?;
                        }
                        self.ensure_read_epoch(access.epoch)?;
                    }
                    let source_relative_path = if artifact.source_relative_path.is_empty() {
                        artifact.name.clone()
                    } else {
                        artifact.source_relative_path
                    };
                    let finalized_at = if artifact.finalized_at == 0 {
                        artifact.created_at
                    } else {
                        artifact.finalized_at
                    };
                    data.push(ArtifactResource {
                        id: artifact.id,
                        digest: artifact.digest,
                        name: artifact.name,
                        size: artifact.size,
                        mime_type: artifact.mime_type,
                        materialized_path: artifact.materialized_path,
                        source_relative_path,
                        capture_kind: match artifact.capture_kind {
                            catalyst_protocol::ArtifactCaptureKindSnapshot::AutoCreated => {
                                "autoCreated"
                            }
                            catalyst_protocol::ArtifactCaptureKindSnapshot::ExplicitModified => {
                                "explicitModified"
                            }
                            catalyst_protocol::ArtifactCaptureKindSnapshot::LegacyImported => {
                                "legacyImported"
                            }
                        }
                        .to_string(),
                        completion_status: match artifact.completion_status {
                            catalyst_protocol::ArtifactCompletionStatusSnapshot::Complete => {
                                "complete"
                            }
                            catalyst_protocol::ArtifactCompletionStatusSnapshot::Incomplete => {
                                "incomplete"
                            }
                        }
                        .to_string(),
                        provenance: ArtifactProvenanceResource {
                            thread_id: artifact.provenance.thread_id,
                            turn_id: artifact.provenance.turn_id,
                            quickstart_id: artifact.provenance.quickstart_id,
                            config_version: artifact.provenance.config_version,
                            skill_releases: artifact.provenance.skill_releases,
                        },
                        created_at: artifact.created_at,
                        finalized_at,
                    });
                }
                Ok(ApiCommandResult::Artifacts(ArtifactListResource { data }))
            }
            ApiCommand::ArtifactContent { artifact_id } => {
                let access = self.require_read_owner_access()?;
                if let Some(access) = &access {
                    let mut owned = access
                        .registry
                        .verify_owner(RUNTIME_ARTIFACT_OWNER_KIND, &artifact_id, &access.scope())
                        .map_err(map_owner_registry_error)?;
                    if !owned && self.authority_degraded.load(Ordering::Acquire) {
                        owned = self
                            .runtime
                            .artifact_catalog()
                            .await
                            .map_err(map_runtime_error)?
                            .artifacts
                            .into_iter()
                            .find(|artifact| artifact.id == artifact_id)
                            .is_some_and(|artifact| {
                                access
                                    .registry
                                    .verify_owner(
                                        RUNTIME_THREAD_OWNER_KIND,
                                        &artifact.provenance.thread_id,
                                        &access.scope(),
                                    )
                                    .unwrap_or(false)
                            });
                    }
                    if !owned || self.ensure_read_epoch(access.epoch).is_err() {
                        return Err(artifact_not_found());
                    }
                }
                let content = self
                    .runtime
                    .artifact_content(&artifact_id)
                    .await
                    .map_err(map_runtime_error)?;
                if let Some(access) = &access {
                    self.ensure_read_epoch(access.epoch)
                        .map_err(|_| artifact_not_found())?;
                }
                Ok(ApiCommandResult::ArtifactContent(ArtifactContentResource {
                    artifact_id: content.artifact_id,
                    digest: content.digest,
                    mime_type: content.mime_type,
                    content_base64: content.content_base64,
                }))
            }
            ApiCommand::ArtifactExportSource { artifact_id } => {
                let access = self.require_read_owner_access()?;
                let artifact_ownership = match &access {
                    Some(access) => {
                        let ownership = access
                            .registry
                            .lookup(RUNTIME_ARTIFACT_OWNER_KIND, &artifact_id)
                            .map_err(map_owner_registry_error)?;
                        if ownership
                            .as_ref()
                            .is_some_and(|ownership| ownership.owner() != &access.scope())
                        {
                            return Err(artifact_not_found());
                        }
                        ownership
                    }
                    None => None,
                };
                let catalog = self
                    .runtime
                    .artifact_catalog()
                    .await
                    .map_err(map_runtime_error)?;
                let artifact = catalog
                    .artifacts
                    .into_iter()
                    .find(|artifact| artifact.id == artifact_id)
                    .ok_or_else(artifact_not_found)?;
                if let Some(access) = &access {
                    let artifact_owned = artifact_ownership
                        .as_ref()
                        .is_some_and(|ownership| ownership.owner() == &access.scope());
                    if !artifact_owned {
                        return Err(artifact_not_found());
                    }
                    if self.ensure_read_epoch(access.epoch).is_err() {
                        return Err(artifact_not_found());
                    }
                }
                if artifact.materialized_path.is_empty() || artifact.digest.len() != 64 {
                    return Err(artifact_not_found());
                }
                let workspace_root = self
                    .workspace_store
                    .as_ref()
                    .and_then(|store| {
                        store
                            .resolve_thread_root(&artifact.provenance.thread_id)
                            .ok()
                            .flatten()
                    })
                    .map(|workspace| workspace.canonical_root);
                let runtime_artifact_root = std::env::var_os("CODEX_HOME")
                    .map(PathBuf::from)
                    .and_then(|home| std::fs::canonicalize(home.join("artifacts")).ok());
                let materialized_path = PathBuf::from(&artifact.materialized_path);
                let metadata = std::fs::symlink_metadata(&materialized_path)
                    .map_err(|_| artifact_not_found())?;
                if metadata.file_type().is_symlink() || !metadata.is_file() {
                    return Err(artifact_not_found());
                }
                let canonical_path =
                    std::fs::canonicalize(&materialized_path).map_err(|_| artifact_not_found())?;
                if !workspace_root
                    .as_ref()
                    .is_some_and(|root| canonical_path.starts_with(root))
                    && !runtime_artifact_root
                        .as_ref()
                        .is_some_and(|root| canonical_path.starts_with(root))
                {
                    return Err(artifact_not_found());
                }
                let path = canonical_path
                    .to_str()
                    .map(str::to_owned)
                    .ok_or_else(artifact_not_found)?;
                Ok(ApiCommandResult::ArtifactExportSource(
                    ArtifactExportSourceResource {
                        artifact_id: artifact.id,
                        digest: artifact.digest,
                        name: artifact.name,
                        size: artifact.size,
                        path,
                    },
                ))
            }
            ApiCommand::CapabilityPrewarm(request) => {
                self.require_active()?;
                let response = self
                    .runtime
                    .prewarm_capabilities(CapabilityPrewarmParams {
                        releases: request
                            .releases
                            .into_iter()
                            .map(map_skill_reference)
                            .collect(),
                    })
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::CapabilityPrewarm(
                    CapabilityPrewarmResource {
                        ready: response
                            .ready
                            .into_iter()
                            .map(|release| SkillReferenceResource {
                                id: release.id,
                                version: release.version,
                            })
                            .collect(),
                    },
                ))
            }
            _ => unreachable!("non-catalog command routed to catalog command executor"),
        }
    }

    pub(crate) async fn require_ready_model(&self, model_id: &str) -> Result<(), ApiCommandError> {
        let access = self.require_owner_access()?;
        let mut catalog = self.runtime.list_providers().await.map_err(|error| {
            eprintln!("model gate: provider list failed: {error:?}");
            map_runtime_error(error)
        })?;
        self.filter_provider_catalog_for_owner(&mut catalog, access.as_ref())?;
        let summary: Vec<String> = catalog
            .model_providers
            .iter()
            .map(|provider| {
                format!(
                    "{}(selectable={} credential={:?} models={})",
                    provider.id,
                    provider.selectable,
                    provider.credential_status,
                    provider.models.len(),
                )
            })
            .collect();
        let ready = catalog.model_providers.into_iter().any(|provider| {
            provider.selectable
                && matches!(
                    provider.credential_status,
                    CredentialStatus::Verified
                        | CredentialStatus::Managed
                        | CredentialStatus::EnvironmentOverride
                )
                && model_id.starts_with(&format!("{}/", provider.id))
                && provider
                    .models
                    .into_iter()
                    .any(|model| model.id == model_id)
        });
        if ready {
            Ok(())
        } else {
            eprintln!(
                "model gate: {model_id} not ready in catalog [{}]",
                summary.join(", ")
            );
            Err(model_unavailable())
        }
    }
}
