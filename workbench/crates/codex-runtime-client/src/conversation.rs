use catalyst_protocol::CapabilityCatalogListResponse;
use catalyst_protocol::CapabilityPrewarmParams;
use catalyst_protocol::CapabilityPrewarmResponse;
use catalyst_protocol::CatalystTurnStartParams;
use catalyst_protocol::CatalystTurnStartResponse;
use catalyst_protocol::PermissionProfileListParams;
use catalyst_protocol::PermissionProfileListResponse;
use catalyst_protocol::QuickStartListResponse;
use catalyst_protocol::ThreadArchiveParams;
use catalyst_protocol::ThreadCompactStartParams;
use catalyst_protocol::ThreadCompactStartResponse;
use catalyst_protocol::ThreadDeleteParams;
use catalyst_protocol::ThreadDisplayMetadataSnapshot;
use catalyst_protocol::ThreadForkParams;
use catalyst_protocol::ThreadForkResponse;
use catalyst_protocol::ThreadListParams;
use catalyst_protocol::ThreadListResponse;
use catalyst_protocol::ThreadMetadataListParams;
use catalyst_protocol::ThreadMetadataListResponse;
use catalyst_protocol::ThreadModelUpdateParams;
use catalyst_protocol::ThreadModelUpdateResponse;
use catalyst_protocol::ThreadPinUpdateParams;
use catalyst_protocol::ThreadPinUpdateResponse;
use catalyst_protocol::ThreadReadParams;
use catalyst_protocol::ThreadReadResponse;
use catalyst_protocol::ThreadReasoningEffortUpdateParams;
use catalyst_protocol::ThreadReasoningEffortUpdateResponse;
use catalyst_protocol::ThreadResumeParams;
use catalyst_protocol::ThreadResumeResponse;
use catalyst_protocol::ThreadRollbackParams;
use catalyst_protocol::ThreadRollbackResponse;
use catalyst_protocol::ThreadSetNameParams;
use catalyst_protocol::ThreadSettingsUpdateParams;
use catalyst_protocol::ThreadSettingsUpdateResponse;
use catalyst_protocol::ThreadSkillDefaultsReadParams;
use catalyst_protocol::ThreadSkillDefaultsSnapshot;
use catalyst_protocol::ThreadSkillDefaultsUpdateParams;
use catalyst_protocol::ThreadSnapshot;
use catalyst_protocol::ThreadStartParams;
use catalyst_protocol::ThreadStartResponse;
use catalyst_protocol::ThreadTurnsListParams;
use catalyst_protocol::ThreadTurnsPageResponse;
use catalyst_protocol::ThreadUnarchiveParams;
use catalyst_protocol::ThreadUnarchiveResponse;
use catalyst_protocol::TurnInterruptParams;
use catalyst_protocol::TurnSteerParams;
use catalyst_protocol::TurnSteerResponse;
use catalyst_protocol::{ArtifactContentResponse, ArtifactListResponse};
use catalyst_protocol::{
    AutoCompactSettingsReadParams, AutoCompactSettingsReadResponse, AutoCompactSettingsSnapshot,
    AutoCompactSettingsWriteParams, ConfigEdit, ConfigWriteResponse,
};
use catalyst_protocol::{TurnInputsListParams, TurnInputsListResponse};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::CodexRuntimeSession;
use crate::RpcId;
use crate::SessionError;

pub struct PaginatedThreadResume {
    pub thread: ThreadSnapshot,
    pub initial_turns_page: ThreadTurnsPageResponse,
}

impl CodexRuntimeSession {
    pub async fn compile_ppt_template(
        &self,
        params: catalyst_protocol::TemplateCompileParams,
    ) -> Result<catalyst_protocol::TemplateCompileResponse, SessionError> {
        let response = self
            .client
            .request_with_timeout(
                "catalyst/ppt/template/compile",
                serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?,
                std::time::Duration::from_secs(165),
            )
            .await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }
    pub async fn artifact_catalog(&self) -> Result<ArtifactListResponse, SessionError> {
        self.typed_request("catalyst/artifact/list", serde_json::json!({}))
            .await
    }

    pub async fn artifact_content(
        &self,
        artifact_id: impl Into<String>,
    ) -> Result<ArtifactContentResponse, SessionError> {
        self.typed_request(
            "catalyst/artifact/content",
            serde_json::json!({"artifactId": artifact_id.into()}),
        )
        .await
    }

    pub async fn quickstart_catalog(&self) -> Result<QuickStartListResponse, SessionError> {
        self.typed_request("catalyst/quickstarts/list", serde_json::json!({}))
            .await
    }

