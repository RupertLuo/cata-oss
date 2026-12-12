use std::path::PathBuf;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use catalyst_codex_runtime_client::ClientError;
use catalyst_codex_runtime_client::CodexRuntimeCommand;
use catalyst_codex_runtime_client::CodexRuntimeProcess;
use catalyst_codex_runtime_client::CodexRuntimeSession;
use catalyst_codex_runtime_client::SessionConfig;
use catalyst_codex_runtime_client::SessionError;
use catalyst_projections::ItemKind;
use catalyst_projections::TurnState;
use catalyst_protocol::AccountAccessState;
use catalyst_protocol::CapabilityPackageKind;
use catalyst_protocol::CatalystTurnStartParams;
use catalyst_protocol::SkillReferenceSnapshot;
use serde::Serialize;
use thiserror::Error;

use crate::ApprovalDecision;
use crate::CodexConversationRuntime;
use crate::ElicitationDecision;
use crate::InteractionKind;
use crate::InteractionResponse;
use crate::PermissionDecision;
use crate::RuntimeError;
use crate::RuntimeState;
use crate::UserInputAnswers;
use crate::current_architecture;
use crate::current_platform;

const TURN_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSmokeReport {
    status: &'static str,
    thread_id: String,
    turn_id: String,
    expected_skill_visible: bool,
    expected_skill_selected: bool,
    agent_confirmed: bool,
    reasoning_observed: bool,
}

impl ConversationSmokeReport {
    pub fn completed(
        thread_id: impl Into<String>,
        turn_id: impl Into<String>,
        expected_skill_visible: bool,
        expected_skill_selected: bool,
        agent_confirmed: bool,
        reasoning_observed: bool,
    ) -> Self {
        Self {
            status: "completed",
            thread_id: thread_id.into(),
            turn_id: turn_id.into(),
            expected_skill_visible,
            expected_skill_selected,
            agent_confirmed,
            reasoning_observed,
        }
    }

    pub const fn expected_skill_visible(&self) -> bool {
        self.expected_skill_visible
    }

    pub const fn expected_skill_selected(&self) -> bool {
        self.expected_skill_selected
    }

    pub const fn agent_confirmed(&self) -> bool {
        self.agent_confirmed
    }

    pub const fn reasoning_observed(&self) -> bool {
        self.reasoning_observed
    }
}

pub async fn run_conversation_smoke(
    executable: PathBuf,
    expected_skill: String,
) -> Result<ConversationSmokeReport, SmokeError> {
    if expected_skill.trim().is_empty() {
        return Err(SmokeError::InvalidConfiguration);
    }
    let command = CodexRuntimeCommand::new(executable).map_err(map_client_error)?;
    run_conversation_smoke_command(command, expected_skill).await
}

pub async fn run_conversation_smoke_command(
    command: CodexRuntimeCommand,
    expected_skill: String,
) -> Result<ConversationSmokeReport, SmokeError> {
    if expected_skill.trim().is_empty() {
        return Err(SmokeError::InvalidConfiguration);
    }
    let process = CodexRuntimeProcess::spawn(command).map_err(map_client_error)?;
    let (client, events, guard) = process.connect().map_err(map_client_error)?;
    let result = async {
        let session = CodexRuntimeSession::initialize(
            client,
            SessionConfig::new(
                env!("CARGO_PKG_VERSION"),
                current_platform(),
                current_architecture(),
                vec!["nativeCodexThreads".to_string()],
            ),
        )
        .await?;
        let account = session.account_status().await?;
        if !account.authenticated || account.access != Some(AccountAccessState::Active) {
            return Err(SmokeError::AccountUnavailable);
        }
        let catalog = session.capability_catalog().await?;
        let skill = catalog
            .packages
            .into_iter()
            .find(|package| {
                package.id == expected_skill && package.kind == CapabilityPackageKind::Skill
            })
            .map(|package| SkillReferenceSnapshot {
                id: package.id,
                version: package.version,
            })
            .ok_or(SmokeError::ExpectedSkillUnavailable)?;
        let runtime = CodexConversationRuntime::new(session, events);
        run_turn(runtime, expected_skill, skill).await
    }
    .await;
    let shutdown = guard.shutdown().await.map_err(map_client_error);
    match result {
        Ok(report) => {
            shutdown?;
            Ok(report)
        }
        Err(error) => {
            let _ = shutdown;
            Err(error)
        }
    }
}

