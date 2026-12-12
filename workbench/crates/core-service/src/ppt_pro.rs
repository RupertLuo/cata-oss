// Boundary: Workbench Local Backend PPT Pro orchestration; validates and materializes domain input, then
// delegates conversations and turns to the native Agent Runtime runtime.

use std::{io::Read as _, sync::Arc, time::Duration};

use catalyst_local_api::ppt_pro::{
    PptProApiError, PptProCapabilityReason, PptProCapabilityResource,
    PptProConversationStartRequest, PptProConversationStartResource, PptProFileResource,
    PptProFuture, PptProPort, PptProStartRequest, PptProTemplateImportRequest,
    PptProTemplatePreviewResource, PptProTemplateRenameRequest, PptProTemplateResource,
};
use catalyst_local_api::{
    ApiCommand, ApiCommandError, ApiCommandPort, ApiCommandResult, ApprovalPolicyResource,
    ApprovalsReviewerResource, ExpectedAccountAuthority, ExternalCapabilityResource,
    PlacementTargetResource, ReasoningEffortResource, SandboxModeResource, SkillReferenceResource,
    ThreadStartRequest, TurnStartRequest,
};
use catalyst_ppt_pro::{
    FRAME_PACK_COMPILER_VERSION, ImportedFile, PptMaterializationContext, PptProError,
    PptProInputSources, PptProStore, ResolvedPptProFile, StoredTemplate,
    TemplateCompilationFailureReason, TemplateCompilationStage, TemplateStatus,
    ValidatedPptProIntake, materialize_inputs_for_owner, validate_resolved_intake_files,
};
use catalyst_projections::ThreadView;
use catalyst_protocol::{CapabilityPrewarmParams, SkillReferenceSnapshot};
use sha2::Digest as _;

use crate::LocalBackendCommandPort;

#[path = "ppt_pro_chat.rs"]
mod chat;

pub const PPT_PRO_THREAD_SOURCE: &str = "catalyst:ppt-pro";
pub const PPT_PRO_TEMPLATE_COMPILE_THREAD_SOURCE: &str =
    "catalyst:internal:ppt-pro-template-compile";
pub const PPT_PRO_MODEL_PROVIDER: &str = "catalyst";
pub const PPT_PRO_MODEL_ID: &str = "deepseek/deepseek-v4-pro";
pub const PPT_PRO_DEFAULT_MODEL_ID: &str = "deepseek/deepseek-flash";

pub(crate) fn is_ppt_pro_model(model: &str) -> bool {
    matches!(model, PPT_PRO_DEFAULT_MODEL_ID | PPT_PRO_MODEL_ID)
}

pub(crate) fn validate_ppt_pro_reasoning(
    effort: ReasoningEffortResource,
) -> Result<(), ApiCommandError> {
    if matches!(
        effort,
        ReasoningEffortResource::High | ReasoningEffortResource::Max
    ) {
        Ok(())
    } else {
        Err(ppt_pro_model_invalid())
    }
}
pub const PPT_PRO_SKILL_ID: &str = "catalyst-ppt-pro";
pub const PPT_PRO_SKILL_VERSION: &str = "1.0.1";

const PPT_PRO_APPROVAL_POLICY: ApprovalPolicyResource = ApprovalPolicyResource::Never;
const PPT_PRO_APPROVALS_REVIEWER: ApprovalsReviewerResource = ApprovalsReviewerResource::User;
const PPT_PRO_SANDBOX: SandboxModeResource = SandboxModeResource::DangerFullAccess;
const PPT_PRO_REASONING_EFFORT: ReasoningEffortResource = ReasoningEffortResource::High;
const PPT_PRO_IMPORT_RECONCILIATION_AGE: Duration = Duration::from_secs(10 * 60);
const MAX_TEMPLATE_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;

impl LocalBackendCommandPort {
    async fn capture_ppt_pro_store(
        &self,
        expected: &ExpectedAccountAuthority,
    ) -> Result<Arc<PptProStore>, PptProApiError> {
        let _authority = self
            .lock_expected_account_authority(expected)
            .await
            .map_err(|error| {
                if error.code == "account_changed" {
                    PptProApiError::AccountChanged
                } else {
                    PptProApiError::Unavailable
                }
            })?;
        self.current_ppt_pro_store()
            .ok_or(PptProApiError::Unavailable)
    }

    async fn list_ppt_pro_templates(&self) -> Result<Vec<PptProTemplateResource>, PptProApiError> {
        let store = self
            .current_ppt_pro_store()
            .ok_or(PptProApiError::Unavailable)?;
        store
            .reconcile_template_compilations()
            .await
            .map_err(map_store_error)?;
        let mut templates = Vec::new();
        for stored in store.list_templates().map_err(map_store_error)? {
            templates.push(personal_template_resource(&stored));
        }
        Ok(templates)
    }

    async fn import_ppt_pro_template(
        &self,
        store: Arc<PptProStore>,
        expected: ExpectedAccountAuthority,
        request: PptProTemplateImportRequest,
    ) -> Result<PptProTemplateResource, PptProApiError> {
        let imported = store
            .resolve_import(&request.file_id)
            .map_err(map_start_input_error)?;
        if std::path::Path::new(&imported.name)
            .extension()
            .and_then(|value| value.to_str())
            .is_none_or(|value| !value.eq_ignore_ascii_case("pptx"))
        {
            return Err(PptProApiError::SourceInvalid);
        }
        if let Some(stored) = store
            .template_by_source_sha256(&imported.sha256)
            .map_err(map_store_error)?
            .filter(|stored| {
                stored.record.status == TemplateStatus::Ready
                    && stored.record.compiler_version.as_deref()
                        == Some(FRAME_PACK_COMPILER_VERSION)
            })
        {
            store
                .remove_import(&request.file_id)
                .await
                .map_err(map_store_error)?;
            return Ok(personal_template_resource(&stored));
        }
        let staged = store
            .import_template(&imported.path, &request.display_name)
            .await
            .map_err(map_store_error)?;
        store
            .remove_import(&request.file_id)
            .await
            .map_err(map_store_error)?;
        let (staged, claimed) = store
            .claim_template_compilation(&staged.record.id)
            .await
            .map_err(map_store_error)?;
        if claimed {
            self.spawn_ppt_pro_template_compilation(store, expected, staged.clone());
        }
        Ok(personal_template_resource(&staged))
    }

