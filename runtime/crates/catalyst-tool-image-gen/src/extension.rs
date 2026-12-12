use std::sync::Arc;

use codex_core::config::Config;
use codex_extension_api::ExtensionFuture;
use codex_extension_api::ExtensionRegistryBuilder;
use codex_extension_api::RuntimeExtension;
use codex_extension_api::ThreadLifecycleContributor;
use codex_extension_api::ThreadStartInput;
use codex_extension_api::ToolCall;
use codex_extension_api::ToolContributor;
use codex_extension_api::ToolExecutor;
use codex_utils_absolute_path::AbsolutePathBuf;

use crate::seedream_client::SeedreamClient;
use crate::tool::ImageGenerationTool;
use catalyst_credentials::managed_credentials::ManagedCredentialCache;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::error::IMAGE_GENERATION_UNAVAILABLE;

#[derive(Clone, Debug)]
struct ImageGenerationThreadConfig {
    save_root: AbsolutePathBuf,
}

#[derive(Clone, Debug)]
pub struct CatalystImageGenerationExtension {
    credentials: Arc<ManagedCredentialCache>,
    client: SeedreamClient,
}

impl CatalystImageGenerationExtension {
    pub fn new(credentials: Arc<ManagedCredentialCache>) -> CatalystResult<Self> {
        let client = SeedreamClient::production().map_err(|error| {
            CatalystError::new(
                IMAGE_GENERATION_UNAVAILABLE,
                error.to_string(),
                Some("Restart Catalyst Workbench and try again.".to_string()),
            )
        })?;
        Ok(Self {
            credentials,
            client,
        })
    }

    fn configure_thread(
        &self,
        thread_store: &codex_extension_api::ExtensionData,
        save_root: AbsolutePathBuf,
    ) {
        thread_store.insert(ImageGenerationThreadConfig { save_root });
    }
}

impl ThreadLifecycleContributor<Config> for CatalystImageGenerationExtension {
    fn on_thread_start<'a>(
        &'a self,
        input: ThreadStartInput<'a, Config>,
    ) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            self.configure_thread(input.thread_store, input.config.codex_home.clone());
        })
    }
}

impl ToolContributor for CatalystImageGenerationExtension {
    fn tools(
        &self,
        _session_store: &codex_extension_api::ExtensionData,
        thread_store: &codex_extension_api::ExtensionData,
    ) -> Vec<Arc<dyn for<'call> ToolExecutor<ToolCall<'call>>>> {
        let Some(config) = thread_store.get::<ImageGenerationThreadConfig>() else {
            return Vec::new();
        };
        vec![Arc::new(ImageGenerationTool::new(
            self.credentials.clone(),
            self.client.clone(),
            config.save_root.clone(),
            thread_store.level_id().to_string(),
        ))]
    }
}

impl RuntimeExtension<Config> for CatalystImageGenerationExtension {
    fn install(&self, builder: &mut ExtensionRegistryBuilder<Config>) {
        let extension = Arc::new(self.clone());
        builder.thread_lifecycle_contributor(extension.clone());
        builder.tool_contributor(extension);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use catalyst_credentials::managed_credentials::ManagedCredentialCache;
    use codex_extension_api::ExtensionData;
    use codex_utils_absolute_path::AbsolutePathBuf;

    use super::*;
    use crate::IMAGE_GEN_NAMESPACE;

    #[test]
    fn tool_is_fail_closed_until_thread_configuration_is_available() {
        let extension =
            CatalystImageGenerationExtension::new(Arc::new(ManagedCredentialCache::default()))
                .expect("image extension");
        let session = ExtensionData::new("session");
        let thread = ExtensionData::new("thread");

        assert!(extension.tools(&session, &thread).is_empty());

        let save_root = AbsolutePathBuf::from_absolute_path(std::env::temp_dir())
            .expect("absolute temporary directory");
        extension.configure_thread(&thread, save_root);
        let tools = extension.tools(&session, &thread);
        assert_eq!(tools.len(), 1);
        let tool_name = tools[0].tool_name();
        // `image_gen` is reserved by GPT-5.6; registering it 400s the whole request.
        assert_eq!(tool_name.namespace.as_deref(), Some(IMAGE_GEN_NAMESPACE));
        assert_ne!(tool_name.namespace.as_deref(), Some("image_gen"));
        // Product image generation is configured by the Runtime, independently of native
        // image-generation availability. Keep its wire identity stable for history replay.
        assert_eq!(tool_name.name, "imagegen");
    }
}