    pub async fn capability_catalog(&self) -> Result<CapabilityCatalogListResponse, SessionError> {
        self.typed_request("catalyst/capabilities/catalog/list", serde_json::json!({}))
            .await
    }

    pub async fn prewarm_capabilities(
        &self,
        params: CapabilityPrewarmParams,
    ) -> Result<CapabilityPrewarmResponse, SessionError> {
        self.typed_request("catalyst/capabilities/prewarm", params)
            .await
    }

    pub async fn list_permission_profiles(
        &self,
        cwd: impl Into<String>,
        cursor: Option<String>,
    ) -> Result<PermissionProfileListResponse, SessionError> {
        self.typed_request(
            "permissionProfile/list",
            PermissionProfileListParams {
                cwd: cwd.into(),
                limit: 100,
                cursor,
            },
        )
        .await
    }

    pub async fn start_thread(&self) -> Result<ThreadSnapshot, SessionError> {
        self.start_thread_with(ThreadStartParams::ephemeral()).await
    }

    pub async fn start_thread_with(
        &self,
        params: ThreadStartParams,
    ) -> Result<ThreadSnapshot, SessionError> {
        let response: ThreadStartResponse = self.typed_request("thread/start", params).await?;
        Ok(with_runtime_model(
            response.thread,
            response.model,
            response.model_provider,
        ))
    }

    pub async fn delete_thread(&self, thread_id: &str) -> Result<(), SessionError> {
        let _: Value = self
            .typed_request("thread/delete", ThreadDeleteParams::new(thread_id))
            .await?;
        Ok(())
    }

    pub async fn compact_thread(&self, thread_id: &str) -> Result<(), SessionError> {
        let _: ThreadCompactStartResponse = self
            .typed_request(
                "thread/compact/start",
                ThreadCompactStartParams::new(thread_id),
            )
            .await?;
        Ok(())
    }

    pub async fn read_auto_compact_settings(
        &self,
    ) -> Result<AutoCompactSettingsSnapshot, SessionError> {
        let response: AutoCompactSettingsReadResponse = self
            .typed_request("config/read", AutoCompactSettingsReadParams::default())
            .await?;
        Ok(response.into_snapshot())
    }

    pub async fn write_auto_compact_settings(
        &self,
        settings: AutoCompactSettingsSnapshot,
    ) -> Result<(), SessionError> {
        let response: ConfigWriteResponse = self
            .typed_request(
                "config/batchWrite",
                AutoCompactSettingsWriteParams {
                    edits: vec![
                        ConfigEdit::replace(
                            "model_auto_compact_enabled",
                            serde_json::json!(settings.enabled),
                        ),
                        ConfigEdit::replace(
                            "model_auto_compact_token_limit",
                            serde_json::json!(settings.threshold_tokens),
                        ),
                        ConfigEdit::replace(
                            "model_auto_compact_token_limit_scope",
                            serde_json::json!(settings.scope),
                        ),
                    ],
                    reload_user_config: true,
                },
            )
            .await?;
        if response.status == "ok" || response.status == "okOverridden" {
            Ok(())
        } else {
            Err(SessionError::InvalidResponse)
        }
    }

    pub async fn resume_thread(&self, thread_id: &str) -> Result<ThreadSnapshot, SessionError> {
        let response: ThreadResumeResponse = self
            .typed_request("thread/resume", ThreadResumeParams::new(thread_id))
            .await?;
        require_id(&response.thread.id, thread_id)?;
        Ok(with_runtime_model(
            response.thread,
            response.model,
            response.model_provider,
        ))
    }

    pub async fn resume_thread_paginated(
        &self,
        thread_id: &str,
        limit: u32,
    ) -> Result<PaginatedThreadResume, SessionError> {
        let response: ThreadResumeResponse = self
            .typed_request(
                "thread/resume",
                ThreadResumeParams::with_initial_turns_page(thread_id, limit),
            )
            .await?;
        require_id(&response.thread.id, thread_id)?;
        let initial_turns_page = response
            .initial_turns_page
            .ok_or(SessionError::InvalidResponse)?;
        Ok(PaginatedThreadResume {
            thread: with_runtime_model(response.thread, response.model, response.model_provider),
            initial_turns_page,
        })
    }

    pub async fn list_thread_turns(
        &self,
        thread_id: &str,
        cursor: Option<String>,
        limit: u32,
    ) -> Result<ThreadTurnsPageResponse, SessionError> {
        self.typed_request(
            "thread/turns/list",
            ThreadTurnsListParams::latest(thread_id, cursor, limit),
        )
        .await
    }

    pub async fn read_thread(&self, thread_id: &str) -> Result<ThreadSnapshot, SessionError> {
        let response: ThreadReadResponse = self
            .typed_request("thread/read", ThreadReadParams::with_turns(thread_id))
            .await?;
        require_id(&response.thread.id, thread_id)?;
        Ok(response.thread)
    }