    fn spawn_ppt_pro_template_compilation(
        &self,
        store: Arc<PptProStore>,
        expected: ExpectedAccountAuthority,
        template: catalyst_ppt_pro::StoredTemplate,
    ) {
        let port = self.clone();
        tokio::spawn(async move {
            let template_id = template.record.id.clone();
            let Some(generation) = template
                .record
                .compilation
                .as_ref()
                .map(|attempt| attempt.generation)
            else {
                tracing::warn!(
                    code = "ppt_pro_template_compile_claim_missing",
                    template_id,
                    "Local Backend refused to start a PPT template compiler without a durable lease"
                );
                return;
            };
            let result = port
                .compile_and_publish_ppt_pro_template(
                    Arc::clone(&store),
                    expected,
                    &template_id,
                    generation,
                    &template.source_path,
                    &template.record.display_name,
                    &template.record.source_sha256,
                )
                .await;
            if let Err((error, reason)) = result
                && let Err(status_error) = store
                    .fail_template_compilation(&template_id, generation, reason)
                    .await
            {
                tracing::warn!(
                    code = "ppt_pro_template_compile_status_failed",
                    template_id,
                    ?error,
                    ?status_error,
                    "Local Backend could not release a failed PPT template compilation claim"
                );
            }
        });
    }

    #[allow(clippy::too_many_arguments)]
    async fn compile_and_publish_ppt_pro_template(
        &self,
        store: Arc<PptProStore>,
        expected: ExpectedAccountAuthority,
        template_id: &str,
        generation: u64,
        source: &std::path::Path,
        display_name: &str,
        source_sha256: &str,
    ) -> Result<catalyst_ppt_pro::StoredTemplate, (PptProApiError, TemplateCompilationFailureReason)>
    {
        if !store
            .update_template_compilation_stage(
                template_id,
                generation,
                TemplateCompilationStage::StartingTurn,
            )
            .await
            .map_err(|error| {
                (
                    map_store_error(error),
                    TemplateCompilationFailureReason::WorkerFailed,
                )
            })?
        {
            return Err((
                PptProApiError::TemplateCompileFailed,
                TemplateCompilationFailureReason::DeadlineExceeded,
            ));
        }
        let workspace = tempfile::Builder::new()
            .prefix(".ppt-template-compile-")
            .tempdir_in(source.parent().ok_or((
                PptProApiError::TemplateCompileFailed,
                TemplateCompilationFailureReason::WorkspaceFailed,
            ))?)
            .map_err(|_| {
                (
                    PptProApiError::TemplateCompileFailed,
                    TemplateCompilationFailureReason::WorkspaceFailed,
                )
            })?;
        let output = workspace.path().join("frame-pack");
        let result = async {
            if !store
                .update_template_compilation_stage(
                    template_id,
                    generation,
                    TemplateCompilationStage::PreparingWorkspace,
                )
                .await
                .map_err(|error| {
                    (
                        map_store_error(error),
                        TemplateCompilationFailureReason::WorkerFailed,
                    )
                })?
            {
                return Err((
                    PptProApiError::TemplateCompileFailed,
                    TemplateCompilationFailureReason::DeadlineExceeded,
                ));
            }
            let skill = self
                .resolve_ppt_pro_skill()
                .await
                .map_err(|error| (error, TemplateCompilationFailureReason::WorkerFailed))?;
            // Do not hold the global transition mutex during a document process. Runtime
            // verifies this account while holding its cancellable private-skill lease.
            drop(
                self.lock_expected_account_authority(&expected)
                    .await
                    .map_err(|_| {
                        (
                            PptProApiError::AccountChanged,
                            TemplateCompilationFailureReason::WorkerFailed,
                        )
                    })?,
            );
            let response = self
                .runtime
                .compile_ppt_template(catalyst_protocol::TemplateCompileParams {
                    account_id: expected.account_id().to_owned(),
                    version: skill.version,
                    source: source.to_string_lossy().into_owned(),
                    output: output.to_string_lossy().into_owned(),
                })
                .await
                .map_err(|_| {
                    (
                        PptProApiError::TemplateCompileFailed,
                        TemplateCompilationFailureReason::WorkerFailed,
                    )
                })?;
            if !response.compiled {
                return Err((
                    PptProApiError::TemplateCompileFailed,
                    TemplateCompilationFailureReason::OutputInvalid,
                ));
            }
            let _authority = self
                .lock_expected_account_authority(&expected)
                .await
                .map_err(|_| {
                    (
                        PptProApiError::AccountChanged,
                        TemplateCompilationFailureReason::WorkerFailed,
                    )
                })?;
            if !store
                .update_template_compilation_stage(
                    template_id,
                    generation,
                    TemplateCompilationStage::Publishing,
                )
                .await
                .map_err(|error| {
                    (
                        map_store_error(error),
                        TemplateCompilationFailureReason::WorkerFailed,
                    )
                })?
            {
                return Err((
                    PptProApiError::TemplateCompileFailed,
                    TemplateCompilationFailureReason::DeadlineExceeded,
                ));
            }
            let completed = store
                .complete_template_compilation(source, &output, display_name, generation)
                .await
                .map_err(|error| {
                    (
                        map_store_error(error),
                        TemplateCompilationFailureReason::OutputInvalid,
                    )
                })?
                .ok_or((
                    PptProApiError::TemplateCompileFailed,
                    TemplateCompilationFailureReason::DeadlineExceeded,
                ))?;
            if let Some(telemetry) = &self.telemetry {
                let telemetry = Arc::clone(telemetry);
                let event = crate::telemetry::ProductTelemetryEvent::typed(
                    crate::telemetry::TelemetryModule::PptPro,
                    crate::telemetry::TelemetryAction::GenerationCompleted,
                    format!("ppt-pro-template-compiled:{}:{}", template_id, generation),
                    true,
                    None,
                    None,
                );
                tokio::spawn(async move {
                    telemetry.record(event).await;
                });
            }
            Ok(completed)
        }
        .await;
        if let Err(error) = &result {
            tracing::warn!(
                code = "ppt_pro_template_compile_failed",
                source_sha256,
                ?error,
                "PPT template background compilation failed"
            );
        }
        result
    }

