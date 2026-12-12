use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{parse_params, serialize};
use crate::application::turns::{
    ExternalCapabilitySelection, SkillSelection, TurnSubmissionCommand, TurnSubmissionError,
    TurnSubmissionService,
};
use crate::infrastructure::codex::turn_gateway::CodexTurnGateway;
use catalyst_app_server_protocol::{
    CATALYST_TURN_START_METHOD, CatalystTurnStartParams, CatalystTurnStartResponse,
    TurnAttachmentEntryKindSnapshot, TurnAttachmentKindSnapshot, TurnAttachmentSnapshot,
    TurnInputSnapshot,
};
use catalyst_desktop_core::application::prompt_assembly::PromptBlock;
use catalyst_desktop_core::application::turn_preflight::TurnPreflightError;
use catalyst_desktop_core::application::turn_preflight::{
    AcceptedTurn, TurnInputAttachment, TurnInputAttachmentEntryKind, TurnInputAttachmentKind,
};
use catalyst_runtime::credential_coordination::ManagedCredentialCoordinator;
use catalyst_runtime::private_skill_session::PrivateSkillSessionManager;
use codex_app_server::AppServerRpcContext;
use std::sync::Arc;

const METHODS: &[&str] = &[CATALYST_TURN_START_METHOD];

pub(crate) struct TurnController {
    submissions: TurnSubmissionService,
    _session_manager: Arc<PrivateSkillSessionManager>,
    _credential_coordinator: ManagedCredentialCoordinator,
    plugin_catalog: crate::infrastructure::codex::plugin_catalog_gateway::SharedPluginCatalog,
}

impl std::fmt::Debug for TurnController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TurnController")
            .finish_non_exhaustive()
    }
}

impl TurnController {
    pub(crate) fn new(
        submissions: TurnSubmissionService,
        session_manager: Arc<PrivateSkillSessionManager>,
        credential_coordinator: ManagedCredentialCoordinator,
        plugin_catalog: crate::infrastructure::codex::plugin_catalog_gateway::SharedPluginCatalog,
    ) -> Self {
        Self {
            submissions,
            _session_manager: session_manager,
            _credential_coordinator: credential_coordinator,
            plugin_catalog,
        }
    }

    pub(super) async fn start_request(
        &self,
        context: &AppServerRpcContext,
        request: CatalystTurnStartParams,
        contributed_blocks: Vec<PromptBlock>,
    ) -> Result<CatalystTurnStartResponse, codex_app_server_protocol::JSONRPCErrorError> {
        let plugin_descriptors =
            crate::infrastructure::codex::plugin_catalog_gateway::policy_descriptors(
                context,
                &self.plugin_catalog,
            )
            .await?;
        let accepted = self
            .submissions
            .start(
                command(request),
                contributed_blocks,
                plugin_descriptors,
                CodexTurnGateway::new(context),
            )
            .await
            .map_err(submission_error)?;
        Ok(response(accepted))
    }
}

impl CatalystRpcHandler for TurnController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        context: &'a AppServerRpcContext,
        _method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            let request: CatalystTurnStartParams = parse_params(params)?;
            serialize(self.start_request(context, request, Vec::new()).await?)
        })
    }
}

fn command(request: CatalystTurnStartParams) -> TurnSubmissionCommand {
    TurnSubmissionCommand {
        client_request_id: request.client_request_id,
        thread_id: request.thread_id,
        placement_revision: request.placement_revision,
        prompt: request.prompt,
        attachments: request
            .attachments
            .into_iter()
            .map(input_attachment)
            .collect(),
        explicit_skills: request
            .explicit_skills
            .into_iter()
            .map(|skill| SkillSelection {
                id: skill.id,
                version: skill.version,
            })
            .collect(),
        external_capabilities: request
            .external_capabilities
            .into_iter()
            .map(|root| ExternalCapabilitySelection {
                plugin_id: root.plugin_id,
                version: root.version,
                capability_root_id: root.capability_root_id,
            })
            .collect(),
    }
}

fn input_attachment(attachment: TurnAttachmentSnapshot) -> TurnInputAttachment {
    TurnInputAttachment {
        name: attachment.name,
        path: attachment.path,
        kind: match attachment.kind {
            TurnAttachmentKindSnapshot::File => TurnInputAttachmentKind::File,
            TurnAttachmentKindSnapshot::Image => TurnInputAttachmentKind::Image,
        },
        entry_kind: match attachment.entry_kind {
            TurnAttachmentEntryKindSnapshot::File => TurnInputAttachmentEntryKind::File,
            TurnAttachmentEntryKindSnapshot::Directory => TurnInputAttachmentEntryKind::Directory,
        },
        files: attachment.files.into_iter().map(input_attachment).collect(),
    }
}

fn submission_error(error: TurnSubmissionError) -> codex_app_server_protocol::JSONRPCErrorError {
    match error {
        TurnSubmissionError::Preflight(error) => turn_error(error),
        TurnSubmissionError::PluginGrantFreeze => plugin_freeze_error(),
    }
}