    /// Reads persisted thread metadata without turns.
    ///
    /// The Agent Runtime answers this from its own thread index, so it neither loads the thread
    /// nor replays its history. Use it whenever only metadata is needed; `read_thread` and
    /// `resume_thread_paginated` both pay for the full history instead.
    pub async fn read_thread_metadata(
        &self,
        thread_id: &str,
    ) -> Result<ThreadSnapshot, SessionError> {
        let response: ThreadReadResponse = self
            .typed_request("thread/read", ThreadReadParams::without_turns(thread_id))
            .await?;
        require_id(&response.thread.id, thread_id)?;
        Ok(response.thread)
    }

    pub async fn read_thread_cwd(&self, thread_id: &str) -> Result<String, SessionError> {
        Ok(self.read_thread_metadata(thread_id).await?.cwd)
    }

    pub async fn set_thread_name(&self, thread_id: &str, name: &str) -> Result<(), SessionError> {
        let _: Value = self
            .typed_request("thread/name/set", ThreadSetNameParams::new(thread_id, name))
            .await?;
        Ok(())
    }

    pub async fn update_thread_model(
        &self,
        params: ThreadModelUpdateParams,
    ) -> Result<(), SessionError> {
        let _: ThreadModelUpdateResponse =
            self.typed_request("thread/settings/update", params).await?;
        Ok(())
    }

    pub async fn update_thread_reasoning_effort(
        &self,
        params: ThreadReasoningEffortUpdateParams,
    ) -> Result<(), SessionError> {
        let _: ThreadReasoningEffortUpdateResponse =
            self.typed_request("thread/settings/update", params).await?;
        Ok(())
    }

    pub async fn update_thread_settings(
        &self,
        params: ThreadSettingsUpdateParams,
    ) -> Result<(), SessionError> {
        let _: ThreadSettingsUpdateResponse =
            self.typed_request("thread/settings/update", params).await?;
        Ok(())
    }

    pub async fn list_thread_metadata(
        &self,
        thread_ids: Vec<String>,
    ) -> Result<Vec<ThreadDisplayMetadataSnapshot>, SessionError> {
        let response: ThreadMetadataListResponse = self
            .typed_request(
                "catalyst/thread-metadata/list",
                ThreadMetadataListParams::new(thread_ids),
            )
            .await?;
        Ok(response.threads)
    }

    pub async fn update_thread_pin(
        &self,
        thread_id: &str,
        pinned: bool,
    ) -> Result<ThreadDisplayMetadataSnapshot, SessionError> {
        let response: ThreadPinUpdateResponse = self
            .typed_request(
                "catalyst/thread-metadata/pin/update",
                ThreadPinUpdateParams::new(thread_id, pinned),
            )
            .await?;
        require_id(&response.thread.thread_id, thread_id)?;
        Ok(response.thread)
    }

    pub async fn archive_thread(&self, thread_id: &str) -> Result<(), SessionError> {
        let _: Value = self
            .typed_request("thread/archive", ThreadArchiveParams::new(thread_id))
            .await?;
        Ok(())
    }

    pub async fn unarchive_thread(&self, thread_id: &str) -> Result<ThreadSnapshot, SessionError> {
        let response: ThreadUnarchiveResponse = self
            .typed_request("thread/unarchive", ThreadUnarchiveParams::new(thread_id))
            .await?;
        require_id(&response.thread.id, thread_id)?;
        Ok(response.thread)
    }

    pub async fn fork_thread(
        &self,
        thread_id: &str,
        last_turn_id: Option<String>,
    ) -> Result<ThreadSnapshot, SessionError> {
        let response: ThreadForkResponse = self
            .typed_request(
                "thread/fork",
                ThreadForkParams::new(thread_id, last_turn_id),
            )
            .await?;
        Ok(with_runtime_model(
            response.thread,
            response.model,
            response.model_provider,
        ))
    }

    pub async fn rollback_thread(
        &self,
        thread_id: &str,
        num_turns: u32,
    ) -> Result<ThreadSnapshot, SessionError> {
        let params = ThreadRollbackParams::new(thread_id, num_turns)
            .map_err(|_| SessionError::InvalidResponse)?;
        let response: ThreadRollbackResponse =
            self.typed_request("thread/rollback", params).await?;
        require_id(&response.thread.id, thread_id)?;
        Ok(response.thread)
    }

    pub async fn list_threads(
        &self,
        params: ThreadListParams,
    ) -> Result<ThreadListResponse, SessionError> {
        self.typed_request("thread/list", params).await
    }