    async fn recompile_ppt_pro_template(
        &self,
        store: Arc<PptProStore>,
        expected: ExpectedAccountAuthority,
        template_id: String,
    ) -> Result<PptProTemplateResource, PptProApiError> {
        let stored = store
            .list_templates()
            .map_err(map_store_error)?
            .into_iter()
            .find(|stored| stored.record.id == template_id)
            .ok_or(PptProApiError::TemplateNotFound)?;
        let (staged, claimed) = store
            .claim_template_compilation(&stored.record.id)
            .await
            .map_err(map_store_error)?;
        if claimed {
            self.spawn_ppt_pro_template_compilation(store, expected, staged.clone());
        }
        Ok(personal_template_resource(&staged))
    }

    async fn prepare_ppt_pro_inputs(
        &self,
        store: Arc<PptProStore>,
        thread_id: String,
        request: PptProStartRequest,
    ) -> Result<(String, Vec<String>), PptProApiError> {
        self.require_active()
            .map_err(|_| PptProApiError::Unavailable)?;
        // Three unrelated gates guard this call, and reporting all of them as invalid_request left
        // a production failure indistinguishable: a Thread that came back without its PPT Pro
        // identity, a Thread on the wrong model, and a form the user could still fix all read the
        // same. Only the last is the user's to act on.
        let thread = self
            .ppt_pro_thread(&thread_id)
            .await
            .map_err(|_| PptProApiError::Unavailable)?
            .ok_or(PptProApiError::ThreadInvalid)?;
        if thread.model_provider != PPT_PRO_MODEL_PROVIDER
            || !thread.model.as_deref().is_some_and(is_ppt_pro_model)
        {
            return Err(PptProApiError::ModelLocked);
        }
        let intake = request.into_input();
        // The user still sees one message; the log names the rule. The renderer validates the same
        // rules before submitting, so reaching here at all means the two disagree — and without
        // this line there is no way to learn which rule they disagree on.
        let intake = ValidatedPptProIntake::try_from(intake).map_err(|error| {
            tracing::warn!(
                code = "ppt_pro_input_invalid",
                rule = %error,
                thread_id = %thread_id,
                "PPT Pro intake rejected a form the renderer accepted"
            );
            PptProApiError::InvalidRequest
        })?;
        let (inputs, consumed_file_ids) = match &intake {
            ValidatedPptProIntake::Create {
                template,
                reference_file_ids,
                ..
            } => {
                let imported = reference_file_ids
                    .iter()
                    .map(|id| store.resolve_import(id))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(map_start_input_error)?;
                let resolved = imported
                    .iter()
                    .map(resolved_ppt_pro_file)
                    .collect::<Vec<_>>();
                validate_resolved_intake_files(None, &resolved).map_err(|error| {
                    tracing::warn!(
                        code = "ppt_pro_input_quota_invalid",
                        rule = %error,
                        thread_id = %thread_id,
                        "PPT Pro resolved intake rejected by Local Backend authority"
                    );
                    PptProApiError::InvalidRequest
                })?;
                let paths = imported
                    .iter()
                    .map(|file| file.path.clone())
                    .collect::<Vec<_>>();
                if !reference_file_ids.is_empty() {
                    store
                        .claim_imports_for_materialization(reference_file_ids, &thread_id)
                        .await
                        .map_err(map_start_input_error)?;
                }
                let inputs = match materialize_inputs_for_owner(
                    &store,
                    &PptMaterializationContext::account_thread(store.owner().clone()),
                    std::path::Path::new(&thread.cwd),
                    PptProInputSources::Create {
                        template,
                        references: &paths,
                    },
                ) {
                    Ok(inputs) => inputs,
                    Err(error) => {
                        if !reference_file_ids.is_empty() {
                            let _ = store
                                .reset_imports_available(reference_file_ids, &thread_id)
                                .await;
                        }
                        return Err(map_start_input_error(error));
                    }
                };
                (inputs, reference_file_ids.clone())
            }
            ValidatedPptProIntake::ReviseExisting {
                source_pptx_file_id,
                reference_file_ids,
                ..
            } => {
                let source = store
                    .resolve_import(source_pptx_file_id)
                    .map_err(map_start_input_error)?;
                if std::path::Path::new(&source.name)
                    .extension()
                    .and_then(|value| value.to_str())
                    .is_none_or(|value| !value.eq_ignore_ascii_case("pptx"))
                {
                    return Err(PptProApiError::SourceInvalid);
                }
                let imported = reference_file_ids
                    .iter()
                    .map(|id| store.resolve_import(id))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(map_start_input_error)?;
                let source_descriptor = resolved_ppt_pro_file(&source);
                let resolved = imported
                    .iter()
                    .map(resolved_ppt_pro_file)
                    .collect::<Vec<_>>();
                validate_resolved_intake_files(Some(&source_descriptor), &resolved).map_err(
                    |error| {
                        tracing::warn!(
                            code = "ppt_pro_input_quota_invalid",
                            rule = %error,
                            thread_id = %thread_id,
                            "PPT Pro resolved intake rejected by Local Backend authority"
                        );
                        PptProApiError::InvalidRequest
                    },
                )?;
                let paths = imported
                    .iter()
                    .map(|file| file.path.clone())
                    .collect::<Vec<_>>();
                let mut ids = vec![source_pptx_file_id.clone()];
                ids.extend(reference_file_ids.iter().cloned());
                store
                    .claim_imports_for_materialization(&ids, &thread_id)
                    .await
                    .map_err(map_start_input_error)?;
                let inputs = match materialize_inputs_for_owner(
                    &store,
                    &PptMaterializationContext::account_thread(store.owner().clone()),
                    std::path::Path::new(&thread.cwd),
                    PptProInputSources::ReviseExisting {
                        source_pptx: &source.path,
                        references: &paths,
                    },
                ) {
                    Ok(inputs) => inputs,
                    Err(error) => {
                        let _ = store.reset_imports_available(&ids, &thread_id).await;
                        return Err(map_start_input_error(error));
                    }
                };
                (inputs, ids)
            }
        };
        Ok((intake.to_visible_prompt(&inputs), consumed_file_ids))
    }

