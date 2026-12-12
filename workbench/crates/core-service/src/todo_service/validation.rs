use std::collections::{HashMap, HashSet};

use catalyst_local_api::{TodoItemResource, TodoPortError};
use chrono::DateTime;

const MAX_TODOS: usize = 1000;

pub(super) fn validate_account_id(account_id: &str) -> Result<(), TodoPortError> {
    if account_id.is_empty() || account_id.len() > 256 {
        Err(TodoPortError::invalid_input())
    } else {
        Ok(())
    }
}

pub(super) fn validate_items(items: &[TodoItemResource]) -> Result<(), TodoPortError> {
    if items.len() > MAX_TODOS {
        return Err(TodoPortError::invalid_input());
    }
    let mut ids = HashSet::with_capacity(items.len());
    for item in items {
        if item.id.is_empty()
            || item.id.len() > 128
            || !ids.insert(item.id.as_str())
            || item.title.trim().is_empty()
            || item.title.chars().count() > 200
            || item
                .notes
                .as_ref()
                .is_some_and(|value| value.chars().count() > 2000)
            || item
                .project
                .as_ref()
                .is_some_and(|value| value.trim().is_empty() || value.chars().count() > 100)
            || item.tags.len() > 20
            || item
                .tags
                .iter()
                .any(|tag| tag.trim().is_empty() || tag.chars().count() > 50)
            || has_duplicate_tags(&item.tags)
            || item
                .parent_todo_id
                .as_ref()
                .is_some_and(|value| value.is_empty() || value.len() > 128)
            || !timestamp(item.created_at.as_str())
            || !timestamp(item.updated_at.as_str())
            || !optional_timestamp(item.completed_at.as_deref())
            || !optional_timestamp(item.start_at.as_deref())
            || !optional_timestamp(item.end_at.as_deref())
            || !optional_timestamp(item.due_at.as_deref())
        {
            return Err(TodoPortError::invalid_input());
        }
    }
    validate_parent_relationships(items)?;
    Ok(())
}

fn has_duplicate_tags(tags: &[String]) -> bool {
    let mut seen = HashSet::with_capacity(tags.len());
    tags.iter()
        .any(|tag| !seen.insert(tag.trim().to_lowercase()))
}

fn validate_parent_relationships(items: &[TodoItemResource]) -> Result<(), TodoPortError> {
    let by_id = items
        .iter()
        .map(|item| (item.id.as_str(), item))
        .collect::<HashMap<_, _>>();
    for item in items {
        let Some(parent_id) = item.parent_todo_id.as_deref() else {
            continue;
        };
        let Some(parent) = by_id.get(parent_id) else {
            return Err(TodoPortError::invalid_input());
        };
        if parent.id == item.id
            || parent.parent_todo_id.is_some()
            || (parent.completed && !item.completed)
        {
            return Err(TodoPortError::invalid_input());
        }
    }
    for parent in items.iter().filter(|item| item.completed) {
        if items.iter().any(|item| {
            item.parent_todo_id.as_deref() == Some(parent.id.as_str()) && !item.completed
        }) {
            return Err(TodoPortError::invalid_input());
        }
    }
    Ok(())
}

fn optional_timestamp(value: Option<&str>) -> bool {
    value.is_none_or(timestamp)
}

fn timestamp(value: &str) -> bool {
    DateTime::parse_from_rfc3339(value).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_local_api::TodoPriorityResource;

    #[test]
    fn rejects_duplicate_ids_before_persisting() {
        let item = TodoItemResource {
            id: "todo-1".to_string(),
            title: "产品评审".to_string(),
            notes: None,
            completed: false,
            completed_at: None,
            project: None,
            tags: Vec::new(),
            parent_todo_id: None,
            priority: TodoPriorityResource::Medium,
            start_at: Some("2026-09-03T14:00:00+08:00".to_string()),
            end_at: None,
            due_at: None,
            all_day: false,
            created_at: "2026-09-02T09:00:00+08:00".to_string(),
            updated_at: "2026-09-02T09:00:00+08:00".to_string(),
        };
        assert_eq!(
            validate_items(&[item.clone(), item]),
            Err(TodoPortError::invalid_input())
        );
    }

    #[test]
    fn rejects_invalid_completed_at() {
        let item = TodoItemResource {
            id: "todo-1".to_string(),
            title: "产品评审".to_string(),
            notes: None,
            completed: true,
            completed_at: Some("not-a-timestamp".to_string()),
            project: None,
            tags: Vec::new(),
            parent_todo_id: None,
            priority: TodoPriorityResource::Medium,
            start_at: None,
            end_at: None,
            due_at: None,
            all_day: false,
            created_at: "2026-09-02T09:00:00+08:00".to_string(),
            updated_at: "2026-09-02T09:00:00+08:00".to_string(),
        };

        assert_eq!(validate_items(&[item]), Err(TodoPortError::invalid_input()));
    }

    #[test]
    fn rejects_completed_parent_with_open_child() {
        let parent = TodoItemResource {
            id: "todo-parent".to_string(),
            title: "发布准备".to_string(),
            notes: None,
            completed: true,
            completed_at: Some("2026-09-02T09:00:00+08:00".to_string()),
            project: Some("发布".to_string()),
            tags: vec!["重要".to_string()],
            parent_todo_id: None,
            priority: TodoPriorityResource::High,
            start_at: None,
            end_at: None,
            due_at: None,
            all_day: false,
            created_at: "2026-09-02T09:00:00+08:00".to_string(),
            updated_at: "2026-09-02T09:00:00+08:00".to_string(),
        };
        let child = TodoItemResource {
            id: "todo-child".to_string(),
            title: "确认文案".to_string(),
            notes: None,
            completed: false,
            completed_at: None,
            project: Some("发布".to_string()),
            tags: Vec::new(),
            parent_todo_id: Some(parent.id.clone()),
            priority: TodoPriorityResource::Medium,
            start_at: None,
            end_at: None,
            due_at: None,
            all_day: false,
            created_at: "2026-09-02T09:00:00+08:00".to_string(),
            updated_at: "2026-09-02T09:00:00+08:00".to_string(),
        };

        assert_eq!(
            validate_items(&[parent, child]),
            Err(TodoPortError::invalid_input())
        );
    }
}
