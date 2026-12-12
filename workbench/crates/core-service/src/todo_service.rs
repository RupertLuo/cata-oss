mod store;
mod validation;

use std::path::PathBuf;

use catalyst_local_api::{
    TodoAiCreateRequest, TodoItemResource, TodoListResource, TodoListUpdateRequest, TodoPort,
    TodoPortError, TodoPortFuture, TodoPriorityResource,
};
use catalyst_protocol::{
    ParsedScheduleItemSnapshot, ScheduleExistingItemSnapshot, ScheduleParseParams,
    SchedulePrioritySnapshot,
};
use chrono::DateTime;

use crate::CodexConversationRuntime;
use store::TodoStore;

const MAX_AI_EXISTING_ITEMS: usize = 100;

pub struct FileTodoService {
    store: TodoStore,
    runtime: CodexConversationRuntime,
}

impl std::fmt::Debug for FileTodoService {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("FileTodoService")
            .field("path", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl FileTodoService {
    pub fn open(path: PathBuf, runtime: CodexConversationRuntime) -> Result<Self, TodoPortError> {
        Ok(Self {
            store: TodoStore::open(path)?,
            runtime,
        })
    }
}

impl TodoPort for FileTodoService {
    fn read(&self, account_id: String) -> TodoPortFuture<'_, TodoListResource> {
        Box::pin(async move { self.store.read(&account_id) })
    }

    fn update(
        &self,
        account_id: String,
        request: TodoListUpdateRequest,
    ) -> TodoPortFuture<'_, TodoListResource> {
        Box::pin(async move {
            self.store
                .commit(&account_id, request.expected_revision, request.items)
        })
    }

    fn ai_create(
        &self,
        account_id: String,
        request: TodoAiCreateRequest,
    ) -> TodoPortFuture<'_, TodoListResource> {
        Box::pin(async move {
            let expected_revision = request.expected_revision;
            let current = self.store.read(&account_id)?;
            if current.revision != expected_revision {
                return Err(TodoPortError::revision_conflict());
            }
            let now = request.now.clone();
            let params = schedule_params(
                request,
                &ai_existing_items(&current.items),
                self.runtime.supports_schedule_update(),
            );
            // Only ids this request actually sent may come back as targets.
            let offered = params.existing_items.clone().unwrap_or_default();
            let parsed = self
                .runtime
                .parse_schedule(params)
                .await
                .map_err(|_| TodoPortError::ai_unavailable())?;
            if parsed.items.is_empty() {
                return Err(TodoPortError::invalid_input());
            }
            // The commit below rejects a list that changed while the model was running.
            let mut items = current.items;
            apply_parsed_items(&mut items, &offered, parsed.items, &now, todo_id)?;
            self.store.commit(&account_id, expected_revision, items)
        })
    }
}

/// Open todos the assistant may change, most recently updated first.
fn ai_existing_items(items: &[TodoItemResource]) -> Vec<ScheduleExistingItemSnapshot> {
    let mut open = items
        .iter()
        .filter(|item| !item.completed)
        .collect::<Vec<_>>();
    open.sort_by_key(|item| std::cmp::Reverse(DateTime::parse_from_rfc3339(&item.updated_at).ok()));
    open.into_iter()
        .take(MAX_AI_EXISTING_ITEMS)
        .map(|item| ScheduleExistingItemSnapshot {
            id: item.id.clone(),
            title: item.title.clone(),
            start_at: item.start_at.clone(),
            end_at: item.end_at.clone(),
            due_at: item.due_at.clone(),
            all_day: item.all_day,
            priority: match item.priority {
                TodoPriorityResource::Low => SchedulePrioritySnapshot::Low,
                TodoPriorityResource::Medium => SchedulePrioritySnapshot::Medium,
                TodoPriorityResource::High => SchedulePrioritySnapshot::High,
            },
        })
        .collect()
}

fn schedule_params(
    request: TodoAiCreateRequest,
    offered: &[ScheduleExistingItemSnapshot],
    runtime_supports_update: bool,
) -> ScheduleParseParams {
    ScheduleParseParams {
        text: request.text,
        image_data_url: request.image_data_url,
        now: request.now,
        timezone: request.timezone,
        existing_items: (runtime_supports_update && !offered.is_empty()).then(|| offered.to_vec()),
    }
}

