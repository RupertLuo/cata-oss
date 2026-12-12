use std::sync::Arc;

use catalyst_credentials::managed_credentials::ManagedCredentialCache;
use codex_core::config::Config;
use codex_extension_api::{
    ExtensionRegistryBuilder, JsonToolOutput, ResponsesApiTool, RuntimeExtension, ToolCall,
    ToolContributor, ToolEnvironment, ToolExecutor, ToolExecutorFuture, ToolName, ToolOutput,
    ToolSpec, parse_tool_input_schema_without_compaction,
};
use codex_tools::{ResponsesApiNamespace, ResponsesApiNamespaceTool, ToolExposure};
use serde_json::{Value, json};

use crate::market_data_service::MarketDataService;
use crate::tushare_gateway::TushareGateway;
use crate::{MarketDataError, MarketDataQuery, WorkspaceSink};

const MARKET_DATA_NAMESPACE: &str = "market_data";
const MARKET_DATA_TOOL_NAME: &str = "query";

#[derive(Clone, Debug)]
pub struct MarketDataTool {
    service: MarketDataService,
}

impl MarketDataTool {
    pub fn new(credentials: Arc<ManagedCredentialCache>) -> Result<Self, MarketDataError> {
        Ok(Self {
            service: MarketDataService::new(credentials, TushareGateway::new()?),
        })
    }

    pub fn with_endpoint(
        credentials: Arc<ManagedCredentialCache>,
        endpoint: &str,
    ) -> Result<Self, MarketDataError> {
        Ok(Self {
            service: MarketDataService::new(credentials, TushareGateway::with_endpoint(endpoint)?),
        })
    }

    pub async fn execute(
        &self,
        query: MarketDataQuery,
        sink: Option<WorkspaceSink<'_>>,
    ) -> Result<Value, MarketDataError> {
        self.service.execute(query, sink).await
    }

    async fn handle_call(&self, call: ToolCall<'_>) -> JsonToolOutput {
        let result = call
            .function_arguments()
            .map_err(|_| MarketDataError::InvalidParameters)
            .and_then(|arguments| {
                serde_json::from_str(arguments).map_err(|_| MarketDataError::InvalidParameters)
            });
        // A turn without an environment has nowhere to materialize a large result,
        // so it falls back to the capped inline answer.
        let sink = call
            .environments
            .first()
            .map(|environment| WorkspaceSink::from_environment(environment, &call.call_id));
        match result {
            Ok(query) => match self.execute(query, sink).await {
                Ok(value) => {
                    JsonToolOutput::with_success(value, Some(true)).with_external_context()
                }
                Err(error) => error_output(error),
            },
            Err(error) => error_output(error),
        }
    }
}

impl<'a> WorkspaceSink<'a> {
    pub fn from_environment(environment: &'a ToolEnvironment<'_>, call_id: &'a str) -> Self {
        Self::new(environment.file_system.as_ref(), &environment.cwd, call_id)
    }
}

impl<'call> ToolExecutor<ToolCall<'call>> for MarketDataTool {
    fn tool_name(&self) -> ToolName {
        ToolName::namespaced(MARKET_DATA_NAMESPACE, MARKET_DATA_TOOL_NAME)
    }

    fn spec(&self) -> ToolSpec {
        let schema = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "dataset": {"type": "string", "description": "Registered dataset id."},
                "params": {
                    "type": "object",
                    "description": "Provider query parameters. Supports `limit` and `offset`. A \
                                    result too large to return inline is written to the \
                                    conversation working directory as CSV and reported as `path` \
                                    with `total_rows` and `preview_rows`; read or aggregate over \
                                    that file instead of paging. Only when `truncated` is true is \
                                    the answer partial."
                },
                "fields": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Narrowest useful field list; fewer fields makes both the \
                                    inline response and the written file cheaper to work with."
                }
            },
            "required": ["dataset", "params"]
        });
        let parameters = parse_tool_input_schema_without_compaction(&schema)
            .expect("market_data.query schema must be valid");
        ToolSpec::Namespace(ResponsesApiNamespace {
            name: MARKET_DATA_NAMESPACE.to_string(),
            description: "Query Catalyst-managed structured financial datasets without exposing provider credentials.".to_string(),
            tools: vec![ResponsesApiNamespaceTool::Function(ResponsesApiTool {
                name: MARKET_DATA_TOOL_NAME.to_string(),
                description: "Query one registered Tushare dataset using exact structured parameters and an optional field list.".to_string(),
                strict: false,
                parameters,
                output_schema: None,
                defer_loading: None,
            })],
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Direct
    }

    fn handle<'a>(&'a self, call: ToolCall<'call>) -> ToolExecutorFuture<'a>
    where
        'call: 'a,
    {
        Box::pin(async move { Ok(Box::new(self.handle_call(call).await) as Box<dyn ToolOutput>) })
    }
}

fn error_output(error: MarketDataError) -> JsonToolOutput {
    JsonToolOutput::with_success(
        json!({"ok": false, "next_action": "retry", "error": error.to_string()}),
        Some(false),
    )
}

#[derive(Clone, Debug)]
pub struct MarketDataExtension {
    tool: MarketDataTool,
}

impl MarketDataExtension {
    pub fn new(credentials: Arc<ManagedCredentialCache>) -> Result<Self, MarketDataError> {
        Ok(Self {
            tool: MarketDataTool::new(credentials)?,
        })
    }
}

impl ToolContributor for MarketDataExtension {
    fn tools(
        &self,
        _session_store: &codex_extension_api::ExtensionData,
        _thread_store: &codex_extension_api::ExtensionData,
    ) -> Vec<Arc<dyn for<'call> ToolExecutor<ToolCall<'call>>>> {
        vec![Arc::new(self.tool.clone())]
    }
}

impl RuntimeExtension<Config> for MarketDataExtension {
    fn install(&self, builder: &mut ExtensionRegistryBuilder<Config>) {
        builder.tool_contributor(Arc::new(self.clone()));
    }
}
