use std::sync::Arc;

use super::artifact_controller::ArtifactController;
use super::capability_controller::CapabilityController;
use super::migration_controller::MigrationController;
use super::plugin_controller::PluginController;
use super::quickstart_controller::QuickStartController;
use super::router::CatalystRpcHandler;
use super::schedule_controller::ScheduleController;
use super::skill_defaults_controller::SkillDefaultsController;
use super::turn_input_controller::TurnInputController;
use super::turn_presentation_controller::TurnPresentationController;

pub(crate) struct ProductFeatureHandlers {
    pub(crate) artifacts: ArtifactController,
    pub(crate) capabilities: CapabilityController,
    pub(crate) migration: MigrationController,
    pub(crate) plugins: PluginController,
    pub(crate) quickstarts: QuickStartController,
    pub(crate) schedules: ScheduleController,
    pub(crate) analysis: super::analysis_controller::AnalysisController,
    pub(crate) skill_defaults: SkillDefaultsController,
    pub(crate) turn_presentations: TurnPresentationController,
    pub(crate) turn_inputs: TurnInputController,
    pub(crate) turns: Arc<dyn CatalystRpcHandler>,
    pub(crate) updates: Arc<dyn CatalystRpcHandler>,
    pub(crate) usage: Arc<dyn CatalystRpcHandler>,
}
