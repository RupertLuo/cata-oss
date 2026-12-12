use codex_exec_server::ExecutorFileSystem;
use codex_exec_server::FileSystemSandboxContext;
use codex_exec_server::ReadFileOptions;
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_image::PromptImageMode;
use codex_utils_image::load_for_prompt_bytes;
use codex_utils_path_uri::PathUri;

use crate::MAX_REFERENCE_BYTES;
use crate::types::ImageGenerationError;

/// Reads through the selected environment's filesystem and preserves its sandbox.
pub(crate) async fn read_reference_image(
    path: &AbsolutePathBuf,
    file_system: &dyn ExecutorFileSystem,
    sandbox: &FileSystemSandboxContext,
) -> Result<String, ImageGenerationError> {
    let path_uri = PathUri::from_abs_path(path);
    let bytes = file_system
        .read_file(&path_uri, ReadFileOptions::default(), Some(sandbox))
        .await
        .map_err(|_| ImageGenerationError::ReferenceUnavailable)?;
    if bytes.len() > MAX_REFERENCE_BYTES {
        return Err(ImageGenerationError::ReferenceTooLarge);
    }
    let image = load_for_prompt_bytes(path.as_path(), bytes, PromptImageMode::Original)
        .map_err(|_| ImageGenerationError::ReferenceUnavailable)?;
    Ok(image.into_data_url())
}
