//! Template resources for authoring in the current chat, plus legacy job read/cancel compatibility.
use super::*;
use catalyst_local_api::{
    ItemKindResource, ThreadResource, TurnStateResource,
    ppt_pro::{PptProChatAction, PptProChatRequest},
};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Component, Path},
};

// Matches the Runtime completed-artifact capture and content RPC byte limit.
const MAX_PPT_CHAT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_PPT_CHAT_BASE64_BYTES: usize = (MAX_PPT_CHAT_BYTES as usize).div_ceil(3) * 4;

impl LocalBackendCommandPort {
    async fn ppt_chat_thread(
        &self,
        expected: &ExpectedAccountAuthority,
        id: &str,
    ) -> Result<ThreadResource, PptProApiError> {
        match self
            .execute_for_account_authority(
                ApiCommand::ThreadRead {
                    thread_id: id.to_owned(),
                },
                expected.clone(),
            )
            .await
            .map_err(map_conversation_command_error)?
        {
            ApiCommandResult::Thread(thread) => Ok(thread),
            _ => Err(PptProApiError::ThreadInvalid),
        }
    }

    pub(super) async fn execute_ppt_pro_chat(
        &self,
        expected: ExpectedAccountAuthority,
        request: PptProChatRequest,
    ) -> Result<Value, PptProApiError> {
        if matches!(&request.operation, PptProChatAction::Start { .. }) {
            return Err(PptProApiError::InvalidRequest);
        }
        let store = self.capture_ppt_pro_store(&expected).await?;
        let origin = self.ppt_chat_thread(&expected, &request.thread_id).await?;
        // No recursively spawning dedicated PPT tasks from their own tools.
        if origin.thread_source.as_deref().is_some_and(|source| {
            source.starts_with("catalyst:ppt-pro")
                || source == PPT_PRO_TEMPLATE_COMPILE_THREAD_SOURCE
        }) {
            return Err(PptProApiError::ThreadInvalid);
        }
        let (request_id, cancel) = match request.operation {
            PptProChatAction::PrepareTemplate { template_id } => {
                let _authority = self
                    .lock_expected_account_authority(&expected)
                    .await
                    .map_err(|_| PptProApiError::AccountChanged)?;
                let path = catalyst_ppt_pro::prepare_template_snapshot(
                    &store,
                    Path::new(&origin.cwd),
                    &template_id,
                )
                .map_err(map_store_error)?;
                return Ok(
                    json!({"templateId":template_id, "framePack":path, "workspaceDirectory":path.ancestors().nth(4), "framePackDirectory":path.parent(), "skill":"catalyst-ppt-pro", "createdThread":false}),
                );
            }
            PptProChatAction::ListTemplates => {
                let templates = self.list_ppt_pro_templates().await?;
                return Ok(json!({"templates": templates, "smartDesign": true}));
            }
            // Legacy requests are rejected rather than creating a second workflow.
            // Existing accepted jobs remain readable/cancellable below.
            PptProChatAction::Start { .. } => return Err(PptProApiError::InvalidRequest),
            PptProChatAction::Status { request_id } => (request_id, false),
            PptProChatAction::Cancel { request_id } => (request_id, true),
        };
        let job = store
            .conversation_job(&origin.id, &request_id)
            .map_err(map_store_error)?
            .ok_or(PptProApiError::InvalidRequest)?;
        if cancel {
            let _authority = self
                .lock_expected_account_authority(&expected)
                .await
                .map_err(map_conversation_command_error)?;
            store
                .request_conversation_job_cancellation(&origin.id, &request_id)
                .await
                .map_err(map_store_error)?;
        }
        let cancellation_requested = store
            .conversation_job_cancelled(&origin.id, &request_id)
            .map_err(map_store_error)?
            || store
                .conversation_turn_cancelled(&origin.id, &job.origin_turn_id)
                .map_err(map_store_error)?;
        let Some(child_id) = job.child_thread_id else {
            if cancellation_requested {
                return Ok(json!({"requestId":request_id,"status":"interrupted","artifacts":[]}));
            }
            return Ok(
                json!({"requestId": request_id, "status": "startUncertain", "nextAction": "The request was claimed but no native task binding was confirmed. Do not silently retry with a new ID."}),
            );
        };
        let mut child = self.ppt_chat_thread(&expected, &child_id).await?;
        if child.thread_source.as_deref() != Some(PPT_PRO_THREAD_SOURCE) {
            return Err(PptProApiError::ThreadInvalid);
        }
        if cancel {
            if let Some(turn) = child
                .turns
                .last()
                .filter(|turn| turn.state == TurnStateResource::InProgress)
            {
                self.execute_for_account_authority(
                    ApiCommand::TurnInterrupt {
                        thread_id: child.id.clone(),
                        turn_id: turn.id.clone(),
                    },
                    expected.clone(),
                )
                .await
                .map_err(map_conversation_command_error)?;
                child = self.ppt_chat_thread(&expected, &child_id).await?;
            }
        }
        let Some(turn) = child.turns.last() else {
            return Ok(
                json!({"requestId": request_id, "threadId": child_id, "status": if cancellation_requested { "interrupted" } else { "preparing" }}),
            );
        };
        let status = match turn.state {
            TurnStateResource::InProgress => {
                if cancellation_requested {
                    "cancelling"
                } else {
                    "inProgress"
                }
            }
            TurnStateResource::Failed => "failed",
            TurnStateResource::Interrupted => "interrupted",
            TurnStateResource::Completed => "completed",
        };
        let output = turn
            .items
            .iter()
            .rev()
            .find(|item| item.kind == ItemKindResource::AgentMessage)
            .and_then(|item| item.text.as_deref())
            .unwrap_or("");
        let mut artifacts = Vec::new();
        if turn.state == TurnStateResource::Completed {
            if let ApiCommandResult::Artifacts(catalog) = self
                .execute_for_account_authority(ApiCommand::ArtifactCatalog, expected.clone())
                .await
                .map_err(map_conversation_command_error)?
            {
                for artifact in catalog.data.into_iter().filter(|artifact| {
                    artifact.completion_status == "complete"
                        && artifact.size > 0
                        && artifact.provenance.thread_id == child_id
                        && artifact.provenance.turn_id == turn.id
                        && artifact.name.to_lowercase().ends_with(".pptx")
                }) {
                    if artifact.size > MAX_PPT_CHAT_BYTES {
                        return Err(PptProApiError::ArtifactTooLarge);
                    }
                    // Artifact bytes are immutable and owned. Copy into the origin workspace so
                    // normal file links and the existing preview need no cross-task exception.
                    let result = self
                        .execute_for_account_authority(
                            ApiCommand::ArtifactContent {
                                artifact_id: artifact.id.clone(),
                            },
                            expected.clone(),
                        )
                        .await
                        .map_err(map_conversation_command_error)?;
                    if let ApiCommandResult::ArtifactContent(content) = result {
                        use base64::Engine;
                        if content.artifact_id != artifact.id
                            || content.digest != artifact.digest
                            || content.content_base64.len() > MAX_PPT_CHAT_BASE64_BYTES
                        {
                            return Err(PptProApiError::SourceInvalid);
                        }
                        let bytes = base64::engine::general_purpose::STANDARD
                            .decode(content.content_base64)
                            .map_err(|_| PptProApiError::SourceInvalid)?;
                        if bytes.len() as u64 != artifact.size
                            || format!("{:x}", sha2::Sha256::digest(&bytes)) != artifact.digest
                        {
                            return Err(PptProApiError::SourceInvalid);
                        }
                        let _authority = self
                            .lock_expected_account_authority(&expected)
                            .await
                            .map_err(map_conversation_command_error)?;
                        let path = copy_ppt_result(&origin.cwd, &bytes)?;
                        artifacts.push(json!({"id": artifact.id, "digest": content.digest, "name": artifact.name, "path": path, "sourceThreadId": child_id}));
                    }
                }
            }
        }
        Ok(
            json!({"requestId": request_id, "threadId": child_id, "status": if status == "completed" && artifacts.is_empty() { "completedWithoutDeck" } else { status }, "output": output.chars().take(16000).collect::<String>(), "artifacts": artifacts, "maxArtifactBytes": MAX_PPT_CHAT_BYTES, "deliveryNote": if status == "completed" && artifacts.is_empty() { Some("No complete deliverable PPTX was captured. Files must be explicitly linked in the final response and no larger than 32 MiB.") } else { None }, "pollAfterMs": if matches!(status, "inProgress" | "cancelling") { Some(5000) } else { None }}),
        )
    }
}