    async fn start_ppt_pro_conversation(
        &self,
        store: Arc<PptProStore>,
        expected: ExpectedAccountAuthority,
        client_request_id: String,
        request: PptProConversationStartRequest,
        origin_thread_id: Option<String>,
    ) -> Result<PptProConversationStartResource, PptProApiError> {
        self.require_active()
            .map_err(|_| PptProApiError::Unavailable)?;
        let PptProConversationStartRequest {
            intake,
            model,
            reasoning_effort,
        } = request;
        let model = model.unwrap_or_else(|| PPT_PRO_DEFAULT_MODEL_ID.to_owned());
        if !is_ppt_pro_model(&model) {
            return Err(PptProApiError::ModelLocked);
        }
        let reasoning_effort = reasoning_effort.unwrap_or(PPT_PRO_REASONING_EFFORT);
        validate_ppt_pro_reasoning(reasoning_effort).map_err(map_conversation_command_error)?;
        if let PptProStartRequest::Create {
            template: catalyst_ppt_pro::TemplateSelection::Template { template_id },
            ..
        } = &intake
        {
            store
                .ready_frame_pack_path(template_id)
                .map_err(map_start_input_error)?;
        }
        let thread = match self
            .execute_for_account_authority(
                ApiCommand::ThreadStart(ThreadStartRequest {
                    model: Some(model),
                    model_provider: Some(PPT_PRO_MODEL_PROVIDER.to_owned()),
                    initial_placement: PlacementTargetResource::Temporary,
                    approval_policy: Some(PPT_PRO_APPROVAL_POLICY),
                    approvals_reviewer: Some(PPT_PRO_APPROVALS_REVIEWER),
                    sandbox: Some(PPT_PRO_SANDBOX),
                    reasoning_effort: Some(reasoning_effort),
                    thread_source: Some(PPT_PRO_THREAD_SOURCE.to_owned()),
                    ephemeral: false,
                    skills: vec![],
                }),
                expected.clone(),
            )
            .await
            .map_err(map_conversation_command_error)?
        {
            ApiCommandResult::Thread(thread) => thread,
            _ => return Err(PptProApiError::StartFailed),
        };
        if let Some(origin) = origin_thread_id.as_deref() {
            self.inherit_task_data_sources(origin, &thread.id)
                .map_err(map_conversation_command_error)?;
            store
                .bind_conversation_job(origin, &client_request_id, &thread.id)
                .await
                .map_err(map_store_error)?;
        }
        let (prompt, consumed_file_ids) = match self
            .prepare_ppt_pro_inputs(Arc::clone(&store), thread.id.clone(), intake)
            .await
        {
            Ok(prepared) => prepared,
            Err(error) => {
                let _ = self
                    .execute_for_account_authority(
                        ApiCommand::ThreadArchive {
                            thread_id: thread.id.clone(),
                        },
                        expected.clone(),
                    )
                    .await;
                cleanup_ppt_pro_thread_inputs(&thread.cwd);
                return Err(error);
            }
        };
        let command = ApiCommand::TurnStart {
            client_request_id: client_request_id.clone(),
            thread_id: thread.id.clone(),
            request: TurnStartRequest::text(prompt),
        };
        let turn_result = if let Some(origin) = origin_thread_id.as_deref() {
            self.execute_linked_ppt_turn(
                command,
                expected.clone(),
                Arc::clone(&store),
                origin,
                &client_request_id,
            )
            .await
        } else {
            self.execute_for_account_authority(command, expected.clone())
                .await
        };
        match turn_result {
            Ok(ApiCommandResult::Turn(turn)) => {
                self.consume_ppt_pro_imports(&store, &consumed_file_ids, &thread.id)
                    .await;
                Ok(PptProConversationStartResource {
                    thread_id: turn.thread_id,
                    turn_id: turn.turn_id,
                })
            }
            Ok(_) => {
                let _ = self
                    .execute_for_account_authority(
                        ApiCommand::ThreadArchive {
                            thread_id: thread.id.clone(),
                        },
                        expected.clone(),
                    )
                    .await;
                cleanup_ppt_pro_thread_inputs(&thread.cwd);
                self.reset_ppt_pro_imports(&store, &consumed_file_ids, &thread.id)
                    .await;
                Err(PptProApiError::StartFailed)
            }
            Err(error) => {
                // A transport error after turn acceptance must not cause a second deck task. Read
                // the authoritative Thread once: an observed Turn is success; an observed empty
                // Thread is safe to archive; an unreadable Thread is preserved for Runtime resync.
                if let Ok(ApiCommandResult::Thread(authoritative)) = self
                    .execute_for_account_authority(
                        ApiCommand::ThreadRead {
                            thread_id: thread.id.clone(),
                        },
                        expected.clone(),
                    )
                    .await
                {
                    if let Some(turn) = authoritative.turns.last() {
                        self.consume_ppt_pro_imports(&store, &consumed_file_ids, &authoritative.id)
                            .await;
                        return Ok(PptProConversationStartResource {
                            thread_id: authoritative.id,
                            turn_id: turn.id.clone(),
                        });
                    }
                    let _ = self
                        .execute_for_account_authority(
                            ApiCommand::ThreadArchive {
                                thread_id: thread.id.clone(),
                            },
                            expected,
                        )
                        .await;
                    cleanup_ppt_pro_thread_inputs(&authoritative.cwd);
                    self.reset_ppt_pro_imports(&store, &consumed_file_ids, &thread.id)
                        .await;
                }
                Err(map_conversation_command_error(error))
            }
        }
    }

