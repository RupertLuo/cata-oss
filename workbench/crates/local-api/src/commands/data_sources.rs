use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskDataSourceSelection {
    pub market_data: bool,
    pub web_search: bool,
    pub research: bool,
    pub disabled_mcp_servers: Vec<String>,
}
impl Default for TaskDataSourceSelection {
    fn default() -> Self {
        Self {
            market_data: true,
            web_search: true,
            research: true,
            disabled_mcp_servers: Vec::new(),
        }
    }
}
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskDataSourceWrite {
    pub expected_revision: u64,
    pub selection: TaskDataSourceSelection,
}
#[derive(Clone, Debug)]
pub enum TaskDataSourceOperation {
    Read,
    Write {
        request_id: String,
        request: TaskDataSourceWrite,
    },
    Check {
        namespace: Option<String>,
        name: String,
        mcp_server: Option<String>,
    },
}
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskDataSourceResource {
    pub revision: u64,
    pub selection: TaskDataSourceSelection,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed: Option<bool>,
}
