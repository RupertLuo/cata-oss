use std::io;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use codex_core::image_generation_artifact_path;
use codex_exec_server::CreateDirectoryOptions;
use codex_exec_server::ExecutorFileSystem;
use codex_exec_server::WriteFileOptions;
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_path_uri::PathUri;

/// Persists tool-produced PNG bytes at the existing native artifact location.
pub(crate) async fn save_image_generation_result(
    fs: &dyn ExecutorFileSystem,
    save_root: &AbsolutePathBuf,
    thread_id: &str,
    call_id: &str,
    result: &str,
) -> io::Result<AbsolutePathBuf> {
    let bytes = STANDARD
        .decode(result.trim().as_bytes())
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let path = image_generation_artifact_path(save_root, thread_id, call_id);
    if let Some(parent) = path.parent() {
        fs.create_directory(
            &PathUri::from_abs_path(&parent),
            CreateDirectoryOptions {
                recursive: true,
                follow_symlinks: true,
            },
            None,
        )
        .await?;
    }
    fs.write_file(
        &PathUri::from_abs_path(&path),
        bytes,
        WriteFileOptions::default(),
        None,
    )
    .await?;
    Ok(path)
}
