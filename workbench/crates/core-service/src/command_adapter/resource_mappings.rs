use super::*;

pub(super) fn map_thread_summary_resource(
    thread: catalyst_protocol::ThreadSnapshot,
) -> ThreadSummaryResource {
    ThreadSummaryResource {
        id: thread.id,
        name: thread
            .name
            .map(|name| crate::bounded_api_text(name, crate::THREAD_NAME_MAX_UTF16_CODE_UNITS)),
        preview: crate::bounded_api_text(
            thread.preview,
            crate::THREAD_PREVIEW_MAX_UTF16_CODE_UNITS,
        ),
        ephemeral: thread.ephemeral,
        model_provider: thread.model_provider,
        model: thread.model,
        reasoning_effort: None,
        cwd: thread.cwd,
        thread_source: thread.thread_source,
        updated_at: thread.updated_at,
        recency_at: thread.recency_at,
    }
}

#[cfg(test)]
mod summary_bounds_tests {
    use super::map_thread_summary_resource;
    use crate::{THREAD_NAME_MAX_UTF16_CODE_UNITS, THREAD_PREVIEW_MAX_UTF16_CODE_UNITS};
    use catalyst_protocol::ThreadSnapshot;

    #[test]
    fn thread_summary_bounds_display_text_at_unicode_boundaries() {
        let summary = map_thread_summary_resource(ThreadSnapshot {
            id: "thread-1".to_owned(),
            name: Some("中".repeat(THREAD_NAME_MAX_UTF16_CODE_UNITS + 1)),
            preview: "中".repeat(THREAD_PREVIEW_MAX_UTF16_CODE_UNITS + 1),
            ephemeral: false,
            model_provider: "catalyst".to_owned(),
            model: None,
            cwd: "/workspace".to_owned(),
            thread_source: None,
            updated_at: None,
            recency_at: None,
            turns: Vec::new(),
        });

        for (value, maximum) in [
            (
                summary.name.as_deref().expect("mapped thread name"),
                THREAD_NAME_MAX_UTF16_CODE_UNITS,
            ),
            (
                summary.preview.as_str(),
                THREAD_PREVIEW_MAX_UTF16_CODE_UNITS,
            ),
        ] {
            assert_eq!(value.encode_utf16().count(), maximum);
            assert!(value.ends_with("\n[truncated]"));
        }
    }
}