fn workspace_file(cwd: &str, input: &str) -> Result<std::path::PathBuf, PptProApiError> {
    let root = fs::canonicalize(cwd).map_err(|_| PptProApiError::SourceInvalid)?;
    let input = Path::new(input);
    let relative = if input.is_absolute() {
        input
            .strip_prefix(&root)
            .map_err(|_| PptProApiError::SourceInvalid)?
    } else {
        input
    };
    let mut path = root;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(PptProApiError::SourceInvalid);
        };
        path.push(name);
        if fs::symlink_metadata(&path)
            .map_err(|_| PptProApiError::SourceInvalid)?
            .file_type()
            .is_symlink()
        {
            return Err(PptProApiError::SourceInvalid);
        }
    }
    let meta = fs::metadata(&path).map_err(|_| PptProApiError::SourceInvalid)?;
    if meta.len() > MAX_PPT_CHAT_BYTES {
        return Err(PptProApiError::ArtifactTooLarge);
    }
    if !meta.is_file() {
        return Err(PptProApiError::SourceInvalid);
    }
    Ok(path)
}

fn copy_ppt_result(cwd: &str, bytes: &[u8]) -> Result<String, PptProApiError> {
    if bytes.len() as u64 > MAX_PPT_CHAT_BYTES {
        return Err(PptProApiError::ArtifactTooLarge);
    }
    catalyst_ppt_pro::preflight_powerpoint_bytes(bytes).map_err(map_store_error)?;
    let root = fs::canonicalize(cwd).map_err(|_| PptProApiError::SourceInvalid)?;
    let name = format!("presentation-{:x}.pptx", sha2::Sha256::digest(bytes));
    let path = root.join(name);
    let mut staging =
        tempfile::NamedTempFile::new_in(&root).map_err(|_| PptProApiError::StorageFull)?;
    staging
        .write_all(bytes)
        .and_then(|_| staging.as_file().sync_all())
        .map_err(|_| PptProApiError::StorageFull)?;
    match staging.persist_noclobber(&path) {
        Ok(_) => {}
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing =
                workspace_file(cwd, path.to_str().ok_or(PptProApiError::SourceInvalid)?)?;
            if fs::read(existing).map_err(|_| PptProApiError::SourceInvalid)? != bytes {
                return Err(PptProApiError::SourceInvalid);
            }
        }
        Err(_) => return Err(PptProApiError::StorageFull),
    }
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chat_file_limit_matches_runtime_content_limit_and_reports_oversized_files() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("oversized.pptx");
        fs::File::create(&file)
            .unwrap()
            .set_len(MAX_PPT_CHAT_BYTES + 1)
            .unwrap();
        assert_eq!(MAX_PPT_CHAT_BYTES, 33_554_432);
        assert_eq!(
            workspace_file(temp.path().to_str().unwrap(), "oversized.pptx").unwrap_err(),
            PptProApiError::ArtifactTooLarge
        );
        assert!(file.exists());
    }

    #[test]
    fn completed_deck_copy_is_content_addressed_and_never_overwrites_a_changed_file() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().to_str().unwrap();
        let bytes = include_bytes!("../../ppt-pro/assets/builtin-white-light-v1.pptx");
        let path = copy_ppt_result(cwd, bytes).unwrap();
        assert_eq!(copy_ppt_result(cwd, bytes).unwrap(), path);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        fs::write(&path, b"external change").unwrap();
        assert!(copy_ppt_result(cwd, bytes).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"external change");
        assert!(copy_ppt_result(cwd, b"not a PowerPoint file").is_err());
    }
}