/// A target is honoured only if this request offered it, and at most once; anything else
/// rejects the whole response before any todo changes.
fn apply_parsed_items(
    items: &mut Vec<TodoItemResource>,
    offered: &[ScheduleExistingItemSnapshot],
    parsed: Vec<ParsedScheduleItemSnapshot>,
    now: &str,
    mut new_id: impl FnMut() -> Result<String, TodoPortError>,
) -> Result<(), TodoPortError> {
    let mut targeted = std::collections::HashSet::new();
    for target in parsed.iter().filter_map(|item| item.target_id.as_deref()) {
        if !offered.iter().any(|item| item.id == target) || !targeted.insert(target) {
            return Err(TodoPortError::ai_unavailable());
        }
    }
    for parsed in parsed {
        let priority = match parsed.priority {
            SchedulePrioritySnapshot::Low => TodoPriorityResource::Low,
            SchedulePrioritySnapshot::Medium => TodoPriorityResource::Medium,
            SchedulePrioritySnapshot::High => TodoPriorityResource::High,
        };
        let Some(target) = parsed.target_id else {
            items.push(TodoItemResource {
                id: new_id()?,
                title: parsed.title,
                notes: parsed.notes,
                completed: false,
                completed_at: None,
                project: None,
                tags: Vec::new(),
                parent_todo_id: None,
                priority,
                start_at: parsed.start_at,
                end_at: parsed.end_at,
                due_at: parsed.due_at,
                all_day: parsed.all_day,
                created_at: now.to_string(),
                updated_at: now.to_string(),
            });
            continue;
        };
        let existing = items
            .iter_mut()
            .find(|item| item.id == target)
            .ok_or_else(TodoPortError::ai_unavailable)?;
        existing.title = parsed.title;
        if parsed
            .notes
            .as_deref()
            .is_some_and(|notes| !notes.trim().is_empty())
        {
            existing.notes = parsed.notes;
        }
        existing.priority = priority;
        existing.start_at = parsed.start_at;
        existing.end_at = parsed.end_at;
        existing.due_at = parsed.due_at;
        existing.all_day = parsed.all_day;
        existing.updated_at = now.to_string();
    }
    Ok(())
}