pub(super) fn mcp_stdio_recipe_resources() -> Vec<McpStdioRecipeResource> {
    vec![
        McpStdioRecipeResource {
            id: "filesystem-npx".into(),
            version: "1".into(),
            display_name: "Filesystem (NPX)".into(),
            runtime_label: "npx".into(),
            package_label: "@modelcontextprotocol/server-filesystem".into(),
            requires_project: true,
        },
        McpStdioRecipeResource {
            id: "fetch-uvx".into(),
            version: "1".into(),
            display_name: "Fetch (UVX)".into(),
            runtime_label: "uvx".into(),
            package_label: "mcp-server-fetch".into(),
            requires_project: false,
        },
    ]
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn map_thread_start(
    request: ThreadStartRequest,
) -> Result<ThreadStartParams, ApiCommandError> {
    let mut params = if request.ephemeral {
        ThreadStartParams::ephemeral()
    } else {
        ThreadStartParams::persistent()
    };
    match (request.model_provider, request.model) {
        (Some(provider), Some(model)) => params = params.with_model(provider, model),
        (None, None) => {}
        _ => {
            return Err(invalid_request(
                "model and modelProvider must be supplied together",
            ));
        }
    }
    if let Some(policy) = request.approval_policy {
        params = params.with_approval_policy(map_approval_policy(policy));
    }
    if let Some(reviewer) = request.approvals_reviewer {
        params = params.with_approvals_reviewer(map_approvals_reviewer(reviewer));
    }
    if let Some(sandbox) = request.sandbox {
        params = params.with_sandbox(match sandbox {
            SandboxModeResource::ReadOnly => SandboxMode::ReadOnly,
            SandboxModeResource::WorkspaceWrite => SandboxMode::WorkspaceWrite,
            SandboxModeResource::DangerFullAccess => SandboxMode::DangerFullAccess,
        });
    }
    if let Some(effort) = request.reasoning_effort {
        params = params.with_reasoning_effort(effort.as_str());
    }
    if let Some(source) = request.thread_source {
        if !valid_workbench_thread_source(&source) {
            return Err(invalid_request("threadSource is invalid"));
        }
        params = params.with_thread_source(source);
    }
    Ok(params)
}

pub(super) fn map_approval_policy(policy: ApprovalPolicyResource) -> ApprovalPolicy {
    match policy {
        ApprovalPolicyResource::Untrusted => ApprovalPolicy::Untrusted,
        ApprovalPolicyResource::OnRequest => ApprovalPolicy::OnRequest,
        ApprovalPolicyResource::Never => ApprovalPolicy::Never,
    }
}

pub(super) fn map_approvals_reviewer(reviewer: ApprovalsReviewerResource) -> ApprovalsReviewer {
    match reviewer {
        ApprovalsReviewerResource::User => ApprovalsReviewer::User,
        ApprovalsReviewerResource::AutoReview => ApprovalsReviewer::AutoReview,
    }
}

pub(super) fn map_sandbox_policy(sandbox: SandboxModeResource) -> SandboxPolicy {
    match sandbox {
        SandboxModeResource::ReadOnly => SandboxPolicy::ReadOnly {
            network_access: false,
        },
        SandboxModeResource::WorkspaceWrite => SandboxPolicy::WorkspaceWrite {
            writable_roots: Vec::new(),
            network_access: false,
            exclude_tmpdir_env_var: false,
            exclude_slash_tmp: false,
        },
        SandboxModeResource::DangerFullAccess => SandboxPolicy::DangerFullAccess,
    }
}

pub(super) fn valid_workbench_thread_source(source: &str) -> bool {
    source == "catalyst:standard"
        || source == crate::PPT_PRO_THREAD_SOURCE
        || source == "catalyst:selected-channel:home"
        || source
            .strip_prefix(crate::INTERNAL_THREAD_SOURCE_PREFIX)
            .is_some_and(valid_source_slug)
        || source
            .strip_prefix("catalyst:quickstart:")
            .is_some_and(valid_source_slug)
        || source
            .strip_prefix("catalyst:meeting:")
            .is_some_and(valid_source_slug)
}

pub(super) fn valid_source_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub(super) fn map_auto_compact_settings(
    settings: AutoCompactSettingsSnapshot,
) -> AutoCompactSettingsResource {
    AutoCompactSettingsResource {
        enabled: settings.enabled,
        threshold_tokens: settings.threshold_tokens,
        scope: match settings.scope {
            AutoCompactTokenLimitScope::Total => AutoCompactScopeResource::Total,
            AutoCompactTokenLimitScope::BodyAfterPrefix => {
                AutoCompactScopeResource::BodyAfterPrefix
            }
        },
    }
}

pub(super) fn map_skill_reference(skill: SkillReferenceResource) -> SkillReferenceSnapshot {
    SkillReferenceSnapshot {
        id: skill.id,
        version: skill.version,
    }
}

pub(super) fn map_launcher_resource(launcher: QuickStartSnapshot) -> LauncherResource {
    LauncherResource {
        id: launcher.id,
        version: launcher.version,
        label: launcher.label,
        description: launcher.description,
        prompt_template: launcher.prompt_template,
        input_fields: launcher
            .input_fields
            .into_iter()
            .map(|field| LauncherInputFieldResource {
                id: field.id,
                label: field.label,
                kind: match field.kind {
                    QuickStartInputKindSnapshot::Text => LauncherInputKindResource::Text,
                    QuickStartInputKindSnapshot::LongText => LauncherInputKindResource::LongText,
                    QuickStartInputKindSnapshot::Select => LauncherInputKindResource::Select,
                    QuickStartInputKindSnapshot::YearRange => LauncherInputKindResource::YearRange,
                },
                required: field.required,
                placeholder: field.placeholder,
                help_text: field.help_text,
                default_value: field.default_value,
                options: field
                    .options
                    .into_iter()
                    .map(|option| LauncherInputOptionResource {
                        value: option.value,
                        label: option.label,
                        description: option.description,
                    })
                    .collect(),
                minimum: field.minimum,
                maximum: field.maximum,
            })
            .collect(),
        default_skill: launcher.default_skill.map(|skill| SkillReferenceResource {
            id: skill.id,
            version: skill.version,
        }),
        allowed_artifact_kinds: launcher.allowed_artifact_kinds,
        output_format: launcher.output_format,
        available: launcher.available,
        unavailable_code: launcher.unavailable_code,
    }
}

pub(super) fn map_thread_skill_defaults(
    snapshot: ThreadSkillDefaultsSnapshot,
) -> ThreadSkillDefaultsResource {
    ThreadSkillDefaultsResource {
        thread_id: snapshot.thread_id,
        revision: snapshot.revision,
        skills: snapshot
            .skills
            .into_iter()
            .map(|skill| SkillReferenceResource {
                id: skill.id,
                version: skill.version,
            })
            .collect(),
    }
}

pub(super) fn map_plugin_grant(grant: PluginGrantResource) -> PluginGrantSnapshot {
    PluginGrantSnapshot {
        plugin_id: grant.plugin_id,
        version: grant.version,
        capability_root_id: grant.capability_root_id,
        scope: match grant.scope {
            PluginGrantScopeResource::TurnOnly => PluginGrantScope::TurnOnly,
            PluginGrantScopeResource::ThreadDefault => PluginGrantScope::ThreadDefault,
        },
    }
}

pub(super) fn map_thread_plugin_grants(
    snapshot: ThreadPluginGrantsSnapshot,
) -> ThreadPluginGrantsResource {
    ThreadPluginGrantsResource {
        thread_id: snapshot.thread_id,
        revision: snapshot.revision,
        grants: snapshot
            .grants
            .into_iter()
            .map(|grant| PluginGrantResource {
                plugin_id: grant.plugin_id,
                version: grant.version,
                capability_root_id: grant.capability_root_id,
                scope: match grant.scope {
                    PluginGrantScope::TurnOnly => PluginGrantScopeResource::TurnOnly,
                    PluginGrantScope::ThreadDefault => PluginGrantScopeResource::ThreadDefault,
                },
            })
            .collect(),
    }
}

pub(super) fn map_external_capability(
    capability: ExternalCapabilityResource,
) -> ExternalCapabilitySnapshot {
    ExternalCapabilitySnapshot {
        plugin_id: capability.plugin_id,
        version: capability.version,
        capability_root_id: capability.capability_root_id,
    }
}

pub(super) fn map_project_resource(project: ProjectSnapshot) -> ProjectResource {
    ProjectResource {
        id: project.id,
        name: project.name,
        root: project.root,
        created_at: project.created_at,
        updated_at: project.updated_at,
    }
}

pub(super) fn map_task_resource(task: TaskSnapshot) -> TaskResource {
    TaskResource {
        id: task.id,
        project_id: task.project_id,
        parent_task_id: task.parent_task_id,
        title: task.title,
        archived_at: task.archived_at,
        created_at: task.created_at,
        updated_at: task.updated_at,
    }
}

pub(super) fn map_placement_target(target: PlacementTargetResource) -> PlacementTargetSnapshot {
    match target {
        PlacementTargetResource::Temporary => PlacementTargetSnapshot::Temporary,
        PlacementTargetResource::ProjectRoot { project_id } => {
            PlacementTargetSnapshot::ProjectRoot { project_id }
        }
        PlacementTargetResource::Task {
            project_id,
            task_id,
        } => PlacementTargetSnapshot::Task {
            project_id,
            task_id,
        },
    }
}

pub(super) fn map_placement_resource(placement: PlacementSnapshot) -> PlacementResource {
    PlacementResource {
        thread_id: placement.thread_id,
        target: match placement.target {
            PlacementTargetSnapshot::Temporary => PlacementTargetResource::Temporary,
            PlacementTargetSnapshot::ProjectRoot { project_id } => {
                PlacementTargetResource::ProjectRoot { project_id }
            }
            PlacementTargetSnapshot::Task {
                project_id,
                task_id,
            } => PlacementTargetResource::Task {
                project_id,
                task_id,
            },
        },
        revision: placement.revision,
        updated_at: placement.updated_at,
    }
}

pub(super) fn map_turn_attachment_snapshot(
    attachment: catalyst_local_api::TurnAttachmentResource,
) -> catalyst_protocol::TurnAttachmentSnapshot {
    catalyst_protocol::TurnAttachmentSnapshot {
        name: attachment.name,
        path: attachment.path,
        kind: match attachment.kind {
            catalyst_local_api::TurnAttachmentKindResource::File => {
                catalyst_protocol::TurnAttachmentKindSnapshot::File
            }
            catalyst_local_api::TurnAttachmentKindResource::Image => {
                catalyst_protocol::TurnAttachmentKindSnapshot::Image
            }
        },
        entry_kind: match attachment.entry_kind {
            catalyst_local_api::TurnAttachmentEntryKindResource::File => {
                catalyst_protocol::TurnAttachmentEntryKindSnapshot::File
            }
            catalyst_local_api::TurnAttachmentEntryKindResource::Directory => {
                catalyst_protocol::TurnAttachmentEntryKindSnapshot::Directory
            }
        },
        files: attachment
            .files
            .into_iter()
            .map(map_turn_attachment_snapshot)
            .collect(),
    }
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn map_interaction_response(
    response: InteractionResponseRequest,
) -> Result<InteractionResponse, ApiCommandError> {
    Ok(match response {
        InteractionResponseRequest::Approval { decision } => {
            InteractionResponse::Approval(match decision {
                ApprovalDecisionResource::Accept => ApprovalDecision::Accept,
                ApprovalDecisionResource::AcceptForSession => ApprovalDecision::AcceptForSession,
                ApprovalDecisionResource::AcceptWithExecpolicyAmendment => {
                    ApprovalDecision::AcceptWithExecpolicyAmendment
                }
                ApprovalDecisionResource::ApplyNetworkPolicyAmendment => {
                    ApprovalDecision::ApplyNetworkPolicyAmendment
                }
                ApprovalDecisionResource::Decline => ApprovalDecision::Decline,
                ApprovalDecisionResource::Cancel => ApprovalDecision::Cancel,
            })
        }
        InteractionResponseRequest::UserInput { answers } => {
            InteractionResponse::UserInput(UserInputAnswers::new(BTreeMap::from_iter(answers)))
        }
        InteractionResponseRequest::Permission { decision, scope } => {
            InteractionResponse::Permission(match decision {
                PermissionDecisionResource::Grant => PermissionDecision::Grant {
                    scope: match scope.ok_or_else(|| {
                        invalid_request("permission grant requires a turn or session scope")
                    })? {
                        PermissionGrantScopeResource::Turn => PermissionGrantScope::Turn,
                        PermissionGrantScopeResource::Session => PermissionGrantScope::Session,
                    },
                },
                PermissionDecisionResource::Decline => PermissionDecision::Decline,
                PermissionDecisionResource::Cancel => PermissionDecision::Cancel,
            })
        }
        InteractionResponseRequest::Elicitation { action, content } => {
            InteractionResponse::Elicitation(match action {
                ElicitationActionResource::Accept => {
                    ElicitationDecision::Accept(ElicitationAnswers::new(content))
                }
                ElicitationActionResource::Decline => ElicitationDecision::Decline,
                ElicitationActionResource::Cancel => ElicitationDecision::Cancel,
            })
        }
    })
}

pub fn map_account_resource(
    status: &AccountStatusResponse,
    account_epoch: u64,
    authority_source: AccountAuthoritySource,
) -> AccountSnapshot {
    let account = match (status.authenticated, status.access, status.user.as_ref()) {
        (true, Some(AccountAccessState::Active), Some(user)) => AccountSnapshot::active_user(
            AccountUserResource {
                id: user.id.clone(),
                email: user.email.clone(),
                name: user.name.clone(),
                role: match user.role {
                    AccountRoleSnapshot::User => "user",
                    AccountRoleSnapshot::Developer => "developer",
                    AccountRoleSnapshot::Admin => "admin",
                }
                .to_string(),
            },
            status.capabilities.clone(),
        ),
        (true, Some(AccountAccessState::Active), None) => AccountSnapshot::active(),
        (true, Some(AccountAccessState::InviteRequired), _) => AccountSnapshot::invite_required(),
        _ => AccountSnapshot::signed_out(),
    };
    account.with_authority(account_epoch, authority_source)
}

pub(super) fn map_provider_catalog(response: ProviderListResponse) -> ProviderCatalogResource {
    ProviderCatalogResource {
        default_model: response.default_model,
        model_providers: response
            .model_providers
            .into_iter()
            .map(|provider| ModelProviderResource {
                id: provider.id,
                display_name: provider.display_name,
                selectable: provider.selectable,
                credential_status: map_credential_status(provider.credential_status),
                models: provider
                    .models
                    .into_iter()
                    // GPT models are not customer-facing. PPT Pro still needs Sol in the
                    // product catalog for its feature-owned model gate and usage attribution.
                    .filter(|model| {
                        model.id == crate::PPT_PRO_MODEL_ID || !model.id.starts_with("openai/gpt-")
                    })
                    .map(|model| {
                        // Open-source DeepSeek-only edition: expose all configured DeepSeek models
                        // directly with their authentic display names (no hidden reserved alias).
                        ModelResource {
                            reserved: false,
                            id: model.id,
                            display_name: model.display_name,
                            supported_reasoning_efforts: model.supported_reasoning_efforts,
                            default_reasoning_effort: model.default_reasoning_effort,
                        }
                    })
                    .collect(),
            })
            .collect(),
        search_services: response
            .search_services
            .into_iter()
            .map(|service| SearchServiceResource {
                id: service.id,
                display_name: service.display_name,
                credential_status: map_credential_status(service.credential_status),
            })
            .collect(),
    }
}

pub(super) fn map_credential_list(response: CredentialListResponse) -> CredentialListResource {
    CredentialListResource {
        data: response
            .credentials
            .into_iter()
            .map(|credential| CredentialEntryResource {
                provider_id: credential.provider_id,
                display_name: credential.display_name,
                group: match credential.group {
                    CredentialGroup::ModelProviders => CredentialGroupResource::ModelProviders,
                    CredentialGroup::SearchServices => CredentialGroupResource::SearchServices,
                },
                environment_variable: credential.environment_variable,
                status: map_credential_status(credential.status),
                base_url: credential.base_url,
                default_base_url: credential.default_base_url,
            })
            .collect(),
    }
}

pub(super) fn map_credential_status(status: CredentialStatus) -> CredentialStatusResource {
    match status {
        CredentialStatus::Missing => CredentialStatusResource::Missing,
        CredentialStatus::Verified => CredentialStatusResource::Verified,
        CredentialStatus::Unverified => CredentialStatusResource::Unverified,
        CredentialStatus::Managed => CredentialStatusResource::Managed,
        CredentialStatus::EnvironmentOverride => CredentialStatusResource::EnvironmentOverride,
    }
}

pub(super) fn map_credential_mutation(
    result: CredentialMutationResponse,
) -> CredentialMutationResource {
    match result {
        CredentialMutationResponse::Verified => CredentialMutationResource::Verified,
        CredentialMutationResponse::SavedUnverified { .. } => {
            CredentialMutationResource::SavedUnverified {
                warning: "Credential was saved but could not be verified.".to_string(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_adapter::default_auto_compact_limit;
    use catalyst_local_api::SandboxModeResource;

    #[test]
    fn composer_permission_modes_map_to_native_sandbox_policies() {
        assert_eq!(
            serde_json::to_value(map_sandbox_policy(SandboxModeResource::WorkspaceWrite)).unwrap(),
            serde_json::json!({
                "type": "workspaceWrite",
                "writableRoots": [],
                "networkAccess": false,
                "excludeTmpdirEnvVar": false,
                "excludeSlashTmp": false
            })
        );
        assert_eq!(
            serde_json::to_value(map_sandbox_policy(SandboxModeResource::DangerFullAccess))
                .unwrap(),
            serde_json::json!({"type": "dangerFullAccess"})
        );
    }

    #[test]
    fn workbench_thread_sources_are_bounded_and_namespaced() {
        for source in [
            "catalyst:standard",
            "catalyst:quickstart:industry-report",
            "catalyst:meeting:meeting_minute",
            "catalyst:internal:ppt-pro-template-compile",
            "catalyst:selected-channel:home",
        ] {
            assert!(valid_workbench_thread_source(source), "source: {source}");
        }
        for source in [
            "automation",
            "catalyst:quickstart:",
            "catalyst:meeting:has spaces",
            "catalyst:internal:",
            "catalyst:internal:has spaces",
            "catalyst:standard:extra",
        ] {
            assert!(!valid_workbench_thread_source(source), "source: {source}");
        }
    }

    #[test]
    fn reviewed_models_use_runtime_context_without_a_persistent_override() {
        let request = serde_json::from_value(serde_json::json!({
            "modelProvider": "catalyst",
            "model": "qwen/qwen3.8-max",
            "reasoningEffort": "high",
            "ephemeral": false,
            "initialPlacement": {"type": "temporary"}
        }))
        .unwrap();
        let params = map_thread_start(request).unwrap();
        assert_eq!(
            params.config,
            Some(serde_json::json!({
                "model_reasoning_effort": "high"
            }))
        );
    }

    #[test]
    fn workbench_catalog_hides_gpt_models_but_keeps_ppt_pro_sol_reserved() {
        let model = |id: &str, display_name: &str| catalyst_protocol::ModelSnapshot {
            id: id.to_owned(),
            display_name: display_name.to_owned(),
            supported_reasoning_efforts: vec!["high".to_owned()],
            default_reasoning_effort: Some("high".to_owned()),
        };
        let catalog = map_provider_catalog(ProviderListResponse {
            default_model: "deepseek/deepseek-v4-pro".to_owned(),
            model_providers: vec![
                catalyst_protocol::ModelProviderSnapshot {
                    id: "openai".to_owned(),
                    display_name: "OpenAI".to_owned(),
                    selectable: true,
                    credential_status: CredentialStatus::Managed,
                    models: vec![
                        model(crate::PPT_PRO_MODEL_ID, "GPT-5.6 Sol"),
                        model("openai/gpt-5.6-terra", "GPT-5.6 Terra"),
                        model("openai/gpt-5.6-luna", "GPT-5.6 Luna"),
                    ],
                },
                catalyst_protocol::ModelProviderSnapshot {
                    id: "deepseek".to_owned(),
                    display_name: "DeepSeek".to_owned(),
                    selectable: true,
                    credential_status: CredentialStatus::Managed,
                    models: vec![model("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro")],
                },
            ],
            search_services: Vec::new(),
        });

        let openai = catalog
            .model_providers
            .iter()
            .find(|provider| provider.id == "openai")
            .unwrap();
        assert_eq!(openai.models.len(), 1);
        assert_eq!(openai.models[0].id, crate::PPT_PRO_MODEL_ID);
        assert_eq!(openai.models[0].display_name, "PPT Pro");
        assert!(openai.models[0].reserved);
        assert_eq!(catalog.model_providers[1].models.len(), 1);
    }

    #[test]
    fn default_auto_compact_limit_matches_native_ninety_percent_rule() {
        assert_eq!(default_auto_compact_limit(1_000_000), 900_000);
        assert_eq!(default_auto_compact_limit(262_144), 235_929);
    }
}
