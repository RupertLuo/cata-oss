//! Compatibility mapping between published RPC DTOs and neutral schedule values.
use super::schedule_parsing_service::{CatalystScheduleParser, ScheduleParseError};
use super::schedule_types::{
    ScheduleExistingItem, ScheduleParseRequest, ScheduleParseResult, SchedulePriority,
};
use catalyst_app_server_protocol::{
    ParsedScheduleItemSnapshot, ScheduleParseParams, ScheduleParseResponse,
    SchedulePrioritySnapshot,
};

impl From<ScheduleParseParams> for ScheduleParseRequest {
    fn from(value: ScheduleParseParams) -> Self {
        Self {
            text: value.text,
            image_data_url: value.image_data_url,
            now: value.now,
            timezone: value.timezone,
            existing_items: value.existing_items.map(|items| {
                items
                    .into_iter()
                    .map(|item| ScheduleExistingItem {
                        id: item.id,
                        title: item.title,
                        start_at: item.start_at,
                        end_at: item.end_at,
                        due_at: item.due_at,
                        all_day: item.all_day,
                        priority: match item.priority {
                            SchedulePrioritySnapshot::Low => SchedulePriority::Low,
                            SchedulePrioritySnapshot::Medium => SchedulePriority::Medium,
                            SchedulePrioritySnapshot::High => SchedulePriority::High,
                        },
                    })
                    .collect()
            }),
        }
    }
}
impl From<ScheduleParseResult> for ScheduleParseResponse {
    fn from(value: ScheduleParseResult) -> Self {
        Self {
            items: value
                .items
                .into_iter()
                .map(|item| ParsedScheduleItemSnapshot {
                    title: item.title,
                    notes: item.notes,
                    start_at: item.start_at,
                    end_at: item.end_at,
                    due_at: item.due_at,
                    all_day: item.all_day,
                    priority: match item.priority {
                        SchedulePriority::Low => SchedulePrioritySnapshot::Low,
                        SchedulePriority::Medium => SchedulePrioritySnapshot::Medium,
                        SchedulePriority::High => SchedulePrioritySnapshot::High,
                    },
                    target_id: item.target_id,
                })
                .collect(),
        }
    }
}
impl CatalystScheduleParser {
    /// Retained public API. New product callers use parse_schedule with neutral values.
    pub async fn parse(
        &self,
        params: ScheduleParseParams,
    ) -> Result<ScheduleParseResponse, ScheduleParseError> {
        self.parse_schedule(params.into()).await.map(Into::into)
    }
}