fn todo_id() -> Result<String, TodoPortError> {
    let mut random = [0_u8; 16];
    getrandom::fill(&mut random).map_err(|_| TodoPortError::unavailable())?;
    Ok(format!("todo-{}", hex::encode(random)))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Core backend-unit regressions: prove schedule capability gating, offered-target atomicity,
    // and update/create projection with module-owned in-memory values. Trigger with todo protocol
    // or service changes; minimum command:
    // `cargo test -p catalyst-core-service --lib todo_service`. These tests do not prove the Local
    // API route, store persistence, a real Runtime/model response, Renderer wiring, or packaging.

    fn todo(id: &str, updated_at: &str, completed: bool) -> TodoItemResource {
        TodoItemResource {
            id: id.to_string(),
            title: format!("任务 {id}"),
            notes: Some("原备注".to_string()),
            completed,
            completed_at: None,
            project: Some("龙旗".to_string()),
            tags: vec!["基金".to_string()],
            parent_todo_id: None,
            priority: TodoPriorityResource::High,
            start_at: None,
            end_at: None,
            due_at: None,
            all_day: false,
            created_at: "2026-09-01T09:00:00+08:00".to_string(),
            updated_at: updated_at.to_string(),
        }
    }

    fn parsed(title: &str, target_id: Option<&str>) -> ParsedScheduleItemSnapshot {
        ParsedScheduleItemSnapshot {
            title: title.to_string(),
            notes: None,
            start_at: Some("2026-09-21T09:00:00+08:00".to_string()),
            end_at: None,
            due_at: None,
            all_day: false,
            priority: SchedulePrioritySnapshot::Low,
            target_id: target_id.map(str::to_string),
        }
    }

    const NOW: &str = "2026-09-20T10:00:00+08:00";

    fn request() -> TodoAiCreateRequest {
        TodoAiCreateRequest {
            expected_revision: 1,
            text: "改到明天".to_string(),
            image_data_url: None,
            now: NOW.to_string(),
            timezone: "Asia/Shanghai".to_string(),
        }
    }

    #[test]
    fn a_targeted_item_updates_the_existing_todo_instead_of_adding_one() {
        let mut items = vec![todo("todo-a", "2026-09-02T09:00:00+08:00", false)];
        let offered = ai_existing_items(&items);
        apply_parsed_items(
            &mut items,
            &offered,
            vec![
                parsed("讨论龙旗基金的日程表", Some("todo-a")),
                parsed("新会议", None),
            ],
            NOW,
            || Ok("todo-new".to_string()),
        )
        .unwrap();

        assert_eq!(items.len(), 2);
        let updated = &items[0];
        assert_eq!(updated.id, "todo-a");
        assert_eq!(updated.title, "讨论龙旗基金的日程表");
        assert_eq!(
            updated.start_at.as_deref(),
            Some("2026-09-21T09:00:00+08:00")
        );
        assert_eq!(updated.priority, TodoPriorityResource::Low);
        assert_eq!(updated.updated_at, NOW);
        // What the assistant never sees or did not restate survives the update.
        assert_eq!(updated.notes.as_deref(), Some("原备注"));
        assert_eq!(updated.project.as_deref(), Some("龙旗"));
        assert_eq!(updated.tags, ["基金"]);
        assert_eq!(updated.created_at, "2026-09-01T09:00:00+08:00");
        assert_eq!(items[1].id, "todo-new");
        assert_eq!(items[1].created_at, NOW);
    }

    #[test]
    fn a_target_that_was_not_offered_or_is_repeated_rejects_the_whole_response() {
        let original = vec![
            todo("todo-a", "2026-09-02T09:00:00+08:00", false),
            todo("todo-done", "2026-09-03T09:00:00+08:00", true),
        ];
        let offered = ai_existing_items(&original);
        for response in [
            vec![parsed("改名", Some("todo-missing"))],
            vec![parsed("改名", Some("todo-done"))],
            vec![
                parsed("改名", Some("todo-a")),
                parsed("再改", Some("todo-a")),
            ],
        ] {
            let mut items = original.clone();
            let error = apply_parsed_items(&mut items, &offered, response, NOW, || {
                Ok("todo-new".to_string())
            })
            .unwrap_err();
            assert_eq!(error, TodoPortError::ai_unavailable());
            assert_eq!(items, original);
        }
    }

    #[test]
    fn restated_notes_replace_the_existing_notes() {
        let mut items = vec![todo("todo-a", "2026-09-02T09:00:00+08:00", false)];
        let offered = ai_existing_items(&items);
        let mut update = parsed("任务 todo-a", Some("todo-a"));
        update.notes = Some("地点改到 M 层".to_string());
        apply_parsed_items(&mut items, &offered, vec![update], NOW, || {
            Ok("todo-new".to_string())
        })
        .unwrap();
        assert_eq!(items[0].notes.as_deref(), Some("地点改到 M 层"));
    }

    #[test]
    fn blank_or_missing_notes_preserve_the_existing_notes() {
        for notes in [None, Some(String::new()), Some(" \n\t ".to_string())] {
            let mut items = vec![todo("todo-a", "2026-09-02T09:00:00+08:00", false)];
            let offered = ai_existing_items(&items);
            let mut update = parsed("任务 todo-a", Some("todo-a"));
            update.notes = notes;
            apply_parsed_items(&mut items, &offered, vec![update], NOW, || {
                Ok("todo-new".to_string())
            })
            .unwrap();
            assert_eq!(items[0].notes.as_deref(), Some("原备注"));
        }
    }

    #[test]
    fn a_runtime_that_was_sent_no_list_cannot_target_any_todo() {
        let original = vec![todo("todo-a", "2026-09-02T09:00:00+08:00", false)];
        let offered = ai_existing_items(&original);
        let params = schedule_params(request(), &offered, false);
        let mut items = original.clone();
        let error = apply_parsed_items(
            &mut items,
            params.existing_items.as_deref().unwrap_or_default(),
            vec![parsed("改名", Some("todo-a"))],
            NOW,
            || Ok("todo-new".to_string()),
        )
        .unwrap_err();
        assert_eq!(error, TodoPortError::ai_unavailable());
        assert_eq!(items, original);
    }

    #[test]
    fn only_the_most_recently_updated_open_todos_are_offered() {
        let mut items = (0..120)
            .map(|index| {
                todo(
                    &format!("todo-{index}"),
                    &format!("2026-09-01T09:{:02}:{:02}+08:00", index / 60, index % 60),
                    false,
                )
            })
            .collect::<Vec<_>>();
        items.push(todo("todo-done", "2026-09-19T09:00:00+08:00", true));

        let offered = ai_existing_items(&items);
        assert_eq!(offered.len(), MAX_AI_EXISTING_ITEMS);
        assert_eq!(offered[0].id, "todo-119");
        assert!(offered.iter().all(|item| item.id != "todo-done"));
        assert_eq!(offered[0].priority, SchedulePrioritySnapshot::High);
    }

    #[test]
    fn existing_todos_are_sent_only_to_a_runtime_that_declares_schedule_updates() {
        let offered = ai_existing_items(&[todo("todo-a", "2026-09-02T09:00:00+08:00", false)]);

        assert_eq!(
            schedule_params(request(), &offered, false).existing_items,
            None
        );
        assert_eq!(schedule_params(request(), &[], true).existing_items, None);
        assert_eq!(
            schedule_params(request(), &offered, true)
                .existing_items
                .unwrap()[0]
                .id,
            "todo-a"
        );
    }
}
