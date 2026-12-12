use std::sync::Arc;

use catalyst_app_server_protocol::{
    CatalystTurnStartParams, QUICKSTART_HISTORY_LIST_METHOD, QUICKSTART_LIST_METHOD,
    QUICKSTART_RUN_METHOD, QuickStartHistoryListParams, QuickStartHistoryListResponse,
    QuickStartHistorySnapshot, QuickStartHistoryStatusSnapshot, QuickStartInputFieldSnapshot,
    QuickStartInputKindSnapshot, QuickStartInputOptionSnapshot, QuickStartListResponse,
    QuickStartRunParams, QuickStartRunResponse, QuickStartSnapshot,
};
use catalyst_desktop_core::application::quickstart_contributor::QuickStartInput;
use catalyst_desktop_core::application::quickstart_service::{
    QuickStartCatalogEntry, QuickStartService,
};
use catalyst_desktop_core::domain::quickstarts::{
    QuickStartHistoryStatus, QuickStartHistorySummary, QuickStartInputKind,
};
use codex_app_server::AppServerRpcContext;

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{ensure_no_params, invalid_params, parse_params, serialize};
use super::turn_controller::TurnController;
use crate::application::quickstarts::quickstart_run_service::{
    AcceptedQuickStartTurn, QuickStartHistoryError, QuickStartRunError, QuickStartRunService,
    RunQuickStartCommand,
};

const METHODS: &[&str] = &[
    QUICKSTART_LIST_METHOD,
    QUICKSTART_RUN_METHOD,
    QUICKSTART_HISTORY_LIST_METHOD,
];

pub(crate) struct QuickStartController {
    service: QuickStartRunService,
    turns: Option<Arc<TurnController>>,
}

impl std::fmt::Debug for QuickStartController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("QuickStartController")
            .field("catalog_size", &self.service.catalog().catalog().len())
            .finish_non_exhaustive()
    }
}

impl QuickStartController {
    pub(crate) fn new(service: QuickStartRunService, turns: Option<Arc<TurnController>>) -> Self {
        Self { service, turns }
    }

    async fn run(
        &self,
        context: &AppServerRpcContext,
        request: QuickStartRunParams,
    ) -> Result<QuickStartRunResponse, codex_app_server_protocol::JSONRPCErrorError> {
        let placement_revision = request.placement_revision;
        let result = self
            .service
            .run(
                RunQuickStartCommand {
                    run_id: request.client_request_id,
                    thread_id: request.thread_id,
                    quickstart_id: request.quickstart_id,
                    quickstart_version: request.quickstart_version,
                    input: QuickStartInput {
                        edited_prompt: request.edited_prompt,
                        values: request
                            .values
                            .into_iter()
                            .map(|value| (value.id, value.value))
                            .collect(),
                    },
                },
                |submission| async move {
                    let Some(turns) = self.turns.as_ref() else {
                        return Err(quickstart_error(
                            "quickstart_run_unavailable",
                            "Restart Catalyst and try again.",
                        ));
                    };
                    let explicit_skills = submission
                        .contribution
                        .atomic_skill
                        .as_ref()
                        .map(
                            |skill| catalyst_app_server_protocol::SkillReferenceSnapshot {
                                id: skill.skill_id.clone(),
                                version: skill.version.clone(),
                            },
                        )
                        .into_iter()
                        .collect();
                    let turn = turns
                        .start_request(
                            context,
                            CatalystTurnStartParams {
                                client_request_id: submission.run_id,
                                thread_id: submission.thread_id,
                                placement_revision,
                                prompt: String::new(),
                                attachments: Vec::new(),
                                explicit_skills,
                                external_capabilities: Vec::new(),
                            },
                            vec![submission.contribution.block],
                        )
                        .await?;
                    Ok(AcceptedQuickStartTurn {
                        thread_id: turn.thread_id.clone(),
                        turn_id: turn.turn_id.clone(),
                        response: turn,
                    })
                },
            )
            .await
            .map_err(run_error)?;
        Ok(QuickStartRunResponse {
            quickstart_id: result.quickstart_id,
            config_version: result.config_version,
            turn: result.turn,
        })
    }
}

impl CatalystRpcHandler for QuickStartController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        context: &'a AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            match method {
                QUICKSTART_LIST_METHOD => {
                    ensure_no_params(params)?;
                    serialize(list_response(self.service.catalog()))
                }
                QUICKSTART_RUN_METHOD => {
                    let request = parse_params(params)?;
                    serialize(self.run(context, request).await?)
                }
                QUICKSTART_HISTORY_LIST_METHOD => {
                    let request = parse_params::<QuickStartHistoryListParams>(params)?;
                    let runs = self
                        .service
                        .history(request.limit.unwrap_or(30))
                        .map_err(|error| match error {
                            QuickStartHistoryError::InvalidLimit => invalid_params(),
                            QuickStartHistoryError::Storage => storage_error(),
                        })?
                        .into_iter()
                        .map(history_snapshot)
                        .collect();
                    serialize(QuickStartHistoryListResponse { runs })
                }
                _ => unreachable!("router only calls registered methods"),
            }
        })
    }
}

