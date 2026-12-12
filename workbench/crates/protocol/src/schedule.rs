use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SchedulePrioritySnapshot {
    Low,
    Medium,
    High,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleExistingItemSnapshot {
    pub id: String,
    pub title: String,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub due_at: Option<String>,
    pub all_day: bool,
    pub priority: SchedulePrioritySnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleParseParams {
    pub text: String,
    pub image_data_url: Option<String>,
    pub now: String,
    pub timezone: String,
    /// Only for a Runtime that declares `scheduleUpdateV1`; older Runtimes reject unknown fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_items: Option<Vec<ScheduleExistingItemSnapshot>>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ParsedScheduleItemSnapshot {
    pub title: String,
    pub notes: Option<String>,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub due_at: Option<String>,
    pub all_day: bool,
    pub priority: SchedulePrioritySnapshot,
    /// The `existingItems` id this item updates; absent for a new item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleParseResponse {
    pub items: Vec<ParsedScheduleItemSnapshot>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Core protocol-unit regressions: prove the exact legacy and update JSON shapes using
    // module-owned serde fixtures. Trigger with schedule DTO/serde changes; minimum command:
    // `cargo test -p catalyst-protocol schedule`. These tests do not prove Runtime behavior,
    // transport negotiation, generated schema publication, or Local API integration.

    #[test]
    fn legacy_runtime_wire_shape_is_unchanged_without_existing_items() {
        let params = ScheduleParseParams {
            text: "明天开会".to_string(),
            image_data_url: None,
            now: "2026-09-02T09:00:00+08:00".to_string(),
            timezone: "Asia/Shanghai".to_string(),
            existing_items: None,
        };
        assert_eq!(
            serde_json::to_value(params).unwrap(),
            json!({
                "text": "明天开会",
                "imageDataUrl": null,
                "now": "2026-09-02T09:00:00+08:00",
                "timezone": "Asia/Shanghai"
            })
        );
        let legacy: ScheduleParseResponse = serde_json::from_value(json!({"items":[{
            "title":"会议","notes":null,"startAt":null,"endAt":null,"dueAt":null,
            "allDay":false,"priority":"medium"
        }]}))
        .unwrap();
        assert_eq!(legacy.items[0].target_id, None);
    }

    #[test]
    fn update_fields_use_the_runtime_wire_names() {
        let params = ScheduleParseParams {
            text: "改到明天".to_string(),
            image_data_url: None,
            now: "2026-09-02T09:00:00+08:00".to_string(),
            timezone: "Asia/Shanghai".to_string(),
            existing_items: Some(vec![ScheduleExistingItemSnapshot {
                id: "todo-1".to_string(),
                title: "产品评审".to_string(),
                start_at: None,
                end_at: None,
                due_at: None,
                all_day: false,
                priority: SchedulePrioritySnapshot::High,
            }]),
        };
        assert_eq!(
            serde_json::to_value(params).unwrap()["existingItems"],
            json!([{
                "id": "todo-1", "title": "产品评审", "startAt": null, "endAt": null,
                "dueAt": null, "allDay": false, "priority": "high"
            }])
        );
        let updated: ScheduleParseResponse = serde_json::from_value(json!({"items":[{
            "title":"产品评审","notes":null,"startAt":null,"endAt":null,"dueAt":null,
            "allDay":false,"priority":"high","targetId":"todo-1"
        }]}))
        .unwrap();
        assert_eq!(updated.items[0].target_id.as_deref(), Some("todo-1"));
    }
}
