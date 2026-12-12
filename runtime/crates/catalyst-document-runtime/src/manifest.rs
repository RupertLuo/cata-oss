use std::fs;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;

use serde::Deserialize;

use crate::DocumentRuntimeCode;
use crate::DocumentRuntimeError;

const MANIFEST_NAME: &str = "runtime-manifest.json";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeManifest {
    schema_version: u32,
    platform: String,
    node: NodeManifest,
    pandoc: PandocManifest,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NodeManifest {
    version: String,
    entrypoint: String,
    sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PandocManifest {
    version: String,
    entrypoint: String,
    sha256: String,
}

#[derive(Clone, Debug)]
pub struct DocumentRuntimePaths {
    root: PathBuf,
    node_exe: PathBuf,
    pandoc_exe: PathBuf,
    node_version: String,
    pandoc_version: String,
}

impl DocumentRuntimePaths {
    pub fn load(root: &Path) -> Result<Self, DocumentRuntimeError> {
        reject_reparse_point(root)?;
        let canonical_root = root.canonicalize().map_err(|_| manifest_invalid())?;
        if !canonical_root.is_dir() {
            return Err(manifest_invalid());
        }

        let manifest_path = root.join(MANIFEST_NAME);
        reject_reparse_point(&manifest_path)?;
        let manifest: RuntimeManifest =
            serde_json::from_slice(&fs::read(&manifest_path).map_err(|_| manifest_invalid())?)
                .map_err(|_| manifest_invalid())?;
        if manifest.schema_version != 1 || manifest.platform != expected_platform() {
            return Err(manifest_invalid());
        }
        if manifest.node.version.trim().is_empty() || manifest.pandoc.version.trim().is_empty() {
            return Err(manifest_invalid());
        }

        let node_exe = resolve_entrypoint(root, &canonical_root, &manifest.node.entrypoint)?;
        let pandoc_exe = resolve_entrypoint(root, &canonical_root, &manifest.pandoc.entrypoint)?;
        validate_digest(&manifest.node.sha256)?;
        validate_digest(&manifest.pandoc.sha256)?;

        Ok(Self {
            root: root.to_path_buf(),
            node_exe,
            pandoc_exe,
            node_version: manifest.node.version,
            pandoc_version: manifest.pandoc.version,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn node_exe(&self) -> &Path {
        &self.node_exe
    }

    pub fn pandoc_exe(&self) -> &Path {
        &self.pandoc_exe
    }

    pub fn node_version(&self) -> &str {
        &self.node_version
    }

    pub fn pandoc_version(&self) -> &str {
        &self.pandoc_version
    }
}

fn resolve_entrypoint(
    root: &Path,
    canonical_root: &Path,
    declared: &str,
) -> Result<PathBuf, DocumentRuntimeError> {
    if declared.is_empty() || declared.contains('\\') {
        return Err(manifest_invalid());
    }
    let relative = Path::new(declared);
    if relative.is_absolute()
        || relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(manifest_invalid());
    }

    let mut candidate = root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(part) = component else {
            return Err(manifest_invalid());
        };
        candidate.push(part);
        reject_reparse_point(&candidate)?;
    }
    if !candidate.is_file() {
        return Err(manifest_invalid());
    }
    let canonical = candidate.canonicalize().map_err(|_| manifest_invalid())?;
    if !canonical.starts_with(canonical_root) {
        return Err(manifest_invalid());
    }
    Ok(candidate)
}

fn validate_digest(expected: &str) -> Result<(), DocumentRuntimeError> {
    if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(manifest_invalid());
    }
    Ok(())
}

fn reject_reparse_point(path: &Path) -> Result<(), DocumentRuntimeError> {
    let metadata = fs::symlink_metadata(path).map_err(|_| manifest_invalid())?;
    if metadata.file_type().is_symlink() || is_windows_reparse_point(&metadata) {
        return Err(manifest_invalid());
    }
    Ok(())
}

#[cfg(windows)]
fn is_windows_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_windows_reparse_point(_metadata: &fs::Metadata) -> bool {
    false
}

const fn expected_platform() -> &'static str {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "windows-x64"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-arm64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "darwin-x64"
    } else {
        "unsupported"
    }
}

const fn manifest_invalid() -> DocumentRuntimeError {
    DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRuntimeManifestInvalid)
}
