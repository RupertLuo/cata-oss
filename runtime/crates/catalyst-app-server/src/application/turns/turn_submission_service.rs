//! Product Turn submission owns per-thread sequencing, preflight and accepted grant freezing.
//! Readiness and native protocol adaptation stay with the host entry point.
use super::plugin_grant_policy::{evaluated_plugin_grants, turn_only_plugin_grants};
use super::ports::{TurnCapabilityRequest, TurnSubmissionPorts};
use super::preflight_adapters::{SubmissionPlacement, SubmissionRuns, SubmissionSkills};
use super::{TurnSubmissionCommand, submission_guards::ThreadSubmissionGuards};
use catalyst_desktop_core::application::ports::plugin_grant_repository::AcceptedPluginGrantRun;
use catalyst_desktop_core::application::ports::turn_gateway::TurnGateway;
use catalyst_desktop_core::application::prompt_assembly::{PromptBlock, PromptProvenance};
use catalyst_desktop_core::application::turn_preflight::{
    AcceptedTurn, TurnPreflightError, TurnPreflightPipeline, TurnPreflightRequest,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::plugins::{ExternalCapabilityGrant, PluginDescriptor};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug)]
pub(crate) enum TurnSubmissionError {
    Preflight(TurnPreflightError),
    PluginGrantFreeze,
}

impl From<TurnPreflightError> for TurnSubmissionError {
    fn from(error: TurnPreflightError) -> Self {
        Self::Preflight(error)
    }
}

pub(crate) struct TurnSubmissionService {
    ports: TurnSubmissionPorts,
    submissions: ThreadSubmissionGuards,
}

impl std::fmt::Debug for TurnSubmissionService {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TurnSubmissionService")
            .finish_non_exhaustive()
    }
}

impl TurnSubmissionService {
    pub(crate) fn new(ports: TurnSubmissionPorts) -> Self {
        Self {
            ports,
            submissions: ThreadSubmissionGuards::default(),
        }
    }

    /// Readiness and native plugin discovery finish at the host boundary before submission.
    /// The thread lock spans grant evaluation, native acceptance and grant freezing.
    pub(crate) async fn start<G: TurnGateway>(
        &self,
        request: TurnSubmissionCommand,
        contributed_blocks: Vec<PromptBlock>,
        plugin_descriptors: Vec<PluginDescriptor>,
        gateway: G,
    ) -> Result<AcceptedTurn, TurnSubmissionError> {
        let submission = self.submissions.for_thread(&request.thread_id);
        let _submission = submission.lock().await;
        let accepted_thread_id = ThreadId::new(request.thread_id.clone());
        let requested_plugin_grants = {
            let mut grants = self
                .ports
                .grants
                .read(&accepted_thread_id)
                .map_err(|_| TurnSubmissionError::PluginGrantFreeze)?
                .grants;
            grants.extend(turn_only_plugin_grants(&request.external_capabilities)?);
            grants
        };
        let accepted_plugin_grants =
            evaluated_plugin_grants(&plugin_descriptors, &requested_plugin_grants)?;
        let explicit_skill_source = if contributed_blocks
            .iter()
            .any(|block| block.provenance() == PromptProvenance::QuickStart)
        {
            catalyst_desktop_core::domain::turn_presentations::TurnPresentationSkillSource::QuickStart
        } else {
            catalyst_desktop_core::domain::turn_presentations::TurnPresentationSkillSource::Explicit
        };
        let requested_capabilities = TurnCapabilityRequest::new(
            request.explicit_skills.clone(),
            plugin_descriptors,
            requested_plugin_grants,
            explicit_skill_source,
        );
        let pipeline = TurnPreflightPipeline::new(
            SubmissionPlacement(self.ports.placement.as_ref()),
            SubmissionSkills {
                provider: self.ports.skills.as_ref(),
                requested: &requested_capabilities,
            },
            SubmissionRuns(self.ports.runs.as_ref()),
            gateway,
        );
        let accepted = pipeline
            .start(self.preflight_request(request, contributed_blocks)?)
            .await?;
        self.freeze_plugin_grants(
            &accepted.turn_id,
            accepted_thread_id,
            accepted_plugin_grants,
        )?;
        Ok(accepted)
    }

    fn freeze_plugin_grants(
        &self,
        turn_id: &str,
        thread_id: ThreadId,
        grants: Vec<ExternalCapabilityGrant>,
    ) -> Result<(), TurnSubmissionError> {
        self.ports
            .grants
            .record_accepted(&AcceptedPluginGrantRun {
                turn_id: turn_id.to_string(),
                thread_id,
                grants,
                accepted_at: unix_timestamp(),
            })
            .map_err(|_| TurnSubmissionError::PluginGrantFreeze)
    }

    fn preflight_request(
        &self,
        request: TurnSubmissionCommand,
        contributed_blocks: Vec<PromptBlock>,
    ) -> Result<
        TurnPreflightRequest,
        catalyst_desktop_core::application::turn_preflight::TurnPreflightError,
    > {
        let (input_attachments, attachments) =
            self.ports.attachments.normalize(request.attachments)?;
        Ok(TurnPreflightRequest {
            client_request_id: request.client_request_id,
            thread_id: ThreadId::new(request.thread_id),
            placement_revision: i64::from(request.placement_revision),
            visible_prompt: request.prompt,
            contributed_blocks,
            input_attachments,
            attachments,
            requested_at: unix_timestamp(),
        })
    }
}

pub(crate) fn unix_timestamp() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}
