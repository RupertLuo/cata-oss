use super::error_mapping::map_qwen_error;
use super::request_normalizer::normalize_request_with_aliases;
use super::tool_alias_codec::restore_function_aliases;
use crate::direct_responses::DirectResponsesPolicy;
use crate::direct_responses::DirectResponsesRequest;
use crate::direct_responses::DirectResponsesStreamContext;
use crate::direct_responses::DirectStreamFuture;
use crate::direct_responses::PreparedDirectResponsesRequest;
use crate::direct_responses::generic::GenericDirectResponsesPolicy;
use crate::direct_responses::generic::HeaderForwarding;
use crate::direct_responses::sse::ResponseRules;
use crate::direct_responses::sse::guard_responses_stream;
use crate::direct_responses::sse::map_responses_stream;
use catalyst_credentials::redaction::MODEL_SERVICE;
use catalyst_provider_core::ids::DirectResponsesPolicyId;
use codex_client::RequestCompression;
use codex_client::StreamResponse;
use codex_client::TransportError;
use std::fmt;

#[cfg(test)]
pub(crate) use super::request_normalizer::normalize_request;

const QWEN_EVENTS: &[&str] = &[
    "response.created",
    "response.in_progress",
    "response.completed",
    "response.output_item.added",
    "response.output_item.done",
    "response.content_part.added",
    "response.content_part.done",
    "response.output_text.delta",
    "response.output_text.done",
    "response.reasoning_text.delta",
    "response.reasoning_text.done",
    "response.reasoning_summary_part.added",
    "response.reasoning_summary_part.done",
    "response.reasoning_summary_text.delta",
    "response.reasoning_summary_text.done",
    "response.function_call_arguments.delta",
    "response.function_call_arguments.done",
    "response.failed",
    "response.incomplete",
];
const QWEN_RESPONSE_RULES: ResponseRules = ResponseRules {
    event_types: QWEN_EVENTS,
    output_item_types: &["message", "reasoning", "function_call"],
    allow_multiple_function_calls: true,
};

const QWEN_ADDITIONAL_HEADERS: &[(&str, &str)] = &[("x-dashscope-session-cache", "enable")];

#[derive(Clone)]
pub struct QwenPolicy {
    inner: GenericDirectResponsesPolicy,
}

impl QwenPolicy {
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            inner: GenericDirectResponsesPolicy::new(
                DirectResponsesPolicyId::new(crate::qwen::POLICY_ID)
                    .expect("fixed Qwen policy ID is valid"),
                base_url,
                MODEL_SERVICE,
                HeaderForwarding::AllowList(&[]),
                None,
            )
            .with_additional_headers(QWEN_ADDITIONAL_HEADERS),
        }
    }
}

impl fmt::Debug for QwenPolicy {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("QwenPolicy")
            .field("id", self.inner.id())
            .finish()
    }
}

impl DirectResponsesPolicy for QwenPolicy {
    fn id(&self) -> &DirectResponsesPolicyId {
        self.inner.id()
    }

    fn prepare(
        &self,
        routed: DirectResponsesRequest,
    ) -> Result<PreparedDirectResponsesRequest, TransportError> {
        if routed.codex_request.compression != RequestCompression::None
            || routed
                .codex_request
                .headers
                .contains_key(http::header::CONTENT_ENCODING)
        {
            return Err(TransportError::Build(
                "Qwen direct Responses requests cannot be compressed.".to_string(),
            ));
        }

        let inner = &self.inner;
        let model = routed.model.clone();
        let mut prepared = inner.prepare_with_context_without_model_validation(routed, |body| {
            let (normalized, function_aliases) =
                normalize_request_with_aliases(std::mem::take(body), &model)
                    .map_err(|error| TransportError::Build(error.to_string()))?;
            *body = normalized;
            Ok(DirectResponsesStreamContext { function_aliases })
        })?;
        prepared.request.compression = RequestCompression::None;
        Ok(prepared)
    }

    fn map_error(&self, error: TransportError) -> TransportError {
        map_qwen_error(error)
    }

    fn guard_stream<'a>(
        &'a self,
        response: StreamResponse,
        context: DirectResponsesStreamContext,
    ) -> DirectStreamFuture<'a> {
        Box::pin(async move {
            let aliases = context.function_aliases;
            let mapped = map_responses_stream(response, move |event| {
                restore_function_aliases(event, &aliases);
            });
            Ok(guard_responses_stream(mapped, QWEN_RESPONSE_RULES))
        })
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

#[cfg(test)]
#[path = "compression_cost_tests.rs"]
mod compression_cost;
