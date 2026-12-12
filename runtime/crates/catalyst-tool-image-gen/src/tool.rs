use std::collections::HashSet;
use std::sync::Arc;

use codex_core::context::extension_image_generation_output_hint;
use codex_core::image_generation_artifact_path;
use codex_exec_server::LOCAL_FS;
use codex_extension_api::ExtensionTurnItem;
use codex_extension_api::FunctionCallError;
use codex_extension_api::ToolCall;
use codex_extension_api::ToolEnvironment;
use codex_extension_api::ToolExecutor;
use codex_extension_api::ToolName;
use codex_extension_api::ToolOutput;
use codex_extension_api::ToolPayload;
use codex_extension_api::ToolSpec;
use codex_extension_api::parse_tool_input_schema;
use codex_extension_items::ExtensionItem;
use codex_extension_items::image_generation::ImageGenerationItem;
use codex_protocol::models::ContentItem;
use codex_protocol::models::DEFAULT_IMAGE_DETAIL;
use codex_protocol::models::FunctionCallOutputBody;
use codex_protocol::models::FunctionCallOutputContentItem;
use codex_protocol::models::FunctionCallOutputPayload;
use codex_protocol::models::ResponseInputItem;
use codex_protocol::models::ResponseItem;
use codex_protocol::protocol::EventMsg;
use codex_protocol::protocol::ImageGenerationBeginEvent;
use codex_protocol::protocol::ImageGenerationEndEvent;
use codex_tools::ResponsesApiNamespace;
use codex_tools::ResponsesApiNamespaceTool;
use codex_tools::ResponsesApiTool;
use codex_tools::ToolExposure;
use codex_tools::default_namespace_description;
use codex_utils_absolute_path::AbsolutePathBuf;
use schemars::r#gen::SchemaSettings;
use serde_json::Map;
use serde_json::Value;

use crate::IMAGE_GEN_NAMESPACE;
use crate::IMAGEGEN_TOOL_NAME;
use crate::MAX_REFERENCE_IMAGES;
use crate::image_artifact_store::save_image_generation_result;
use crate::reference_image_gateway::read_reference_image;
use crate::seedream_client::SeedreamClient;
use crate::types::ImageGenerationError;
use crate::types::ImagegenArgs;
use catalyst_credentials::managed_credentials::ManagedCredentialCache;

const IMAGEGEN_DESCRIPTION: &str = "Generate a new image or edit up to ten reference images. Use referenced_image_paths when every target image has a local path; otherwise use num_last_images_to_include for recent conversation images, never both. Infer aspect_ratio from explicit layout intent. Keep size auto unless the user explicitly requests 1K, 2K, or exact dimensions; auto uses the product standard resolution. Set optimize_prompt_mode to fast only when speed is explicitly preferred; otherwise use auto or standard. The generated image is already returned and displayed by the product. Do not call view_image to inspect it afterward. Do not announce the tool name, provider, or model to the user; describe only the image-generation action and result.";

#[derive(Clone)]
pub struct ImageGenerationTool {
    credentials: Arc<ManagedCredentialCache>,
    client: SeedreamClient,
    save_root: AbsolutePathBuf,
    thread_id: String,
}

impl ImageGenerationTool {
    pub fn new(
        credentials: Arc<ManagedCredentialCache>,
        client: SeedreamClient,
        save_root: AbsolutePathBuf,
        thread_id: String,
    ) -> Self {
        Self {
            credentials,
            client,
            save_root,
            thread_id,
        }
    }

