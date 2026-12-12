use std::fmt;

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TodoPriorityResource {
    Low,
    Medium,
    High,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TodoItemResource {
    pub id: String,
    pub title: String,
    pub notes: Option<String>,
    pub completed: bool,
    #[serde(default)]
    pub completed_at: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub parent_todo_id: Option<String>,
    pub priority: TodoPriorityResource,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub due_at: Option<String>,
    pub all_day: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TodoListResource {
    pub revision: u64,
    pub items: Vec<TodoItemResource>,
}

impl Default for TodoListResource {
    fn default() -> Self {
        Self {
            revision: 1,
            items: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TodoListUpdateRequest {
    pub expected_revision: u64,
    pub items: Vec<TodoItemResource>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TodoAiCreateRequest {
    pub expected_revision: u64,
    pub text: String,
    pub image_data_url: Option<String>,
    pub now: String,
    pub timezone: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TodoPortErrorKind {
    InvalidInput,
    InvalidStorage,
    Unavailable,
    RevisionConflict,
    AiUnavailable,
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub struct TodoPortError(TodoPortErrorKind);

impl TodoPortError {
    pub const fn invalid_input() -> Self {
        Self(TodoPortErrorKind::InvalidInput)
    }
    pub const fn invalid_storage() -> Self {
        Self(TodoPortErrorKind::InvalidStorage)
    }
    pub const fn unavailable() -> Self {
        Self(TodoPortErrorKind::Unavailable)
    }
    pub const fn revision_conflict() -> Self {
        Self(TodoPortErrorKind::RevisionConflict)
    }
    pub const fn ai_unavailable() -> Self {
        Self(TodoPortErrorKind::AiUnavailable)
    }

    pub const fn code(self) -> &'static str {
        match self.0 {
            TodoPortErrorKind::InvalidInput => "todo_request_invalid",
            TodoPortErrorKind::InvalidStorage => "todo_storage_invalid",
            TodoPortErrorKind::Unavailable => "todo_unavailable",
            TodoPortErrorKind::RevisionConflict => "todo_revision_conflict",
            TodoPortErrorKind::AiUnavailable => "todo_ai_unavailable",
        }
    }

    pub const fn status(self) -> u16 {
        match self.0 {
            TodoPortErrorKind::InvalidInput => 422,
            TodoPortErrorKind::RevisionConflict => 409,
            TodoPortErrorKind::InvalidStorage => 500,
            TodoPortErrorKind::Unavailable | TodoPortErrorKind::AiUnavailable => 503,
        }
    }

    pub const fn message(self) -> &'static str {
        match self.0 {
            TodoPortErrorKind::InvalidInput => "The todo request is invalid.",
            TodoPortErrorKind::InvalidStorage => "Catalyst todo storage is invalid.",
            TodoPortErrorKind::Unavailable => "Catalyst todos are unavailable.",
            TodoPortErrorKind::RevisionConflict => "Todos changed; refresh and retry.",
            TodoPortErrorKind::AiUnavailable => "The schedule assistant is unavailable.",
        }
    }

    pub const fn action(self) -> &'static str {
        match self.0 {
            TodoPortErrorKind::InvalidInput => "Review the task details and retry.",
            TodoPortErrorKind::InvalidStorage => "Restart Catalyst and check the data directory.",
            TodoPortErrorKind::Unavailable => "Restart Catalyst.",
            TodoPortErrorKind::RevisionConflict => "Refresh todos and retry.",
            TodoPortErrorKind::AiUnavailable => "Check the DeepSeek connection and retry.",
        }
    }
}

impl fmt::Debug for TodoPortError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_tuple("TodoPortError")
            .field(&self.code())
            .finish()
    }
}

impl fmt::Display for TodoPortError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for TodoPortError {}

pub type TodoPortFuture<'a, T> = BoxFuture<'a, Result<T, TodoPortError>>;

pub trait TodoPort: Send + Sync {
    fn read(&self, account_id: String) -> TodoPortFuture<'_, TodoListResource>;
    fn update(
        &self,
        account_id: String,
        request: TodoListUpdateRequest,
    ) -> TodoPortFuture<'_, TodoListResource>;
    fn ai_create(
        &self,
        account_id: String,
        request: TodoAiCreateRequest,
    ) -> TodoPortFuture<'_, TodoListResource>;
}
