use catalyst_protocol::TokenUsageCounts;
use serde::Serialize;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UsageClientPlatform {
    WindowsX64,
    MacosArm64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModelUsageIdentity {
    pub installation_id: String,
    pub client_platform: UsageClientPlatform,
    pub desktop_version: String,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TokenUsageCounters {
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    pub output_tokens: i64,
    pub reasoning_output_tokens: i64,
}

impl From<TokenUsageCounts> for TokenUsageCounters {
    fn from(value: TokenUsageCounts) -> Self {
        Self {
            input_tokens: value.input_tokens,
            cached_input_tokens: value.cached_input_tokens,
            output_tokens: value.output_tokens,
            reasoning_output_tokens: value.reasoning_output_tokens,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageEventDraft {
    #[serde(skip)]
    pub event_id: Option<String>,
    pub occurred_at: String,
    pub installation_id: String,
    pub client_platform: UsageClientPlatform,
    pub desktop_version: String,
    pub provider_id: String,
    pub requested_model_id: String,
    pub effective_model_id: String,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub uncached_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
    pub cache_detail_available: bool,
    pub reasoning_detail_available: bool,
    pub shape: TurnShape,
}

impl ModelUsageEventDraft {
    pub(crate) fn assign_event_id(&mut self) -> Result<(), getrandom::Error> {
        self.assign_event_id_with(generate_installation_id)
    }

    fn assign_event_id_with<E>(
        &mut self,
        generate: impl FnOnce() -> Result<String, E>,
    ) -> Result<(), E> {
        if self.event_id.is_none() {
            self.event_id = Some(generate()?);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnShape {
    pub call_count: u64,
    pub max_call_input_tokens: u64,
    pub max_active_context_tokens: u64,
    pub cache_reset_count: u64,
    pub max_call_gap_ms: u64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ModelUsageAccountingStats {
    pub accounted_turns: u64,
    pub dropped_untracked_turn: u64,
    pub dropped_no_identity: u64,
    pub dropped_no_usage_observed: u64,
    pub dropped_model_not_in_catalog: u64,
    pub dropped_model_unknown: u64,
}

impl ModelUsageAccountingStats {
    pub fn dropped_turns(self) -> u64 {
        self.dropped_untracked_turn
            .saturating_add(self.dropped_no_identity)
            .saturating_add(self.dropped_no_usage_observed)
            .saturating_add(self.dropped_model_not_in_catalog)
            .saturating_add(self.dropped_model_unknown)
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TokenUsageObservation {
    pub call: TokenUsageCounters,
    pub cumulative: TokenUsageCounters,
    pub active_context_tokens: Option<i64>,
    pub observed_at_ms: Option<u64>,
}

pub fn generate_installation_id() -> Result<String, getrandom::Error> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    ))
}

#[cfg(test)]
mod tests {
    use super::{ModelUsageEventDraft, TurnShape, UsageClientPlatform};

    fn draft() -> ModelUsageEventDraft {
        ModelUsageEventDraft {
            event_id: None,
            occurred_at: "2026-08-24T00:00:00Z".to_string(),
            installation_id: "11111111-1111-4111-8111-111111111111".to_string(),
            client_platform: UsageClientPlatform::MacosArm64,
            desktop_version: "1.0.0".to_string(),
            provider_id: "openai".to_string(),
            requested_model_id: "gpt-test".to_string(),
            effective_model_id: "gpt-test".to_string(),
            input_tokens: 1,
            cached_input_tokens: 0,
            uncached_input_tokens: 1,
            output_tokens: 1,
            reasoning_output_tokens: 0,
            cache_detail_available: true,
            reasoning_detail_available: true,
            shape: TurnShape::default(),
        }
    }

    #[test]
    fn draft_event_id_assignment_survives_failure_and_is_reused() {
        let mut draft = draft();
        assert_eq!(
            draft.assign_event_id_with(|| Err::<String, _>("random unavailable")),
            Err("random unavailable")
        );
        assert_eq!(draft.event_id, None);

        draft
            .assign_event_id_with(|| {
                Ok::<_, &str>("44444444-4444-4444-8444-444444444444".to_string())
            })
            .unwrap();
        draft
            .assign_event_id_with(|| -> Result<String, &str> {
                panic!("an assigned draft must not generate another id")
            })
            .unwrap();

        assert_eq!(
            draft.event_id.as_deref(),
            Some("44444444-4444-4444-8444-444444444444")
        );
    }
}