    async fn consume_ppt_pro_imports(
        &self,
        store: &PptProStore,
        file_ids: &[String],
        thread_id: &str,
    ) {
        if let Err(error) = store
            .consume_materialized_imports(file_ids, thread_id)
            .await
        {
            tracing::warn!(
                code = "ppt_pro_import_cleanup_failed",
                %thread_id,
                %error,
                "Local Backend retained consumed PPT Pro imports for later cleanup"
            );
        }
    }

    async fn reset_ppt_pro_imports(
        &self,
        store: &PptProStore,
        file_ids: &[String],
        thread_id: &str,
    ) {
        if let Err(error) = store.reset_imports_available(file_ids, thread_id).await {
            tracing::warn!(
                code = "ppt_pro_import_reset_failed",
                %thread_id,
                %error,
                "Local Backend retained a tracked PPT Pro materialization lease for reconciliation"
            );
        }
    }

    async fn reconcile_expired_ppt_pro_imports(&self) {
        let Some(store) = self.current_ppt_pro_store() else {
            return;
        };
        let leases =
            match store.materialized_import_leases_older_than(PPT_PRO_IMPORT_RECONCILIATION_AGE) {
                Ok(leases) => leases,
                Err(error) => {
                    tracing::warn!(
                        code = "ppt_pro_import_reconciliation_scan_failed",
                        %error,
                        "Local Backend could not inspect retained PPT Pro import leases"
                    );
                    return;
                }
            };
        for lease in leases {
            match self
                .execute(ApiCommand::ThreadRead {
                    thread_id: lease.thread_id.clone(),
                })
                .await
            {
                Ok(ApiCommandResult::Thread(thread)) if !thread.turns.is_empty() => {
                    self.consume_ppt_pro_imports(&store, &lease.file_ids, &lease.thread_id)
                        .await;
                }
                Ok(ApiCommandResult::Thread(thread)) => {
                    let _ = self
                        .execute(ApiCommand::ThreadArchive {
                            thread_id: lease.thread_id.clone(),
                        })
                        .await;
                    cleanup_ppt_pro_thread_inputs(&thread.cwd);
                    self.reset_ppt_pro_imports(&store, &lease.file_ids, &lease.thread_id)
                        .await;
                }
                _ => {
                    tracing::warn!(
                        code = "ppt_pro_import_reconciliation_deferred",
                        thread_id = %lease.thread_id,
                        "Local Backend preserved a PPT Pro import lease until Runtime authority is readable"
                    );
                }
            }
        }
    }

    pub(crate) async fn resolve_ppt_pro_skill(
        &self,
    ) -> Result<SkillReferenceSnapshot, PptProApiError> {
        // The catalog is the only place the deployed version is knowable, and asking it is what
        // makes PPT Pro work outside a development tree at all. Publishing a Skill Release rewrites
        // every package version to carry the release sequence as semver build metadata — the packer
        // turns `1.0.0` into `1.0.0+release.18` — while a source-loaded development tree keeps the
        // manifest version verbatim. Prewarm matches (id, version) as exact strings, so naming
        // PPT_PRO_SKILL_VERSION here resolved in development and could not match any real release.
        let catalog = self
            .runtime
            .capability_catalog()
            .await
            .map_err(|_| PptProApiError::Unavailable)?;
        // Absent from the catalog, or present at a version this Local Backend does not accept: both mean the
        // deck Skill this session can reach is not the one the release ships, which is the
        // entitlement story rather than a service outage.
        let version = catalog
            .packages
            .into_iter()
            .find(|package| package.id == PPT_PRO_SKILL_ID)
            .map(|package| package.version)
            .ok_or(PptProApiError::SkillUnavailable)?;
        // Still pinned to the version this Local Backend was built against — build metadata is the one part
        // a release may add, and semver gives it no precedence, so ignoring only that keeps the
        // check meaningful instead of merely permissive.
        if version_without_build_metadata(&version) != PPT_PRO_SKILL_VERSION {
            return Err(PptProApiError::SkillUnavailable);
        }
        let release = SkillReferenceSnapshot {
            id: PPT_PRO_SKILL_ID.to_owned(),
            version,
        };
        // Prewarm is where a stale entitlement set actually bites: the Skill is in the catalog and
        // at an accepted version, and the session simply is not authorized for it. Reporting that
        // as "unavailable, restart Catalyst" sent people through the one remedy that cannot work,
        // because entitlements are armed per sign-in and a restart reuses the same set.
        let ready = self
            .runtime
            .prewarm_capabilities(CapabilityPrewarmParams {
                releases: vec![release.clone()],
            })
            .await
            .map_err(|_| PptProApiError::SkillUnavailable)?;
        if ready.ready.as_slice() != [release.clone()] {
            return Err(PptProApiError::SkillUnavailable);
        }
        Ok(release)
    }

    pub(crate) async fn ppt_pro_thread(
        &self,
        thread_id: &str,
    ) -> Result<Option<ThreadView>, ApiCommandError> {
        let thread = match self.runtime.snapshot(thread_id) {
            Some(thread) => thread,
            None => self
                .runtime
                .load_thread_for_guard(thread_id)
                .await
                .map_err(|_| ppt_pro_guard_failed())?,
        };
        Ok(matches!(
            thread.thread_source.as_deref(),
            Some(PPT_PRO_THREAD_SOURCE | PPT_PRO_TEMPLATE_COMPILE_THREAD_SOURCE)
        )
        .then_some(thread))
    }