async fn run_turn(
    runtime: CodexConversationRuntime,
    expected_skill: String,
    skill: SkillReferenceSnapshot,
) -> Result<ConversationSmokeReport, SmokeError> {
    let thread = runtime.start_thread().await?;
    let thread_id = thread.id;
    let request_id = format!("smoke-{}-{}", std::process::id(), unix_nanos());
    let prompt = format!(
        "这是 Catalyst Local Backend 私有 Skill 注入兼容性测试。确认当前 Turn 已获得所选 {expected_skill} Skill 的指令后，只回复 PRIVATE_SKILL_DISCOVERY_OK；不要复述 Skill 内容，也不要执行其业务工作流。"
    );
    let mut request = CatalystTurnStartParams::plain(request_id, &thread_id, 0, prompt);
    request.explicit_skills.push(skill);
    let response = runtime.start_turn(request).await?;
    let turn_id = response.turn_id;
    let expected_skill_visible = response
        .presentation
        .visible_skills
        .iter()
        .any(|skill| skill.id == expected_skill);
    let expected_skill_selected = response
        .presentation
        .selected_skills
        .iter()
        .any(|skill| skill.id == expected_skill);
    if !expected_skill_visible || !expected_skill_selected {
        return Err(SmokeError::ExpectedSkillUnavailable);
    }

    let deadline = tokio::time::Instant::now() + TURN_TIMEOUT;
    loop {
        if runtime.state() == RuntimeState::Degraded {
            return Err(SmokeError::RuntimeUnavailable);
        }
        let pending = runtime.pending_interactions();
        if !pending.is_empty() {
            for interaction in pending {
                let response = match interaction.kind {
                    InteractionKind::CommandApproval | InteractionKind::FileApproval => {
                        InteractionResponse::Approval(ApprovalDecision::Decline)
                    }
                    InteractionKind::UserInput => InteractionResponse::UserInput(
                        UserInputAnswers::new(std::collections::BTreeMap::new()),
                    ),
                    InteractionKind::PermissionApproval => {
                        InteractionResponse::Permission(PermissionDecision::Decline)
                    }
                    InteractionKind::McpElicitation => {
                        InteractionResponse::Elicitation(ElicitationDecision::Cancel)
                    }
                };
                let _ = runtime
                    .respond_to_interaction(&interaction.id, response)
                    .await;
            }
            return Err(SmokeError::UnexpectedInteraction);
        }
        if let Some(thread) = runtime.snapshot(&thread_id)
            && let Some(turn) = thread.turns.iter().find(|turn| turn.id == turn_id)
        {
            match turn.state {
                TurnState::Completed => {
                    let agent_confirmed = turn.items.iter().any(|item| {
                        item.kind == ItemKind::AgentMessage
                            && item
                                .text
                                .as_deref()
                                .is_some_and(|text| text.contains("PRIVATE_SKILL_DISCOVERY_OK"))
                    });
                    let reasoning_observed = turn
                        .items
                        .iter()
                        .any(|item| item.kind == ItemKind::Reasoning);
                    if !agent_confirmed {
                        return Err(SmokeError::AgentDidNotConfirm);
                    }
                    if !reasoning_observed {
                        return Err(SmokeError::ReasoningNotObserved);
                    }
                    return Ok(ConversationSmokeReport::completed(
                        thread_id,
                        turn_id,
                        expected_skill_visible,
                        expected_skill_selected,
                        agent_confirmed,
                        reasoning_observed,
                    ));
                }
                TurnState::Failed | TurnState::Interrupted => {
                    return Err(SmokeError::TurnFailed);
                }
                TurnState::InProgress => {}
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(SmokeError::TurnTimedOut);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn unix_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

fn map_client_error(error: ClientError) -> SmokeError {
    match error {
        ClientError::InvalidExecutable | ClientError::InvalidPrivateSkillsRelease => {
            SmokeError::InvalidConfiguration
        }
        ClientError::Spawn | ClientError::Closed => SmokeError::RuntimeUnavailable,
        _ => SmokeError::Protocol,
    }
}

#[derive(Debug, Error)]
pub enum SmokeError {
    #[error("conversation smoke configuration is invalid")]
    InvalidConfiguration,
    #[error("Catalyst account is unavailable")]
    AccountUnavailable,
    #[error("Catalyst runtime is unavailable")]
    RuntimeUnavailable,
    #[error("Catalyst conversation protocol failed")]
    Protocol,
    #[error("expected private Skill is unavailable")]
    ExpectedSkillUnavailable,
    #[error("Agent did not confirm private Skill injection")]
    AgentDidNotConfirm,
    #[error("reasoning was not projected")]
    ReasoningNotObserved,
    #[error("conversation smoke requested an interaction")]
    UnexpectedInteraction,
    #[error("conversation turn failed")]
    TurnFailed,
    #[error("conversation turn timed out")]
    TurnTimedOut,
    #[error("conversation runtime operation failed")]
    Runtime(#[from] RuntimeError),
    #[error("conversation session failed")]
    Session(#[from] SessionError),
}

impl SmokeError {
    pub const fn exit_code(&self) -> i32 {
        match self {
            Self::InvalidConfiguration => 2,
            Self::AccountUnavailable => 3,
            Self::RuntimeUnavailable => 4,
            _ => 6,
        }
    }
}