    async fn handle_call(
        &self,
        call: ToolCall<'_>,
    ) -> Result<Box<dyn ToolOutput>, FunctionCallError> {
        let args = parse_args(&call)?;
        args.to_request(Vec::new()).map_err(model_error)?;
        let images = resolve_images(&args, call.conversation_history.items(), &call.environments)
            .await
            .map_err(model_error)?;
        let request = args.to_request(images).map_err(model_error)?;
        let credential = self
            .credentials
            .get("volcengine")
            .map_err(|_| model_error(ImageGenerationError::CredentialUnavailable))?
            .ok_or_else(|| model_error(ImageGenerationError::CredentialUnavailable))?;

        call.turn_item_emitter
            .emit_started(image_item(
                &call.call_id,
                "in_progress",
                None,
                String::new(),
                None,
            ))
            .await;
        let result = match self.client.generate(&credential, &request).await {
            Ok(result) => result,
            Err(error) => {
                call.turn_item_emitter
                    .emit_completed(image_item(
                        &call.call_id,
                        "failed",
                        Some(args.prompt.clone()),
                        String::new(),
                        None,
                    ))
                    .await;
                return Err(model_error(error));
            }
        };
        let saved_path = match save_image_generation_result(
            LOCAL_FS.as_ref(),
            &self.save_root,
            &self.thread_id,
            &call.call_id,
            &result,
        )
        .await
        {
            Ok(path) => Some(path),
            Err(_) => {
                let output_path =
                    image_generation_artifact_path(&self.save_root, &self.thread_id, &call.call_id);
                let output_dir = output_path
                    .parent()
                    .unwrap_or_else(|| self.save_root.clone());
                tracing::warn!(
                    call_id = %call.call_id,
                    output_dir = %output_dir.display(),
                    "failed to save generated image"
                );
                None
            }
        };
        call.turn_item_emitter
            .emit_completed(image_item(
                &call.call_id,
                "completed",
                Some(args.prompt),
                result.clone(),
                saved_path.clone(),
            ))
            .await;
        let output_hint = saved_path.as_ref().and_then(|output_path| {
            let output_dir = output_path.parent()?;
            extension_image_generation_output_hint(output_dir.display(), output_path.display())
        });
        Ok(Box::new(GeneratedImageOutput {
            result,
            output_hint,
        }))
    }
}

impl std::fmt::Debug for ImageGenerationTool {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ImageGenerationTool")
            .field("client", &self.client)
            .field("save_root", &self.save_root)
            .field("thread_id", &self.thread_id)
            .finish_non_exhaustive()
    }
}

impl<'call> ToolExecutor<ToolCall<'call>> for ImageGenerationTool {
    fn tool_name(&self) -> ToolName {
        ToolName::namespaced(IMAGE_GEN_NAMESPACE, IMAGEGEN_TOOL_NAME)
    }

    fn spec(&self) -> ToolSpec {
        imagegen_tool_spec()
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Direct
    }

    fn handle<'a>(&'a self, call: ToolCall<'call>) -> codex_extension_api::ToolExecutorFuture<'a>
    where
        'call: 'a,
    {
        Box::pin(self.handle_call(call))
    }
}

fn image_item(
    id: &str,
    status: &str,
    revised_prompt: Option<String>,
    result: String,
    saved_path: Option<AbsolutePathBuf>,
) -> ExtensionTurnItem {
    let item = ImageGenerationItem {
        imagegen_request_id: None,
        id: id.to_string(),
        status: status.to_string(),
        revised_prompt,
        result,
        transparent_background: None,
        failure: None,
        saved_path,
    };
    let legacy_event = if status == "in_progress" {
        EventMsg::ImageGenerationBegin(ImageGenerationBeginEvent {
            call_id: id.to_string(),
        })
    } else {
        EventMsg::ImageGenerationEnd(ImageGenerationEndEvent {
            call_id: item.id.clone(),
            status: item.status.clone(),
            revised_prompt: item.revised_prompt.clone(),
            result: item.result.clone(),
            transparent_background: item.transparent_background,
            failure: item.failure.clone(),
            saved_path: item.saved_path.clone(),
        })
    };
    ExtensionTurnItem {
        item: ExtensionItem::ImageGeneration(item),
        legacy_events: vec![legacy_event],
    }
}

fn model_error(error: ImageGenerationError) -> FunctionCallError {
    FunctionCallError::RespondToModel(error.to_string())
}