    pub(crate) async fn enforce_ppt_pro_turn(
        &self,
        thread: &ThreadView,
        requested_skills: &[SkillReferenceResource],
        external_capabilities: &[ExternalCapabilityResource],
    ) -> Result<SkillReferenceSnapshot, ApiCommandError> {
        if thread.model_provider != PPT_PRO_MODEL_PROVIDER
            || !thread.model.as_deref().is_some_and(is_ppt_pro_model)
        {
            return Err(ppt_pro_model_invalid());
        }
        if !external_capabilities.is_empty() {
            return Err(ppt_pro_capability_locked());
        }
        let skill = self
            .resolve_ppt_pro_skill()
            .await
            .map_err(|_| ppt_pro_skill_unavailable())?;
        if !requested_skills.is_empty()
            && requested_skills
                != [SkillReferenceResource {
                    id: skill.id.clone(),
                    version: skill.version.clone(),
                }]
        {
            return Err(ppt_pro_skill_locked());
        }
        let defaults = self
            .runtime
            .replace_thread_skill_defaults(&thread.id, vec![skill.clone()])
            .await
            .map_err(|_| ppt_pro_skill_unavailable())?;
        if defaults.skills.as_slice() != [skill.clone()] {
            return Err(ppt_pro_skill_unavailable());
        }
        Ok(skill)
    }
}

fn resolved_ppt_pro_file(file: &ImportedFile) -> ResolvedPptProFile {
    ResolvedPptProFile {
        handle_id: file.id.clone(),
        blob_sha256: file.sha256.clone(),
        size_bytes: file.size_bytes,
    }
}

impl PptProPort for LocalBackendCommandPort {
    fn chat_operation(
        &self,
        expected: ExpectedAccountAuthority,
        request: catalyst_local_api::ppt_pro::PptProChatRequest,
    ) -> PptProFuture<'_, serde_json::Value> {
        Box::pin(self.execute_ppt_pro_chat(expected, request))
    }
    fn capability(&self) -> PptProFuture<'_, PptProCapabilityResource> {
        Box::pin(async move {
            if self.require_active().is_err() {
                return Ok(PptProCapabilityResource {
                    available: false,
                    reason: Some(PptProCapabilityReason::AccountRequired),
                });
            }
            if self.current_ppt_pro_store().is_none() {
                return Ok(PptProCapabilityResource {
                    available: false,
                    reason: Some(PptProCapabilityReason::TemplateStoreUnavailable),
                });
            }
            self.reconcile_expired_ppt_pro_imports().await;
            if self
                .require_ready_model(PPT_PRO_DEFAULT_MODEL_ID)
                .await
                .is_err()
                && self.require_ready_model(PPT_PRO_MODEL_ID).await.is_err()
            {
                return Ok(PptProCapabilityResource {
                    available: false,
                    reason: Some(PptProCapabilityReason::ModelUnavailable),
                });
            }
            if self.resolve_ppt_pro_skill().await.is_err() {
                return Ok(PptProCapabilityResource {
                    available: false,
                    reason: Some(PptProCapabilityReason::SkillUnavailable),
                });
            }
            Ok(PptProCapabilityResource {
                available: true,
                reason: None,
            })
        })
    }

    fn list_templates(&self) -> PptProFuture<'_, Vec<PptProTemplateResource>> {
        Box::pin(self.list_ppt_pro_templates())
    }

    fn read_template_preview(
        &self,
        template_id: String,
        account_id: String,
    ) -> PptProFuture<'_, PptProTemplatePreviewResource> {
        Box::pin(async move {
            self.require_active()
                .map_err(|_| PptProApiError::Unavailable)?;
            let store = self
                .current_ppt_pro_store()
                .ok_or(PptProApiError::Unavailable)?;
            if store.owner().account_id() != account_id {
                return Err(PptProApiError::TemplateNotFound);
            }
            let path = store
                .ready_frame_pack_path(&template_id)
                .map_err(map_store_error)?
                .join("frames/cover.svg");
            let file = std::fs::File::open(path).map_err(|_| PptProApiError::TemplateInvalid)?;
            let metadata = file
                .metadata()
                .map_err(|_| PptProApiError::TemplateInvalid)?;
            if !metadata.is_file() || metadata.len() > MAX_TEMPLATE_PREVIEW_BYTES {
                return Err(PptProApiError::TemplateInvalid);
            }
            let mut bytes = Vec::with_capacity(metadata.len() as usize);
            file.take(MAX_TEMPLATE_PREVIEW_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| PptProApiError::TemplateInvalid)?;
            if bytes.is_empty() || bytes.len() as u64 > MAX_TEMPLATE_PREVIEW_BYTES {
                return Err(PptProApiError::TemplateInvalid);
            }
            let svg = std::str::from_utf8(&bytes)
                .map_err(|_| PptProApiError::TemplateInvalid)?
                .trim_start()
                .to_ascii_lowercase();
            let svg_without_root_namespace = svg
                .replacen("xmlns=\"http://www.w3.org/2000/svg\"", "", 1)
                .replacen("xmlns='http://www.w3.org/2000/svg'", "", 1);
            if !svg.starts_with("<svg")
                || svg.contains("<script")
                || svg.contains("<foreignobject")
                || svg.contains("javascript:")
                || svg_without_root_namespace.contains("http://")
                || svg_without_root_namespace.contains("https://")
                || svg_without_root_namespace.contains("file:")
            {
                return Err(PptProApiError::TemplateInvalid);
            }
            Ok(PptProTemplatePreviewResource {
                bytes,
                media_type: "image/svg+xml",
            })
        })
    }

    fn import_file(
        &self,
        expected: ExpectedAccountAuthority,
        name: String,
        bytes: Vec<u8>,
    ) -> PptProFuture<'_, PptProFileResource> {
        Box::pin(async move {
            let store = self.capture_ppt_pro_store(&expected).await?;
            let imported = store
                .import_file(&name, &bytes)
                .await
                .map_err(map_start_input_error)?;
            Ok(PptProFileResource {
                id: imported.id,
                name: imported.name,
                sha256: imported.sha256,
                size_bytes: imported.size_bytes,
            })
        })
    }

    fn import_host_file(
        &self,
        expected: ExpectedAccountAuthority,
        name: String,
        path: std::path::PathBuf,
        account_id: String,
        expected_sha256: String,
        expected_size: u64,
    ) -> PptProFuture<'_, PptProFileResource> {
        Box::pin(async move {
            let store = self.capture_ppt_pro_store(&expected).await?;
            if store.owner().account_id() != account_id {
                return Err(PptProApiError::AccountChanged);
            }
            let bytes = tokio::task::spawn_blocking(move || {
                let metadata =
                    std::fs::symlink_metadata(&path).map_err(|_| PptProApiError::SourceNotLocal)?;
                if !path.is_absolute()
                    || metadata.file_type().is_symlink()
                    || !metadata.is_file()
                    || metadata.len() != expected_size
                    || expected_size == 0
                    || expected_size > 100 * 1024 * 1024
                {
                    return Err(PptProApiError::SourceInvalid);
                }
                let file =
                    std::fs::File::open(&path).map_err(|_| PptProApiError::SourceNotLocal)?;
                let opened = file
                    .metadata()
                    .map_err(|_| PptProApiError::SourceNotLocal)?;
                if !opened.is_file() || opened.len() != expected_size {
                    return Err(PptProApiError::SourceInvalid);
                }
                let mut bytes = Vec::with_capacity(expected_size as usize);
                file.take(expected_size + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| PptProApiError::SourceNotLocal)?;
                if bytes.len() as u64 != expected_size
                    || format!("{:x}", sha2::Sha256::digest(&bytes)) != expected_sha256
                {
                    return Err(PptProApiError::SourceInvalid);
                }
                Ok(bytes)
            })
            .await
            .map_err(|_| PptProApiError::SourceNotLocal)??;
            let imported = store
                .import_file(&name, &bytes)
                .await
                .map_err(map_start_input_error)?;
            Ok(PptProFileResource {
                id: imported.id,
                name: imported.name,
                sha256: imported.sha256,
                size_bytes: imported.size_bytes,
            })
        })
    }

    fn remove_file(
        &self,
        expected: ExpectedAccountAuthority,
        file_id: String,
    ) -> PptProFuture<'_, ()> {
        Box::pin(async move {
            self.capture_ppt_pro_store(&expected)
                .await?
                .remove_import(&file_id)
                .await
                .map_err(map_store_error)
        })
    }

    fn import_template(
        &self,
        expected: ExpectedAccountAuthority,
        request: PptProTemplateImportRequest,
    ) -> PptProFuture<'_, PptProTemplateResource> {
        Box::pin(async move {
            let store = self.capture_ppt_pro_store(&expected).await?;
            self.import_ppt_pro_template(store, expected, request).await
        })
    }

    fn remove_template(
        &self,
        expected: ExpectedAccountAuthority,
        template_id: String,
    ) -> PptProFuture<'_, ()> {
        Box::pin(async move {
            self.capture_ppt_pro_store(&expected)
                .await?
                .remove_template(&template_id)
                .await
                .map_err(map_store_error)
        })
    }

    fn rename_template(
        &self,
        expected: ExpectedAccountAuthority,
        template_id: String,
        request: PptProTemplateRenameRequest,
    ) -> PptProFuture<'_, PptProTemplateResource> {
        Box::pin(async move {
            let stored = self
                .capture_ppt_pro_store(&expected)
                .await?
                .rename_template(&template_id, &request.display_name)
                .await
                .map_err(map_store_error)?;
            Ok(personal_template_resource(&stored))
        })
    }

    fn recompile_template(
        &self,
        expected: ExpectedAccountAuthority,
        template_id: String,
    ) -> PptProFuture<'_, PptProTemplateResource> {
        Box::pin(async move {
            let store = self.capture_ppt_pro_store(&expected).await?;
            self.recompile_ppt_pro_template(store, expected, template_id)
                .await
        })
    }

    fn start_conversation(
        &self,
        expected: ExpectedAccountAuthority,
        client_request_id: String,
        request: PptProConversationStartRequest,
    ) -> PptProFuture<'_, PptProConversationStartResource> {
        Box::pin(async move {
            let store = self.capture_ppt_pro_store(&expected).await?;
            self.start_ppt_pro_conversation(store, expected, client_request_id, request, None)
                .await
        })
    }
}