fn run_error(
    error: QuickStartRunError<codex_app_server_protocol::JSONRPCErrorError>,
) -> codex_app_server_protocol::JSONRPCErrorError {
    match error {
        QuickStartRunError::Unavailable => {
            quickstart_error("quickstart_unavailable", "Choose an available QuickStart.")
        }
        QuickStartRunError::InvalidInput => quickstart_error(
            "quickstart_input_invalid",
            "Review the required fields and try again.",
        ),
        QuickStartRunError::Storage => storage_error(),
        QuickStartRunError::Submission(error) => error,
    }
}

fn history_snapshot(summary: QuickStartHistorySummary) -> QuickStartHistorySnapshot {
    QuickStartHistorySnapshot {
        thread_id: summary.thread_id,
        turn_id: summary.turn_id,
        quickstart_id: summary.quickstart_id,
        title: summary.title,
        status: match summary.status {
            QuickStartHistoryStatus::Accepted => QuickStartHistoryStatusSnapshot::Accepted,
            QuickStartHistoryStatus::Failed => QuickStartHistoryStatusSnapshot::Failed,
        },
        updated_at: summary.updated_at,
    }
}

fn list_response(service: &QuickStartService) -> QuickStartListResponse {
    QuickStartListResponse {
        quickstarts: service.catalog().iter().map(snapshot).collect(),
    }
}

fn snapshot(entry: &QuickStartCatalogEntry) -> QuickStartSnapshot {
    QuickStartSnapshot {
        id: entry.id.as_str().to_string(),
        version: entry.version.clone(),
        label: entry.label.clone(),
        description: entry.description.clone(),
        prompt_template: entry.prompt_template.clone(),
        input_fields: entry
            .input_fields
            .iter()
            .map(|field| QuickStartInputFieldSnapshot {
                id: field.id.clone(),
                label: field.label.clone(),
                kind: match field.kind {
                    QuickStartInputKind::Text => QuickStartInputKindSnapshot::Text,
                    QuickStartInputKind::LongText => QuickStartInputKindSnapshot::LongText,
                    QuickStartInputKind::Select => QuickStartInputKindSnapshot::Select,
                    QuickStartInputKind::YearRange => QuickStartInputKindSnapshot::YearRange,
                },
                required: field.required,
                placeholder: field.placeholder.clone(),
                help_text: field.help_text.clone(),
                default_value: field.default_value.clone(),
                options: field
                    .options
                    .iter()
                    .map(|option| QuickStartInputOptionSnapshot {
                        value: option.value.clone(),
                        label: option.label.clone(),
                        description: option.description.clone(),
                    })
                    .collect(),
                minimum: field.minimum,
                maximum: field.maximum,
            })
            .collect(),
        default_skill: entry.default_skill.as_ref().map(|skill| {
            catalyst_app_server_protocol::SkillReferenceSnapshot {
                id: skill.skill_id.clone(),
                version: skill.version.clone(),
            }
        }),
        allowed_artifact_kinds: entry.allowed_artifact_kinds.clone(),
        output_format: entry.output_format.clone(),
        available: entry.available,
        unavailable_code: (!entry.available).then(|| "release_unavailable".to_string()),
    }
}

fn storage_error() -> codex_app_server_protocol::JSONRPCErrorError {
    quickstart_error(
        "quickstart_storage_unavailable",
        "Restart Catalyst and try again.",
    )
}

fn quickstart_error(code: &str, action: &str) -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Catalyst could not run this QuickStart.".to_string(),
        data: Some(serde_json::json!({"code": code, "action": action})),
    }
}

#[cfg(test)]
mod tests {
    use super::list_response;
    use crate::infrastructure::quickstarts::embedded_catalog::CONFIGS;
    use catalyst_desktop_core::application::quickstart_service::QuickStartService;
    use catalyst_desktop_core::domain::skills::AtomicSkillRef;

    #[test]
    fn public_catalog_contains_exactly_three_items_and_sanitizes_release_failures() {
        let response = list_response(&QuickStartService::load(CONFIGS, &[]));
        assert_eq!(response.quickstarts.len(), 3);
        assert_eq!(
            response
                .quickstarts
                .iter()
                .filter(|item| item.available)
                .map(|item| item.id.as_str())
                .collect::<Vec<_>>(),
            Vec::<&str>::new()
        );
        let encoded = serde_json::to_string(&response).unwrap();
        assert!(!encoded.contains("finding-market-comparable-cases"));
        assert!(!encoded.contains("professional-memo-writing"));
        assert!(!encoded.contains("market-research-report"));
    }

    #[test]
    fn available_quickstart_exposes_only_its_default_skill_reference() {
        let release =
            AtomicSkillRef::new("market-research-report", "1.0.12", "a".repeat(64)).unwrap();
        let response = list_response(&QuickStartService::load(&[CONFIGS[2]], &[release]));

        let default_skill = response.quickstarts[0].default_skill.as_ref().unwrap();
        assert_eq!(default_skill.id, "market-research-report");
        assert_eq!(default_skill.version, "1.0.12");
        let encoded = serde_json::to_string(&response).unwrap();
        assert!(!encoded.contains("ciphertext"));
    }
}
