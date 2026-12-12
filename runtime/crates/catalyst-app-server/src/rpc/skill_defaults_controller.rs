use crate::application::skills::ports::SkillReference;
use crate::application::skills::skill_defaults_service::{
    SkillDefaultsError, SkillDefaultsService,
};
use catalyst_app_server_protocol::{
    SkillReferenceSnapshot, THREAD_SKILL_DEFAULTS_READ_METHOD, THREAD_SKILL_DEFAULTS_UPDATE_METHOD,
    ThreadSkillDefaultsReadParams, ThreadSkillDefaultsSnapshotResponse,
    ThreadSkillDefaultsUpdateParams,
};
use catalyst_desktop_core::application::ports::thread_skill_defaults_repository::{
    ThreadSkillDefaultsRepositoryError, ThreadSkillDefaultsSnapshot,
};

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{parse_params, serialize};

const METHODS: &[&str] = &[
    THREAD_SKILL_DEFAULTS_READ_METHOD,
    THREAD_SKILL_DEFAULTS_UPDATE_METHOD,
];

pub(crate) struct SkillDefaultsController {
    service: SkillDefaultsService,
}
impl std::fmt::Debug for SkillDefaultsController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SkillDefaultsController")
            .finish_non_exhaustive()
    }
}
impl SkillDefaultsController {
    pub(crate) fn new(service: SkillDefaultsService) -> Self {
        Self { service }
    }
}

impl CatalystRpcHandler for SkillDefaultsController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            match method {
                THREAD_SKILL_DEFAULTS_READ_METHOD => {
                    let request: ThreadSkillDefaultsReadParams = parse_params(params)?;
                    serialize(snapshot(
                        self.service
                            .read(request.thread_id)
                            .map_err(service_error)?,
                    ))
                }
                THREAD_SKILL_DEFAULTS_UPDATE_METHOD => {
                    let request: ThreadSkillDefaultsUpdateParams = parse_params(params)?;
                    let requested = request
                        .skills
                        .into_iter()
                        .map(|skill| SkillReference {
                            id: skill.id,
                            version: skill.version,
                        })
                        .collect();
                    serialize(snapshot(
                        self.service
                            .update(request.thread_id, request.expected_revision, requested)
                            .await
                            .map_err(service_error)?,
                    ))
                }
                _ => Err(super::support::method_not_found()),
            }
        })
    }
}

fn service_error(error: SkillDefaultsError) -> codex_app_server_protocol::JSONRPCErrorError {
    match error {
        SkillDefaultsError::Catalog => catalog_error(),
        SkillDefaultsError::Authorization => authorization_error(),
        SkillDefaultsError::Repository(error) => repository_error(error),
    }
}

fn snapshot(value: ThreadSkillDefaultsSnapshot) -> ThreadSkillDefaultsSnapshotResponse {
    ThreadSkillDefaultsSnapshotResponse {
        thread_id: value.thread_id.as_str().to_string(),
        revision: value.revision,
        skills: value
            .skills
            .into_iter()
            .map(|skill| SkillReferenceSnapshot {
                id: skill.skill_id,
                version: skill.version,
            })
            .collect(),
    }
}

fn repository_error(
    error: ThreadSkillDefaultsRepositoryError,
) -> codex_app_server_protocol::JSONRPCErrorError {
    match error {
        ThreadSkillDefaultsRepositoryError::StaleRevision { current_revision } => {
            codex_app_server_protocol::JSONRPCErrorError {
                code: -32000,
                message: "Thread Skill defaults revision is stale.".into(),
                data: Some(serde_json::json!({
                    "code": "skill_defaults_revision_stale",
                    "currentRevision": current_revision,
                })),
            }
        }
        ThreadSkillDefaultsRepositoryError::Storage => storage_error(),
    }
}

fn storage_error() -> codex_app_server_protocol::JSONRPCErrorError {
    rpc_error("skill_defaults_storage_unavailable")
}

fn catalog_error() -> codex_app_server_protocol::JSONRPCErrorError {
    rpc_error("skill_default_release_unavailable")
}

fn authorization_error() -> codex_app_server_protocol::JSONRPCErrorError {
    rpc_error("private_skill_authorization_unavailable")
}

fn rpc_error(code: &'static str) -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Catalyst could not update thread Skill defaults.".into(),
        data: Some(serde_json::json!({ "code": code })),
    }
}