fn personal_template_resource(stored: &StoredTemplate) -> PptProTemplateResource {
    let record = &stored.record;
    PptProTemplateResource {
        id: record.id.clone(),
        kind: record.kind.clone(),
        display_name: record.display_name.clone(),
        source_sha256: record.source_sha256.clone(),
        size_bytes: record.size_bytes,
        preview_base64: None,
        preview_media_type: None,
        created_at: record.created_at.clone(),
        status: record.status,
        compiler_version: record.compiler_version.clone(),
        available_roles: record.available_roles.clone(),
        compiled_at: record.compiled_at.clone(),
    }
}

fn cleanup_ppt_pro_thread_inputs(cwd: &str) {
    let cwd = std::path::Path::new(cwd);
    let inputs = cwd.join("ppt-pro-inputs");
    let result = match std::fs::symlink_metadata(&inputs) {
        Ok(metadata) if metadata.file_type().is_symlink() || metadata.is_file() => {
            std::fs::remove_file(&inputs)
        }
        Ok(metadata) if metadata.is_dir() => {
            let canonical_cwd = std::fs::canonicalize(cwd);
            let canonical_inputs = std::fs::canonicalize(&inputs);
            match (canonical_cwd, canonical_inputs) {
                (Ok(canonical_cwd), Ok(canonical_inputs))
                    if canonical_inputs.parent() == Some(canonical_cwd.as_path()) =>
                {
                    std::fs::remove_dir_all(canonical_inputs)
                }
                _ => Err(std::io::Error::other(
                    "PPT Pro input directory escaped its Thread workspace",
                )),
            }
        }
        Ok(_) => Err(std::io::Error::other(
            "PPT Pro input path has an unsupported file type",
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => Err(error),
    };
    if let Err(error) = result {
        tracing::warn!(
            code = "ppt_pro_thread_input_cleanup_failed",
            path = %inputs.display(),
            %error,
            "Local Backend retained a PPT Pro Thread input workspace for diagnostic cleanup"
        );
    }
}

/// Drops semver build metadata (everything from the first `+`), which is where a Skill Release
/// records its sequence and which semver excludes from version precedence.
fn version_without_build_metadata(version: &str) -> &str {
    version.split_once('+').map_or(version, |(base, _)| base)
}

fn map_store_error(error: PptProError) -> PptProApiError {
    match error {
        PptProError::UnsupportedReference => PptProApiError::ReferenceUnsupported,
        PptProError::ConversationRequestConflict => PptProApiError::RequestConflict,
        PptProError::InvalidSource => PptProApiError::InvalidRequest,
        PptProError::SourceNotLocal => PptProApiError::SourceNotLocal,
        PptProError::TemplateNotFound => PptProApiError::TemplateNotFound,
        PptProError::TemplateNeedsCompile => PptProApiError::TemplateNeedsCompile,
        PptProError::FramePackInvalid => PptProApiError::TemplateInvalid,
        PptProError::CompilationFailed => PptProApiError::TemplateCompileFailed,
        PptProError::StorageFull => PptProApiError::StorageFull,
        PptProError::StorageUnavailable
        | PptProError::InputCopyFailed
        | PptProError::SchemaTooNew
        | PptProError::OwnerConflict
        | PptProError::OwnerRequired => PptProApiError::Unavailable,
    }
}

fn map_start_input_error(error: PptProError) -> PptProApiError {
    match error {
        PptProError::UnsupportedReference => PptProApiError::ReferenceUnsupported,
        PptProError::ConversationRequestConflict => PptProApiError::RequestConflict,
        PptProError::TemplateNotFound => PptProApiError::TemplateNotFound,
        PptProError::InvalidSource => PptProApiError::SourceInvalid,
        PptProError::SourceNotLocal => PptProApiError::SourceNotLocal,
        PptProError::TemplateNeedsCompile => PptProApiError::TemplateNeedsCompile,
        PptProError::FramePackInvalid => PptProApiError::TemplateInvalid,
        PptProError::CompilationFailed => PptProApiError::TemplateCompileFailed,
        PptProError::StorageFull => PptProApiError::StorageFull,
        PptProError::StorageUnavailable
        | PptProError::InputCopyFailed
        | PptProError::SchemaTooNew
        | PptProError::OwnerConflict
        | PptProError::OwnerRequired => PptProApiError::StartFailed,
    }
}

fn map_conversation_command_error(error: ApiCommandError) -> PptProApiError {
    match error.code.as_str() {
        "ppt_pro_skill_unavailable" => PptProApiError::SkillUnavailable,
        "ppt_pro_model_locked" | "ppt_pro_model_invalid" => PptProApiError::ModelLocked,
        _ => PptProApiError::StartFailed,
    }
}

#[cfg(test)]
mod input_error_tests {
    use super::map_start_input_error;
    use catalyst_local_api::ppt_pro::PptProApiError;
    use catalyst_ppt_pro::PptProError;

    #[test]
    fn start_input_errors_preserve_user_recoverable_source_causes() {
        assert_eq!(
            map_start_input_error(PptProError::InvalidSource),
            PptProApiError::SourceInvalid
        );
        assert_eq!(
            map_start_input_error(PptProError::SourceNotLocal),
            PptProApiError::SourceNotLocal
        );
    }
}

pub(crate) fn ppt_pro_model_locked() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "ppt_pro_model_locked",
        "The PPT Pro model is fixed.",
        Some("Continue the PPT Pro conversation without changing its model."),
    )
}