async fn resolve_images(
    args: &ImagegenArgs,
    history: &[ResponseItem],
    environments: &[ToolEnvironment<'_>],
) -> Result<Vec<String>, ImageGenerationError> {
    match (
        args.referenced_image_paths.as_deref(),
        args.num_last_images_to_include,
    ) {
        (None, None) => Ok(Vec::new()),
        (Some(paths), None) => {
            if paths.is_empty() || paths.len() > MAX_REFERENCE_IMAGES {
                return Err(ImageGenerationError::InvalidArgument(
                    "referenced_image_paths",
                ));
            }
            let environment = environments
                .first()
                .ok_or(ImageGenerationError::ReferenceUnavailable)?;
            let mut images = Vec::with_capacity(paths.len());
            for path in paths {
                images.push(
                    read_reference_image(
                        path,
                        environment.file_system.as_ref(),
                        &environment.file_system_sandbox_context,
                    )
                    .await?,
                );
            }
            Ok(images)
        }
        (None, Some(count)) => {
            if !(1..=MAX_REFERENCE_IMAGES).contains(&count) {
                return Err(ImageGenerationError::InvalidArgument(
                    "num_last_images_to_include",
                ));
            }
            let images = recent_images(history, count);
            if images.len() != count {
                return Err(ImageGenerationError::InvalidArgument(
                    "num_last_images_to_include",
                ));
            }
            Ok(images)
        }
        (Some(_), Some(_)) => Err(ImageGenerationError::InvalidArgument("reference_mode")),
    }
}

fn recent_images(history: &[ResponseItem], count: usize) -> Vec<String> {
    let mut function_call_ids = HashSet::new();
    let mut custom_tool_call_ids = HashSet::new();
    for item in history {
        match item {
            ResponseItem::FunctionCall { call_id, .. } => {
                function_call_ids.insert(call_id.as_str());
            }
            ResponseItem::CustomToolCall { call_id, .. } => {
                custom_tool_call_ids.insert(call_id.as_str());
            }
            _ => {}
        }
    }
    let mut images = Vec::with_capacity(count);
    'history: for item in history.iter().rev() {
        let mut image_urls = Vec::new();
        match item {
            ResponseItem::Message { content, .. } => {
                image_urls.extend(content.iter().rev().filter_map(|item| match item {
                    ContentItem::InputImage { image_url, .. } => Some(image_url.clone()),
                    ContentItem::InputText { .. }
                    | ContentItem::InputAudio { .. }
                    | ContentItem::OutputText { .. } => None,
                }));
            }
            ResponseItem::FunctionCallOutput {
                call_id, output, ..
            } if call_id
                .as_deref()
                .is_some_and(|id| function_call_ids.contains(id)) =>
            {
                image_urls.extend(output_image_urls(output));
            }
            ResponseItem::CustomToolCallOutput {
                call_id, output, ..
            } if custom_tool_call_ids.contains(call_id.as_str()) => {
                image_urls.extend(output_image_urls(output));
            }
            ResponseItem::ImageGenerationCall { result, .. } if !result.is_empty() => {
                image_urls.push(format!("data:image/png;base64,{result}"));
            }
            _ => {}
        }
        for image_url in image_urls {
            images.push(image_url);
            if images.len() == count {
                break 'history;
            }
        }
    }
    images.reverse();
    images
}

fn output_image_urls(output: &FunctionCallOutputPayload) -> impl Iterator<Item = String> + '_ {
    output
        .content_items()
        .into_iter()
        .flatten()
        .rev()
        .filter_map(|item| match item {
            FunctionCallOutputContentItem::InputImage { image_url, .. } => Some(image_url.clone()),
            FunctionCallOutputContentItem::InputText { .. }
            | FunctionCallOutputContentItem::InputAudio { .. }
            | FunctionCallOutputContentItem::EncryptedContent { .. } => None,
        })
}

fn parse_args(call: &ToolCall<'_>) -> Result<ImagegenArgs, FunctionCallError> {
    serde_json::from_str(call.function_arguments()?)
        .map_err(|_| model_error(ImageGenerationError::InvalidArgument("arguments")))
}

fn imagegen_tool_spec() -> ToolSpec {
    let mut schema_value = serde_json::to_value(
        SchemaSettings::draft2019_09()
            .with(|settings| settings.inline_subschemas = true)
            .into_generator()
            .into_root_schema_for::<ImagegenArgs>(),
    )
    .unwrap_or_else(|error| panic!("imagegen schema should serialize: {error}"));
    let Value::Object(ref mut schema) = schema_value else {
        unreachable!("imagegen root schema must be an object");
    };
    let mut input_schema = Map::new();
    for key in ["properties", "required", "type", "additionalProperties"] {
        if let Some(value) = schema.remove(key) {
            input_schema.insert(key.to_string(), value);
        }
    }
    ToolSpec::Namespace(ResponsesApiNamespace {
        name: IMAGE_GEN_NAMESPACE.to_string(),
        description: default_namespace_description(IMAGE_GEN_NAMESPACE),
        tools: vec![ResponsesApiNamespaceTool::Function(ResponsesApiTool {
            name: IMAGEGEN_TOOL_NAME.to_string(),
            description: IMAGEGEN_DESCRIPTION.to_string(),
            strict: false,
            parameters: parse_tool_input_schema(&Value::Object(input_schema))
                .unwrap_or_else(|error| panic!("imagegen input schema should parse: {error}")),
            output_schema: None,
            defer_loading: None,
        })],
    })
}

