use crate::application::turn_history::turn_history_service::TurnHistoryService;
use catalyst_app_server_protocol::{
    TURN_PRESENTATIONS_LIST_METHOD, TurnPresentationProfileSnapshot,
    TurnPresentationSelectedSkillSnapshot, TurnPresentationSkillSourceSnapshot,
    TurnPresentationSnapshot, TurnPresentationVisibleSkillSnapshot, TurnPresentationsListParams,
    TurnPresentationsListResponse,
};
use catalyst_desktop_core::domain::turn_presentations::{
    TurnPresentation, TurnPresentationDraft, TurnPresentationProfile, TurnPresentationSkillSource,
};
use std::sync::Arc;

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{parse_params, serialize};

const METHODS: &[&str] = &[TURN_PRESENTATIONS_LIST_METHOD];

pub(crate) struct TurnPresentationController {
    service: Arc<TurnHistoryService>,
}

impl TurnPresentationController {
    pub(crate) fn new(service: Arc<TurnHistoryService>) -> Self {
        Self { service }
    }

    fn list(&self, thread_id: String) -> Result<TurnPresentationsListResponse, ()> {
        let presentations = self
            .service
            .presentations(thread_id)?
            .into_iter()
            .map(snapshot)
            .collect();
        Ok(TurnPresentationsListResponse { presentations })
    }
}

impl std::fmt::Debug for TurnPresentationController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnPresentationController")
            .finish_non_exhaustive()
    }
}

impl CatalystRpcHandler for TurnPresentationController {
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
                TURN_PRESENTATIONS_LIST_METHOD => {
                    let params: TurnPresentationsListParams = parse_params(params)?;
                    serialize(
                        self.list(params.thread_id)
                            .map_err(|_| presentation_error())?,
                    )
                }
                _ => Err(super::support::method_not_found()),
            }
        })
    }
}

pub(crate) fn accepted_snapshot(
    turn_id: String,
    presentation: TurnPresentationDraft,
) -> TurnPresentationSnapshot {
    snapshot_parts(
        turn_id,
        presentation.profile,
        presentation.visible_skills,
        presentation.selected_skills,
    )
}

fn snapshot(presentation: TurnPresentation) -> TurnPresentationSnapshot {
    snapshot_parts(
        presentation.turn_id,
        presentation.profile,
        presentation.visible_skills,
        presentation.selected_skills,
    )
}

fn snapshot_parts(
    turn_id: String,
    profile: TurnPresentationProfile,
    visible_skills: Vec<
        catalyst_desktop_core::domain::turn_presentations::TurnPresentationVisibleSkill,
    >,
    selected_skills: Vec<
        catalyst_desktop_core::domain::turn_presentations::TurnPresentationSelectedSkill,
    >,
) -> TurnPresentationSnapshot {
    TurnPresentationSnapshot {
        turn_id,
        profile: match profile {
            TurnPresentationProfile::Default => TurnPresentationProfileSnapshot::Default,
        },
        visible_skills: visible_skills
            .into_iter()
            .map(|skill| TurnPresentationVisibleSkillSnapshot {
                id: skill.id,
                version: skill.version,
                display_name: skill.display_name,
            })
            .collect(),
        selected_skills: selected_skills
            .into_iter()
            .map(|skill| TurnPresentationSelectedSkillSnapshot {
                id: skill.id,
                version: skill.version,
                display_name: skill.display_name,
                source: match skill.source {
                    TurnPresentationSkillSource::Explicit => {
                        TurnPresentationSkillSourceSnapshot::Explicit
                    }
                    TurnPresentationSkillSource::QuickStart => {
                        TurnPresentationSkillSourceSnapshot::QuickStart
                    }
                    TurnPresentationSkillSource::Legacy => {
                        TurnPresentationSkillSourceSnapshot::Legacy
                    }
                },
            })
            .collect(),
    }
}

fn presentation_error() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Turn presentation history is unavailable.".to_string(),
        data: Some(serde_json::json!({
            "code": "turn_presentation_unavailable",
            "action": "Refresh the conversation and try again."
        })),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;

    #[test]
    fn list_reads_only_frozen_rows_for_the_requested_thread() {
        let database = WorkspaceDatabase::open(":memory:").unwrap();
        database
            .connection()
            .execute_batch(
                "INSERT INTO turn_presentations VALUES
                   ('turn-a', 'thread-a', 'default', NULL, NULL, NULL, 1),
                   ('turn-b', 'thread-b', 'default', NULL, NULL, NULL, 2);
                 INSERT INTO turn_presentation_visible_skills VALUES
                   ('turn-a', 0, 'research', '1.0.0', 'Research');
                 INSERT INTO turn_presentation_skills VALUES
                   ('turn-a', 0, 'research', '1.0.0', 'Research', 'explicit');",
            )
            .unwrap();
        let (_, handler) = crate::bootstrap::turn_history::build_turn_history_controllers(
            Arc::new(Mutex::new(database)),
        );

        let response = handler.list("thread-a".to_string()).unwrap();

        assert_eq!(response.presentations.len(), 1);
        assert_eq!(response.presentations[0].turn_id, "turn-a");
        assert_eq!(response.presentations[0].visible_skills[0].id, "research");
        assert_eq!(response.presentations[0].selected_skills[0].id, "research");
        let encoded = serde_json::to_string(&response).unwrap();
        assert!(!encoded.contains("prompt"));
        assert!(!encoded.contains("ciphertext"));
    }
}