pub(crate) fn ppt_pro_skill_locked() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "ppt_pro_skill_locked",
        "The PPT Pro Skill is managed by Catalyst.",
        Some("Continue without adding, replacing, or removing the PPT Pro Skill."),
    )
}

pub(crate) fn ppt_pro_model_invalid() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "ppt_pro_model_invalid",
        "The PPT Pro conversation no longer has its fixed model.",
        Some("Start a new PPT Pro conversation."),
    )
}

fn ppt_pro_capability_locked() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "ppt_pro_capability_locked",
        "PPT Pro does not accept external capabilities.",
        Some("Continue with the managed PPT Pro capability."),
    )
}

pub(crate) fn ppt_pro_skill_unavailable() -> ApiCommandError {
    ApiCommandError::stable(
        503,
        "ppt_pro_skill_unavailable",
        "The current PPT Pro Skill is unavailable.",
        Some("Retry after Catalyst capabilities are ready."),
    )
}

fn ppt_pro_guard_failed() -> ApiCommandError {
    ApiCommandError::stable(
        502,
        "ppt_pro_guard_failed",
        "The conversation source could not be verified.",
        Some("Refresh the conversation and retry."),
    )
}

#[cfg(test)]
mod tests {
    use super::{PPT_PRO_SKILL_VERSION, version_without_build_metadata};

    #[test]
    fn release_scoped_versions_reduce_to_the_version_this_core_pins() {
        // What catalyst-private-skills' packer produces for release sequence 18. Comparing the raw
        // string against PPT_PRO_SKILL_VERSION is what made PPT Pro unavailable in every packaged
        // build while working from a source-loaded development tree.
        assert_eq!(
            version_without_build_metadata("1.0.1+release.18"),
            PPT_PRO_SKILL_VERSION
        );
        // A source tree carries no build metadata at all.
        assert_eq!(
            version_without_build_metadata("1.0.1"),
            PPT_PRO_SKILL_VERSION
        );
        // The packer appends rather than replaces when the manifest already had build metadata.
        assert_eq!(
            version_without_build_metadata("1.0.1+source.4.release.18"),
            PPT_PRO_SKILL_VERSION
        );
    }

    #[test]
    fn a_genuinely_different_version_is_still_rejected() {
        assert_ne!(
            version_without_build_metadata("1.1.0+release.18"),
            PPT_PRO_SKILL_VERSION
        );
        // Pre-release identifiers are precedence-bearing, so they must not be stripped.
        assert_ne!(
            version_without_build_metadata("1.0.1-rc.1+release.18"),
            PPT_PRO_SKILL_VERSION
        );
    }
}