    pub async fn read_thread_skill_defaults(
        &self,
        thread_id: &str,
    ) -> Result<ThreadSkillDefaultsSnapshot, SessionError> {
        let response: ThreadSkillDefaultsSnapshot = self
            .typed_request(
                "catalyst/skills/thread/defaults/read",
                ThreadSkillDefaultsReadParams::new(thread_id),
            )
            .await?;
        require_id(&response.thread_id, thread_id)?;
        Ok(response)
    }

    pub async fn update_thread_skill_defaults(
        &self,
        params: ThreadSkillDefaultsUpdateParams,
    ) -> Result<ThreadSkillDefaultsSnapshot, SessionError> {
        let thread_id = params.thread_id.clone();
        let response: ThreadSkillDefaultsSnapshot = self
            .typed_request("catalyst/skills/thread/defaults/update", params)
            .await?;
        require_id(&response.thread_id, &thread_id)?;
        Ok(response)
    }

    pub async fn start_turn(
        &self,
        params: CatalystTurnStartParams,
    ) -> Result<CatalystTurnStartResponse, SessionError> {
        let thread_id = params.thread_id.clone();
        let client_request_id = params.client_request_id.clone();
        let response: CatalystTurnStartResponse =
            self.typed_request("catalyst/turn/start", params).await?;
        require_id(&response.client_request_id, &client_request_id)?;
        require_id(&response.thread_id, &thread_id)?;
        require_id(&response.presentation.turn_id, &response.turn_id)?;
        require_id(&response.input.client_request_id, &client_request_id)?;
        require_id(&response.input.thread_id, &thread_id)?;
        require_id(&response.input.turn_id, &response.turn_id)?;
        Ok(response)
    }

    pub async fn list_turn_inputs(
        &self,
        thread_id: &str,
        turn_ids: Vec<String>,
    ) -> Result<TurnInputsListResponse, SessionError> {
        self.typed_request(
            "catalyst/turn-inputs/list",
            TurnInputsListParams {
                thread_id: thread_id.to_string(),
                turn_ids,
            },
        )
        .await
    }

    pub async fn steer_turn(
        &self,
        thread_id: &str,
        expected_turn_id: &str,
        prompt: &str,
    ) -> Result<TurnSteerResponse, SessionError> {
        let response: TurnSteerResponse = self
            .typed_request(
                "turn/steer",
                TurnSteerParams::text(thread_id, expected_turn_id, prompt),
            )
            .await?;
        require_id(&response.turn_id, expected_turn_id)?;
        Ok(response)
    }

    pub async fn start_automation_thread(
        &self,
        params: catalyst_protocol::AutomationThreadStartParams,
    ) -> Result<catalyst_protocol::AutomationThreadStartResponse, SessionError> {
        let client_request_id = params.client_request_id.clone();
        let response: catalyst_protocol::AutomationThreadStartResponse = self
            .typed_request("catalyst/automation/thread/start", params)
            .await?;
        require_id(&response.client_request_id, &client_request_id)?;
        Ok(response)
    }

    pub async fn interrupt_turn(&self, thread_id: &str, turn_id: &str) -> Result<(), SessionError> {
        let _: Value = self
            .typed_request(
                "turn/interrupt",
                TurnInterruptParams {
                    thread_id: thread_id.to_string(),
                    turn_id: turn_id.to_string(),
                },
            )
            .await?;
        Ok(())
    }

    pub async fn respond_server_request(
        &self,
        id: RpcId,
        result: Value,
    ) -> Result<(), SessionError> {
        self.client.respond(id, result).await.map_err(Into::into)
    }

    pub async fn reject_server_request(
        &self,
        id: RpcId,
        code: i64,
        message: &'static str,
        data: Option<Value>,
    ) -> Result<(), SessionError> {
        self.client
            .respond_error(id, code, message, data)
            .await
            .map_err(Into::into)
    }

    pub fn abandon_server_request(&self, id: &RpcId) {
        self.client.abandon_server_request(id);
    }

    pub(crate) async fn typed_request<P, R>(
        &self,
        method: &str,
        params: P,
    ) -> Result<R, SessionError>
    where
        P: Serialize,
        R: DeserializeOwned,
    {
        let params = serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?;
        let response = self.client.request(method, params).await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }
}

fn with_runtime_model(
    mut thread: ThreadSnapshot,
    model: String,
    model_provider: String,
) -> ThreadSnapshot {
    thread.model = Some(model);
    thread.model_provider = model_provider;
    thread
}

pub(crate) fn require_id(actual: &str, expected: &str) -> Result<(), SessionError> {
    if actual == expected {
        Ok(())
    } else {
        Err(SessionError::InvalidResponse)
    }
}
