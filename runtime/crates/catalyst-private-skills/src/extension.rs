use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::PoisonError;

use codex_extension_api::ExtensionFuture;
use codex_extension_api::ExtensionRegistryBuilder;
use codex_extension_api::FunctionCallError;
use codex_extension_api::JsonToolOutput;
use codex_extension_api::ResponsesApiTool;
use codex_extension_api::RuntimeExtension;
use codex_extension_api::ThreadLifecycleContributor;
use codex_extension_api::ThreadStopInput;
use codex_extension_api::ToolCall;
use codex_extension_api::ToolContributor;
use codex_extension_api::ToolExecutor;
use codex_extension_api::ToolExecutorFuture;
use codex_extension_api::ToolName;
use codex_extension_api::ToolSpec;
use codex_extension_api::parse_tool_input_schema;
use codex_tools::ResponsesApiNamespace;
use codex_tools::ResponsesApiNamespaceTool;
use codex_tools::default_namespace_description;

use crate::MaterializeError;
use crate::MaterializeRequest;
use crate::PrivateSkillMaterializer;
use crate::PrivateSkillProvider;

const NAMESPACE: &str = "private_skills";
const TOOL_NAME: &str = "materialize";

#[derive(Clone)]
pub struct PrivateSkillsExtension {
    materializer: Arc<PrivateSkillMaterializer>,
}

impl std::fmt::Debug for PrivateSkillsExtension {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PrivateSkillsExtension")
            .finish_non_exhaustive()
    }
}

impl PrivateSkillsExtension {
    pub fn new(
        provider: Arc<PrivateSkillProvider>,
        temp_root: PathBuf,
    ) -> Result<Self, MaterializeError> {
        let materializer = Arc::new(PrivateSkillMaterializer::new(provider, temp_root)?);
        Ok(Self { materializer })
    }
}

impl<C: Sync> ThreadLifecycleContributor<C> for PrivateSkillsExtension {
    fn on_thread_stop<'a>(&'a self, input: ThreadStopInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            let thread_id = input.thread_store.level_id().to_string();
            if let Some(state) = input.thread_store.remove::<ThreadMaterializationState>() {
                state.cleanup(&thread_id, &self.materializer);
            }
        })
    }
}

impl ToolContributor for PrivateSkillsExtension {
    fn tools(
        &self,
        _session_store: &codex_extension_api::ExtensionData,
        thread_store: &codex_extension_api::ExtensionData,
    ) -> Vec<Arc<dyn for<'call> ToolExecutor<ToolCall<'call>>>> {
        let state = thread_store.get_or_init(ThreadMaterializationState::default);
        vec![Arc::new(MaterializeTool {
            materializer: self.materializer.clone(),
            state,
        })]
    }
}

impl<C: Sync> RuntimeExtension<C> for PrivateSkillsExtension {
    fn install(&self, builder: &mut ExtensionRegistryBuilder<C>) {
        let extension = Arc::new(self.clone());
        builder.thread_lifecycle_contributor(extension.clone());
        builder.tool_contributor(extension);
    }
}

#[derive(Debug, Default)]
struct ThreadMaterializationState {
    roots: Mutex<BTreeSet<PathBuf>>,
}

impl ThreadMaterializationState {
    fn record(&self, root: PathBuf) {
        self.roots
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(root);
    }

    fn cleanup(&self, thread_id: &str, materializer: &PrivateSkillMaterializer) {
        let roots = {
            let mut roots = self.roots.lock().unwrap_or_else(PoisonError::into_inner);
            std::mem::take(&mut *roots)
        };
        let mut failure_count = 0_u64;
        for root in roots {
            if let Err(error) = materializer.cleanup_root(&root) {
                failure_count += 1;
                tracing::warn!(
                    operation = "thread_stop_cleanup",
                    code = error.user_code(),
                    thread_id,
                    root = %root.display(),
                    error = ?error,
                    "private Skill temporary cleanup failed"
                );
            }
        }
        if failure_count > 0 {
            tracing::warn!(
                operation = "thread_stop_cleanup",
                code = "SKILL_TEMP_CLEANUP_FAILED",
                thread_id,
                failure_count,
                "private Skill temporary cleanup failed"
            );
        }
    }
}

#[derive(Clone)]
struct MaterializeTool {
    materializer: Arc<PrivateSkillMaterializer>,
    state: Arc<ThreadMaterializationState>,
}

impl<'call> ToolExecutor<ToolCall<'call>> for MaterializeTool {
    fn tool_name(&self) -> ToolName {
        ToolName::namespaced(NAMESPACE, TOOL_NAME)
    }

    fn spec(&self) -> ToolSpec {
        let parameters = serde_json::json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "package": {
                    "type": "string",
                    "description": "Exact versionless private Skill package returned by skills.list (for example private/documents). Pass it unchanged; never append a release version or derive it from main_resource."
                }
            },
            "required": ["package"]
        });
        let tool = ResponsesApiTool {
            name: TOOL_NAME.to_string(),
            description: "Materialize an authorized private Skill's complete declared runtime and return its directly usable local root directory.".to_string(),
            strict: false,
            defer_loading: None,
            parameters: parse_tool_input_schema(&parameters)
                .expect("static private Skill materialization schema must be valid"),
            output_schema: Some(serde_json::json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "root": { "type": "string" }
                },
                "required": ["root"]
            })),
        };
        ToolSpec::Namespace(ResponsesApiNamespace {
            name: NAMESPACE.to_string(),
            description: default_namespace_description(NAMESPACE),
            tools: vec![ResponsesApiNamespaceTool::Function(tool)],
        })
    }

    fn handle<'a>(&'a self, call: ToolCall<'call>) -> ToolExecutorFuture<'a>
    where
        'call: 'a,
    {
        Box::pin(async move {
            let arguments = call.function_arguments()?;
            let request: MaterializeRequest = serde_json::from_str(arguments)
                .map_err(|error| FunctionCallError::RespondToModel(error.to_string()))?;
            let result = self
                .materializer
                .materialize(request)
                .await
                .map_err(|error| FunctionCallError::RespondToModel(error.to_string()))?;
            self.state.record(result.cleanup_root().to_path_buf());
            let output = serde_json::to_value(result).map_err(|error| {
                FunctionCallError::Fatal(format!(
                    "failed to serialize private Skill materialization result: {error}"
                ))
            })?;
            Ok(Box::new(JsonToolOutput::new(output)) as Box<dyn codex_extension_api::ToolOutput>)
        })
    }
}
