use crate::domain::projects::ProjectId;
use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TaskId(String);

impl TaskId {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for TaskId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Task {
    pub id: TaskId,
    pub project_id: ProjectId,
    pub parent_task_id: Option<TaskId>,
    pub title: String,
    pub archived_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

pub fn would_create_cycle(task_id: &TaskId, parent: Option<&TaskId>, tasks: &[Task]) -> bool {
    let mut cursor = parent;
    while let Some(parent_id) = cursor {
        if parent_id == task_id {
            return true;
        }
        cursor = tasks
            .iter()
            .find(|task| &task.id == parent_id)
            .and_then(|task| task.parent_task_id.as_ref());
    }
    false
}
