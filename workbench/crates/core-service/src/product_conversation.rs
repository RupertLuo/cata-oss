use std::path::{Path, PathBuf};

use catalyst_protocol::ThreadStartParams;
use thiserror::Error;

use crate::{LocalBackendCommandPort, RuntimeError};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ProductThreadStart {
    pub model_id: String,
    pub reasoning_effort: String,
    pub cwd: PathBuf,
    pub thread_source: String,
    // Stated by each product rather than defaulted here. A hard-coded profile silently
    // becomes whatever the first product needed, and the next one to use this path
    // inherits it without ever choosing — which for a widening profile is the wrong
    // direction to be wrong in. One of ":read-only", ":workspace", ":danger-full-access".
    pub permission_profile: &'static str,
}

impl LocalBackendCommandPort {
    pub(crate) async fn start_product_thread(
        &self,
        request: ProductThreadStart,
    ) -> Result<String, ProductConversationError> {
        let _authority = self.authority_transition_gate.lock().await;
        self.require_active()
            .map_err(|_| ProductConversationError::CommandRejected)?;
        let owner_access = self
            .require_owner_access()
            .map_err(|_| ProductConversationError::CommandRejected)?;
        self.require_ready_model(&request.model_id)
            .await
            .map_err(|_| ProductConversationError::CommandRejected)?;
        let store = self
            .workspace_store
            .as_ref()
            .ok_or(ProductConversationError::WorkspaceUnavailable)?;
        let cwd = validate_product_workspace(store.root(), &request.cwd)?;
        let thread = self
            .runtime
            .start_thread_with(
                ThreadStartParams::persistent()
                    .with_model("catalyst", request.model_id)
                    .with_reasoning_effort(request.reasoning_effort)
                    .with_cwd(cwd)
                    .with_permission_profile(request.permission_profile)
                    .with_thread_source(request.thread_source),
            )
            .await?;
        if self
            .bind_thread_owner(&thread.id, owner_access.as_ref())
            .is_err()
        {
            let _ = self.runtime.delete_thread(&thread.id).await;
            return Err(ProductConversationError::CommandRejected);
        }
        Ok(thread.id)
    }
}

fn validate_product_workspace(
    root: &Path,
    requested_cwd: &Path,
) -> Result<String, ProductConversationError> {
    let root =
        std::fs::canonicalize(root).map_err(|_| ProductConversationError::InvalidWorkspace)?;
    let metadata = std::fs::symlink_metadata(requested_cwd)
        .map_err(|_| ProductConversationError::InvalidWorkspace)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(ProductConversationError::InvalidWorkspace);
    }
    let cwd = std::fs::canonicalize(requested_cwd)
        .map_err(|_| ProductConversationError::InvalidWorkspace)?;
    let workspace = cwd
        .parent()
        .ok_or(ProductConversationError::InvalidWorkspace)?;
    if cwd.file_name().and_then(|name| name.to_str()) != Some("w")
        || workspace.parent() != Some(root.as_path())
    {
        return Err(ProductConversationError::InvalidWorkspace);
    }
    cwd.into_os_string()
        .into_string()
        .map_err(|_| ProductConversationError::InvalidWorkspace)
}

#[derive(Debug, Error)]
pub(crate) enum ProductConversationError {
    #[error("product conversation command was rejected")]
    CommandRejected,
    #[error("product conversation workspace is unavailable")]
    WorkspaceUnavailable,
    #[error("product conversation workspace is invalid")]
    InvalidWorkspace,
    #[error("product conversation runtime failed")]
    Runtime(#[from] RuntimeError),
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;
    use crate::ConversationWorkspaceStore;

    #[test]
    fn accepts_only_a_prepared_conversation_workspace() {
        let temp = TempDir::new().unwrap();
        let store = ConversationWorkspaceStore::new(temp.path().join("workspaces"));
        let prepared = store.prepare().unwrap();

        assert_eq!(
            validate_product_workspace(store.root(), prepared.cwd()).unwrap(),
            prepared.cwd().to_string_lossy()
        );
        assert!(matches!(
            validate_product_workspace(store.root(), store.root()),
            Err(ProductConversationError::InvalidWorkspace)
        ));
        assert!(matches!(
            validate_product_workspace(temp.path(), prepared.cwd()),
            Err(ProductConversationError::InvalidWorkspace)
        ));
    }
}