fn response(accepted: AcceptedTurn) -> CatalystTurnStartResponse {
    let presentation = super::turn_presentation_controller::accepted_snapshot(
        accepted.turn_id.clone(),
        accepted.presentation,
    );
    CatalystTurnStartResponse {
        client_request_id: accepted.client_request_id,
        thread_id: accepted.thread_id.as_str().to_string(),
        turn_id: accepted.turn_id,
        presentation,
        input: map_input_snapshot(accepted.input),
    }
}

pub(super) fn map_input_snapshot(
    input: catalyst_desktop_core::application::turn_preflight::TurnInputSnapshot,
) -> TurnInputSnapshot {
    TurnInputSnapshot {
        client_request_id: input.client_request_id,
        thread_id: input.thread_id.as_str().to_string(),
        turn_id: input.turn_id,
        attachments: input
            .attachments
            .into_iter()
            .map(map_input_attachment_snapshot)
            .collect(),
    }
}

fn map_input_attachment_snapshot(attachment: TurnInputAttachment) -> TurnAttachmentSnapshot {
    TurnAttachmentSnapshot {
        name: attachment.name,
        path: attachment.path,
        kind: match attachment.kind {
            TurnInputAttachmentKind::File => TurnAttachmentKindSnapshot::File,
            TurnInputAttachmentKind::Image => TurnAttachmentKindSnapshot::Image,
        },
        entry_kind: match attachment.entry_kind {
            TurnInputAttachmentEntryKind::File => TurnAttachmentEntryKindSnapshot::File,
            TurnInputAttachmentEntryKind::Directory => TurnAttachmentEntryKindSnapshot::Directory,
        },
        files: attachment
            .files
            .into_iter()
            .map(map_input_attachment_snapshot)
            .collect(),
    }
}

fn plugin_freeze_error() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Accepted Plugin grants could not be frozen.".to_string(),
        data: Some(serde_json::json!({
            "code": "plugin_grant_freeze_failed",
            "action": "Retry the same client request id."
        })),
    }
}

fn turn_error(error: TurnPreflightError) -> codex_app_server_protocol::JSONRPCErrorError {
    let action = if error == TurnPreflightError::NativeTurnUnavailable {
        "Check the original thread and its results before taking further action. Do not submit a new request to repeat an operation whose outcome is unknown."
    } else {
        "Fix the preflight error and retry the same request."
    };
    let code = match error {
        TurnPreflightError::PlacementInvalid => "turn_placement_invalid",
        TurnPreflightError::AttachmentsInvalid => "turn_attachments_invalid",
        TurnPreflightError::SkillsUnavailable => "turn_skills_unavailable",
        TurnPreflightError::ExpertProfileUnavailable => "expert_profile_unavailable",
        TurnPreflightError::ExpertManifestInvalid => "expert_manifest_invalid",
        TurnPreflightError::ExpertSkillUnavailable => "expert_skill_unavailable",
        TurnPreflightError::SkillOutsideExpertPool => "skill_outside_expert_pool",
        TurnPreflightError::PrivateSkillAuthorizationUnavailable => {
            "private_skill_authorization_unavailable"
        }
        TurnPreflightError::PrivateSkillResourceUnavailable => "private_skill_resource_unavailable",
        TurnPreflightError::MetadataUnavailable => "turn_metadata_unavailable",
        TurnPreflightError::NativeTurnUnavailable => "native_turn_unavailable",
    };
    let mut data = serde_json::json!({"code": code, "action": action});
    if error == TurnPreflightError::NativeTurnUnavailable {
        data["outcome"] = serde_json::json!("unknown");
    }
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: error.to_string(),
        data: Some(data),
    }
}

#[cfg(test)]
mod tests {
    use super::{TurnPreflightError, turn_error};
    #[test]
    fn unknown_native_acceptance_preserves_code_without_advising_resubmission() {
        let rpc = turn_error(TurnPreflightError::NativeTurnUnavailable);
        assert_eq!(rpc.code, -32000);
        assert!(rpc.message.contains("unknown"));
        let data = rpc.data.unwrap();
        assert_eq!(data["code"], "native_turn_unavailable");
        assert_eq!(data["outcome"], "unknown");
        assert!(
            data["action"]
                .as_str()
                .unwrap()
                .contains("Do not submit a new request")
        );
    }
    #[test]
    fn preflight_errors_keep_stable_user_facing_codes() {
        for (error, expected) in [
            (
                TurnPreflightError::ExpertProfileUnavailable,
                "expert_profile_unavailable",
            ),
            (
                TurnPreflightError::ExpertManifestInvalid,
                "expert_manifest_invalid",
            ),
            (
                TurnPreflightError::ExpertSkillUnavailable,
                "expert_skill_unavailable",
            ),
            (
                TurnPreflightError::SkillOutsideExpertPool,
                "skill_outside_expert_pool",
            ),
            (
                TurnPreflightError::PrivateSkillAuthorizationUnavailable,
                "private_skill_authorization_unavailable",
            ),
            (
                TurnPreflightError::PrivateSkillResourceUnavailable,
                "private_skill_resource_unavailable",
            ),
        ] {
            let rpc = turn_error(error);
            assert_eq!(rpc.data.unwrap()["code"], expected);
        }
    }
}
