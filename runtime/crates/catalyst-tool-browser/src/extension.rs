use std::sync::Arc;

use codex_core::config::Config;
use codex_extension_api::ExtensionRegistryBuilder;
use codex_extension_api::RuntimeExtension;
use codex_extension_api::ToolCall;
use codex_extension_api::ToolContributor;
use codex_extension_api::ToolExecutor;

use crate::BrowserToolConfig;
use crate::BrowserToolError;
use crate::tool::BrowserRunTool;

const AGENT_BROWSER_SESSION_PREFIX: &str = "catalyst-agent-browser";

fn browser_session(thread_id: &str) -> String {
    format!("{AGENT_BROWSER_SESSION_PREFIX}:{thread_id}")
}

#[derive(Clone, Debug)]
pub struct CatalystBrowserExtension {
    tool: Arc<BrowserRunTool>,
}

impl CatalystBrowserExtension {
    pub fn new(config: BrowserToolConfig) -> Result<Self, BrowserToolError> {
        Ok(Self {
            tool: Arc::new(BrowserRunTool::new(config)?),
        })
    }
}

impl ToolContributor for CatalystBrowserExtension {
    fn tools(
        &self,
        _session_store: &codex_extension_api::ExtensionData,
        thread_store: &codex_extension_api::ExtensionData,
    ) -> Vec<Arc<dyn for<'call> ToolExecutor<ToolCall<'call>>>> {
        vec![Arc::new(
            self.tool
                .scoped_to(browser_session(thread_store.level_id())),
        )]
    }
}

impl RuntimeExtension<Config> for CatalystBrowserExtension {
    fn install(&self, builder: &mut ExtensionRegistryBuilder<Config>) {
        builder.tool_contributor(Arc::new(self.clone()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_distinct_browser_sessions_for_threads() {
        assert_eq!(
            browser_session("thread-a"),
            "catalyst-agent-browser:thread-a"
        );
        assert_eq!(
            browser_session("thread-b"),
            "catalyst-agent-browser:thread-b"
        );
        assert_ne!(browser_session("thread-a"), browser_session("thread-b"));
    }
}