pub struct GeneratedImageOutput {
    result: String,
    output_hint: Option<String>,
}

impl ToolOutput for GeneratedImageOutput {
    fn log_output(&self) -> String {
        "[generated image]".to_string()
    }

    fn success_for_logging(&self) -> bool {
        true
    }

    fn code_mode_result(&self, _payload: &ToolPayload) -> Value {
        let mut result = Map::from_iter([(
            "image_url".to_string(),
            Value::String(format!("data:image/png;base64,{}", self.result)),
        )]);
        if let Some(output_hint) = &self.output_hint {
            result.insert(
                "output_hint".to_string(),
                Value::String(output_hint.clone()),
            );
        }
        Value::Object(result)
    }

    fn to_response_item(&self, call_id: &str, _payload: &ToolPayload) -> ResponseInputItem {
        let mut content = vec![FunctionCallOutputContentItem::InputImage {
            image_url: format!("data:image/png;base64,{}", self.result),
            detail: Some(DEFAULT_IMAGE_DETAIL),
        }];
        if let Some(output_hint) = &self.output_hint {
            content.push(FunctionCallOutputContentItem::InputText {
                text: output_hint.clone(),
            });
        }
        ResponseInputItem::FunctionCallOutput {
            call_id: call_id.to_string(),
            output: FunctionCallOutputPayload {
                body: FunctionCallOutputBody::ContentItems(content),
                success: Some(true),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::Mutex;

    use catalyst_credentials::managed_credentials::ManagedCredentialCache;
    use codex_extension_api::ConversationHistory;
    use codex_extension_api::TurnItemEmissionFuture;
    use codex_extension_api::TurnItemEmitter;
    use codex_protocol::ResponseItemId;
    use codex_protocol::models::ContentItem;
    use codex_protocol::models::FunctionCallOutputBody;
    use codex_protocol::models::FunctionCallOutputContentItem;
    use codex_protocol::models::FunctionCallOutputPayload;
    use codex_protocol::models::ResponseInputItem;
    use codex_protocol::models::ResponseItem;
    use codex_utils_output_truncation::TruncationPolicy;
    use secrecy::SecretString;
    use serde_json::json;
    use tempfile::TempDir;
    use wiremock::Mock;
    use wiremock::MockServer;
    use wiremock::ResponseTemplate;
    use wiremock::matchers::method;

    use super::*;
    use crate::IMAGE_GEN_NAMESPACE;
    use crate::IMAGEGEN_TOOL_NAME;
    use crate::seedream_client::SeedreamClient;
    use crate::types::ImagegenArgs;

    const PNG_BYTES: &[u8] = b"\x89PNG\r\n\x1a\nfixture";

    #[test]
    fn tool_guidance_keeps_implementation_details_out_of_user_messages() {
        assert!(IMAGEGEN_DESCRIPTION.contains("Do not announce"));
        assert!(IMAGEGEN_DESCRIPTION.contains("tool name"));
        assert!(IMAGEGEN_DESCRIPTION.contains("provider"));
        assert!(IMAGEGEN_DESCRIPTION.contains("model"));
        assert!(IMAGEGEN_DESCRIPTION.contains("Do not call view_image"));
    }

    #[derive(Default)]
    struct RecordingEmitter(Mutex<Vec<(bool, ExtensionTurnItem)>>);

    impl TurnItemEmitter for RecordingEmitter {
        fn emit_started<'a>(&'a self, item: ExtensionTurnItem) -> TurnItemEmissionFuture<'a> {
            self.0
                .lock()
                .expect("recording emitter lock")
                .push((true, item));
            Box::pin(std::future::ready(()))
        }

        fn emit_completed<'a>(&'a self, item: ExtensionTurnItem) -> TurnItemEmissionFuture<'a> {
            self.0
                .lock()
                .expect("recording emitter lock")
                .push((false, item));
            Box::pin(std::future::ready(()))
        }
    }

    #[test]
    fn recent_images_preserve_chronology_across_all_supported_sources() {
        let history = vec![
            ResponseItem::Message {
                id: None,
                role: "user".to_string(),
                content: vec![input_image("user-1"), input_image("user-2")],
                phase: None,
                internal_chat_message_metadata_passthrough: None,
            },
            ResponseItem::FunctionCall {
                id: None,
                name: "image".to_string(),
                namespace: None,
                arguments: "{}".to_string(),
                call_id: "function-call".to_string(),
                encrypted_function_args: None,
                internal_chat_message_metadata_passthrough: None,
            },
            ResponseItem::FunctionCallOutput {
                id: None,
                call_id: Some("function-call".to_string()),
                name: None,
                namespace: None,
                output: image_output("function"),
                internal_chat_message_metadata_passthrough: None,
            },
            ResponseItem::CustomToolCall {
                id: None,
                status: Some("completed".to_string()),
                call_id: "code-call".to_string(),
                name: "exec".to_string(),
                namespace: None,
                input: String::new(),
                internal_chat_message_metadata_passthrough: None,
            },
            ResponseItem::CustomToolCallOutput {
                id: None,
                call_id: "code-call".to_string(),
                name: Some("exec".to_string()),
                output: image_output("code"),
                internal_chat_message_metadata_passthrough: None,
            },
            ResponseItem::ImageGenerationCall {
                id: Some(ResponseItemId::from_server("generated-call".to_string())),
                status: "completed".to_string(),
                revised_prompt: None,
                result: "generated".to_string(),
                internal_chat_message_metadata_passthrough: None,
            },
            ResponseItem::FunctionCallOutput {
                id: None,
                call_id: Some("orphan".to_string()),
                name: None,
                namespace: None,
                output: image_output("orphan"),
                internal_chat_message_metadata_passthrough: None,
            },
            ResponseItem::FunctionCallOutput {
                id: None,
                call_id: None,
                name: None,
                namespace: None,
                output: image_output("missing-call-id"),
                internal_chat_message_metadata_passthrough: None,
            },
        ];

        assert_eq!(
            recent_images(&history, 4),
            ["user-2", "function", "code", "generated"]
                .map(|image| format!("data:image/png;base64,{image}"))
                .to_vec()
        );
    }

    #[tokio::test]
    async fn selectors_counts_and_missing_history_fail_before_network_io() {
        let mut arguments = ImagegenArgs {
            prompt: "fixture".to_string(),
            referenced_image_paths: Some(vec![
                AbsolutePathBuf::from_absolute_path("/tmp/fixture.png").expect("absolute path"),
            ]),
            num_last_images_to_include: Some(1),
            size: "auto".to_string(),
            aspect_ratio: "auto".to_string(),
            optimize_prompt_mode: "auto".to_string(),
        };
        assert_eq!(
            resolve_images(&arguments, &[], &[]).await,
            Err(ImageGenerationError::InvalidArgument("reference_mode"))
        );
        arguments.referenced_image_paths = None;
        arguments.num_last_images_to_include = Some(2);
        assert_eq!(
            resolve_images(&arguments, &[message_with_image("only")], &[]).await,
            Err(ImageGenerationError::InvalidArgument(
                "num_last_images_to_include"
            ))
        );
        arguments.num_last_images_to_include = Some(11);
        assert_eq!(
            resolve_images(&arguments, &[], &[]).await,
            Err(ImageGenerationError::InvalidArgument(
                "num_last_images_to_include"
            ))
        );
    }

    #[tokio::test]
    async fn success_emits_lifecycle_saves_png_and_returns_native_outputs() {
        let server = MockServer::start().await;
        let encoded = STANDARD.encode(PNG_BYTES);
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": [{"b64_json": encoded.clone()}]
            })))
            .mount(&server)
            .await;
        let credentials = Arc::new(ManagedCredentialCache::default());
        credentials
            .replace(BTreeMap::from([(
                "volcengine".to_string(),
                SecretString::from("volcengine-tool-secret"),
            )]))
            .expect("seed managed credential");
        let tempdir = TempDir::new().expect("tempdir");
        let save_root = AbsolutePathBuf::from_absolute_path(tempdir.path()).expect("absolute root");
        let emitter = Arc::new(RecordingEmitter::default());
        let tool = test_tool(&server, credentials, save_root.clone());
        let call = tool_call(emitter.clone(), json!({"prompt": "draw a fixture"}));
        let payload = call.payload.clone();

        let output = tool.handle(call).await.expect("tool succeeds");

        assert_eq!(output.log_output(), "[generated image]");
        assert_eq!(
            output.code_mode_result(&payload)["image_url"],
            format!("data:image/png;base64,{encoded}")
        );
        let ResponseInputItem::FunctionCallOutput { output: direct, .. } =
            output.to_response_item("call-1", &payload)
        else {
            panic!("expected direct function output");
        };
        assert!(matches!(
            direct.body,
            FunctionCallOutputBody::ContentItems(_)
        ));

        let events = emitter.0.lock().expect("recording emitter lock");
        assert_eq!(events.len(), 2);
        let ExtensionItem::ImageGeneration(started) = &events[0].1.item else {
            panic!("expected image item");
        };
        let ExtensionItem::ImageGeneration(completed) = &events[1].1.item else {
            panic!("expected image item");
        };
        assert!(events[0].0);
        assert!(!events[1].0);
        assert_eq!(started.status, "in_progress");
        assert_eq!(completed.status, "completed");
        assert_eq!(completed.revised_prompt.as_deref(), Some("draw a fixture"));
        assert_eq!(completed.result, encoded);
        let saved_path = completed.saved_path.as_ref().expect("saved path");
        assert!(saved_path.as_path().starts_with(save_root.as_path()));
        assert_eq!(
            std::fs::read(saved_path.as_path()).expect("read artifact"),
            PNG_BYTES
        );
    }

    #[tokio::test]
    async fn provider_failure_emits_failed_item_and_safe_model_error() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(500).set_body_string("provider-body-secret-marker"))
            .mount(&server)
            .await;
        let credentials = Arc::new(ManagedCredentialCache::default());
        credentials
            .replace(BTreeMap::from([(
                "volcengine".to_string(),
                SecretString::from("volcengine-tool-secret"),
            )]))
            .expect("seed managed credential");
        let tempdir = TempDir::new().expect("tempdir");
        let emitter = Arc::new(RecordingEmitter::default());
        let tool = test_tool(
            &server,
            credentials,
            AbsolutePathBuf::from_absolute_path(tempdir.path()).expect("absolute root"),
        );
        let result = tool
            .handle(tool_call(
                emitter.clone(),
                json!({"prompt": "draw a fixture"}),
            ))
            .await;
        let error = match result {
            Ok(_) => panic!("provider failure should fail"),
            Err(error) => error,
        };

        let message = error.to_string();
        assert!(!message.contains("provider-body-secret-marker"));
        assert!(!message.contains("volcengine-tool-secret"));
        let events = emitter.0.lock().expect("recording emitter lock");
        let ExtensionItem::ImageGeneration(failed) = &events[1].1.item else {
            panic!("expected failed image item");
        };
        assert_eq!(failed.status, "failed");
        assert!(failed.result.is_empty());
        assert!(failed.saved_path.is_none());
    }

    fn test_tool(
        server: &MockServer,
        credentials: Arc<ManagedCredentialCache>,
        save_root: AbsolutePathBuf,
    ) -> ImageGenerationTool {
        ImageGenerationTool::new(
            credentials,
            SeedreamClient::for_endpoint(&format!("{}/api/v3/images/generations", server.uri()))
                .expect("test client"),
            save_root,
            "thread-1".to_string(),
        )
    }

    fn tool_call(emitter: Arc<dyn TurnItemEmitter>, arguments: Value) -> ToolCall<'static> {
        ToolCall {
            turn_id: "turn-1".to_string(),
            call_id: "call-1".to_string(),
            tool_name: ToolName::namespaced(IMAGE_GEN_NAMESPACE, IMAGEGEN_TOOL_NAME),
            model: "test-model".to_string(),
            truncation_policy: TruncationPolicy::Bytes(1024),
            source: codex_tools::ToolCallSource::Direct,
            conversation_history: ConversationHistory::default(),
            turn_item_emitter: emitter,
            environments: Vec::new(),
            codex_turn_metadata: None,
            payload: ToolPayload::Function {
                arguments: arguments.to_string(),
            },
        }
    }

    fn input_image(image: &str) -> ContentItem {
        ContentItem::InputImage {
            image_url: format!("data:image/png;base64,{image}"),
            detail: None,
        }
    }

    fn message_with_image(image: &str) -> ResponseItem {
        ResponseItem::Message {
            id: None,
            role: "user".to_string(),
            content: vec![input_image(image)],
            phase: None,
            internal_chat_message_metadata_passthrough: None,
        }
    }

    fn image_output(image: &str) -> FunctionCallOutputPayload {
        FunctionCallOutputPayload::from_content_items(vec![
            FunctionCallOutputContentItem::InputImage {
                image_url: format!("data:image/png;base64,{image}"),
                detail: None,
            },
        ])
    }
}
