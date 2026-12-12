// Boundary: PPT Pro deterministic input ingestion; copies validated user files into a thread-owned
// workspace without deciding presentation content or invoking the agent runtime.

use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, Write},
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::{
    FRAME_PACK_MANIFEST, PptOwnerContext, PptProError, PptProStore, TemplateKind,
    model::supported_reference_extension, validate_frame_pack,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PptMaterializationPlacement {
    AccountThread,
    ExternalProject { project_id: String },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PptMaterializationContext {
    thread_owner: PptOwnerContext,
    placement: PptMaterializationPlacement,
}

impl PptMaterializationContext {
    pub fn account_thread(thread_owner: PptOwnerContext) -> Self {
        Self {
            thread_owner,
            placement: PptMaterializationPlacement::AccountThread,
        }
    }

    pub fn external_project(thread_owner: PptOwnerContext, project_id: impl Into<String>) -> Self {
        Self {
            thread_owner,
            placement: PptMaterializationPlacement::ExternalProject {
                project_id: project_id.into(),
            },
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SmartDesignSurface {
    #[default]
    Auto,
    Light,
    Dark,
}

pub(crate) const MAX_TEMPLATE_SOURCE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_REFERENCE_BYTES: u64 = 100 * 1024 * 1024;
#[cfg(any(target_os = "macos", test))]
const MACOS_SF_DATALESS: u32 = 0x4000_0000;
pub const OOXML_PRECHECK_VERSION: &str = "OOXML_PRECHECK_V1";
pub const MAX_OOXML_ENTRIES: usize = 10_000;
pub const MAX_OOXML_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_OOXML_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;
pub const MAX_OOXML_COMPRESSION_RATIO: u64 = 200;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TemplateSelection {
    #[serde(rename_all = "camelCase")]
    SmartDesign {
        #[serde(default)]
        surface: SmartDesignSurface,
    },
    // The enum-level rename_all covers variant names only — it never reached this field, so the
    // wire form expected `template_id` while every client sends `templateId`. The struct variant
    // needs its own attribute. SmartDesign carries no fields and so decoded either way, which is
    // why picking a template was the exact condition that broke PPT Pro: the request failed to
    // deserialize at the route boundary, before any guard ran and before anything was logged.
    #[serde(rename_all = "camelCase")]
    Template { template_id: String },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MaterializedInputRole {
    Template,
    SourcePresentation,
    Reference,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterializedInput {
    pub role: MaterializedInputRole,
    pub original_name: String,
    pub relative_path: PathBuf,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template_identity: Option<MaterializedTemplateIdentity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_pack_identity: Option<MaterializedFramePackIdentity>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaterializedTemplateIdentity {
    pub template_id: String,
    pub kind: TemplateKind,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaterializedFramePackIdentity {
    pub source_sha256: String,
    pub compiler_version: String,
}

pub enum PptProInputSources<'a> {
    Create {
        template: &'a TemplateSelection,
        references: &'a [PathBuf],
    },
    ReviseExisting {
        source_pptx: &'a Path,
        references: &'a [PathBuf],
    },
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InputManifest {
    inputs: Vec<MaterializedInput>,
}

pub(crate) struct CopiedSource {
    pub sha256: String,
    pub size_bytes: u64,
}

pub(crate) fn copy_template_source(
    source: &Path,
    destination: &Path,
) -> Result<CopiedSource, PptProError> {
    if !source.is_absolute()
        || source
            .extension()
            .and_then(|extension| extension.to_str())
            .is_none_or(|extension| !extension.eq_ignore_ascii_case("pptx"))
    {
        return Err(PptProError::InvalidSource);
    }

    let source_metadata = fs::symlink_metadata(source).map_err(|_| PptProError::InvalidSource)?;
    if source_is_dataless(&source_metadata) {
        return Err(PptProError::SourceNotLocal);
    }
    if source_metadata.file_type().is_symlink()
        || !source_metadata.is_file()
        || source_metadata.len() == 0
        || source_metadata.len() > MAX_TEMPLATE_SOURCE_BYTES
    {
        return Err(PptProError::InvalidSource);
    }

    let mut input = File::open(source).map_err(|_| PptProError::InvalidSource)?;
    if !input
        .metadata()
        .map_err(|_| PptProError::InvalidSource)?
        .is_file()
    {
        return Err(PptProError::InvalidSource);
    }

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = options
        .open(destination)
        .map_err(crate::model::storage_io_error)?;

    let mut digest = Sha256::new();
    let mut size_bytes = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = input
            .read(&mut buffer)
            .map_err(|_| PptProError::InvalidSource)?;
        if read == 0 {
            break;
        }
        size_bytes = size_bytes
            .checked_add(read as u64)
            .ok_or(PptProError::InvalidSource)?;
        if size_bytes > MAX_TEMPLATE_SOURCE_BYTES {
            return Err(PptProError::InvalidSource);
        }
        digest.update(&buffer[..read]);
        output
            .write_all(&buffer[..read])
            .map_err(crate::model::storage_io_error)?;
    }
    output
        .flush()
        .and_then(|_| output.sync_all())
        .map_err(crate::model::storage_io_error)?;
    drop(output);

    validate_powerpoint_package(destination)?;
    Ok(CopiedSource {
        sha256: format!("{:x}", digest.finalize()),
        size_bytes,
    })
}

fn source_is_dataless(metadata: &fs::Metadata) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;

        macos_flags_are_dataless(metadata.st_flags())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = metadata;
        false
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_flags_are_dataless(flags: u32) -> bool {
    flags & MACOS_SF_DATALESS != 0
}

fn validate_powerpoint_package(path: &Path) -> Result<(), PptProError> {
    let file = File::open(path).map_err(|_| PptProError::InvalidSource)?;
    validate_powerpoint_reader(file)
}

pub fn preflight_powerpoint_bytes(bytes: &[u8]) -> Result<(), PptProError> {
    validate_powerpoint_reader(std::io::Cursor::new(bytes))
}

fn validate_powerpoint_reader<R: Read + Seek>(reader: R) -> Result<(), PptProError> {
    let mut archive = ZipArchive::new(reader).map_err(|_| PptProError::InvalidSource)?;
    if archive.len() > MAX_OOXML_ENTRIES {
        return Err(PptProError::InvalidSource);
    }
    let mut names = HashSet::with_capacity(archive.len());
    let mut total_bytes = 0_u64;
    let mut has_content_types = false;
    let mut has_presentation = false;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| PptProError::InvalidSource)?;
        let name = entry.name();
        if !safe_ooxml_entry_name(name) || !names.insert(name.to_owned()) {
            return Err(PptProError::InvalidSource);
        }
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170_000 == 0o120_000)
        {
            return Err(PptProError::InvalidSource);
        }
        total_bytes =
            validate_ooxml_entry_limits(entry.size(), entry.compressed_size(), total_bytes)?;
        has_content_types |= name == "[Content_Types].xml";
        has_presentation |= name == "ppt/presentation.xml";
    }
    if !has_content_types || !has_presentation {
        return Err(PptProError::InvalidSource);
    }
    Ok(())
}

fn validate_ooxml_entry_limits(
    size: u64,
    compressed: u64,
    total_before: u64,
) -> Result<u64, PptProError> {
    if size > MAX_OOXML_ENTRY_BYTES
        || (size > 0
            && (compressed == 0 || size > compressed.saturating_mul(MAX_OOXML_COMPRESSION_RATIO)))
    {
        return Err(PptProError::InvalidSource);
    }
    let total = total_before
        .checked_add(size)
        .ok_or(PptProError::InvalidSource)?;
    if total > MAX_OOXML_TOTAL_BYTES {
        return Err(PptProError::InvalidSource);
    }
    Ok(total)
}

fn safe_ooxml_entry_name(name: &str) -> bool {
    if name.is_empty()
        || name.contains('\0')
        || name.contains('\\')
        || name.starts_with('/')
        || name.as_bytes().get(1) == Some(&b':')
    {
        return false;
    }
    Path::new(name)
        .components()
        .all(|component| matches!(component, Component::Normal(_)))
}

pub fn materialize_inputs(
    _store: &PptProStore,
    _cwd: &Path,
    _sources: PptProInputSources<'_>,
) -> Result<Vec<MaterializedInput>, PptProError> {
    Err(PptProError::InputCopyFailed)
}

pub fn materialize_inputs_for_owner(
    store: &PptProStore,
    context: &PptMaterializationContext,
    cwd: &Path,
    sources: PptProInputSources<'_>,
) -> Result<Vec<MaterializedInput>, PptProError> {
    if &context.thread_owner != store.owner()
        || !matches!(
            context.placement,
            PptMaterializationPlacement::AccountThread
        )
    {
        return Err(PptProError::InputCopyFailed);
    }
    let cwd = safe_cwd(cwd)?;
    let final_root = cwd.join("ppt-pro-inputs");
    let staging_root = cwd.join(".ppt-pro-inputs.part");
    if final_root.exists() || staging_root.exists() {
        return Err(PptProError::InputCopyFailed);
    }
    create_private_dir(&staging_root)?;

    let result = (|| {
        let mut inputs = Vec::new();
        let references = match sources {
            PptProInputSources::Create {
                template,
                references,
            } => {
                if let TemplateSelection::Template { template_id } = template {
                    let template_dir = staging_root.join("template");
                    create_private_dir(&template_dir)?;
                    let pack_root = store.ready_frame_pack_path(template_id)?;
                    let stored = store
                        .list_templates()?
                        .into_iter()
                        .find(|stored| stored.record.id == *template_id)
                        .ok_or(PptProError::TemplateNotFound)?;
                    let validated = validate_frame_pack(
                        &pack_root,
                        Some(&stored.record.source_sha256),
                        Some(stored.record.size_bytes),
                    )?;
                    let destination = template_dir.join("frame-pack");
                    create_private_dir(&destination)?;
                    for relative in validated
                        .files
                        .iter()
                        .map(PathBuf::as_path)
                        .chain(std::iter::once(Path::new(FRAME_PACK_MANIFEST)))
                    {
                        let target = destination.join(relative);
                        if let Some(parent) = target.parent().filter(|parent| !parent.exists()) {
                            create_private_dir(parent)?;
                        }
                        copy_regular_file(&pack_root.join(relative), &target, u64::MAX, false)?;
                    }
                    let relative_path =
                        PathBuf::from("ppt-pro-inputs/template/frame-pack/frame-pack.json");
                    let input = MaterializedInput {
                        role: MaterializedInputRole::Template,
                        original_name: format!("{template_id}.frame-pack"),
                        relative_path,
                        sha256: stored.record.source_sha256.clone(),
                        size_bytes: stored.record.size_bytes,
                        template_identity: Some(MaterializedTemplateIdentity {
                            template_id: template_id.clone(),
                            kind: TemplateKind::Personal,
                        }),
                        frame_pack_identity: Some(MaterializedFramePackIdentity {
                            source_sha256: stored.record.source_sha256,
                            compiler_version: validated.compiler_version,
                        }),
                    };
                    inputs.push(input);
                }
                references
            }
            PptProInputSources::ReviseExisting {
                source_pptx,
                references,
            } => {
                let source_dir = staging_root.join("source");
                create_private_dir(&source_dir)?;
                let original_name = source_pptx
                    .file_name()
                    .and_then(|name| name.to_str())
                    .filter(|name| !name.is_empty())
                    .ok_or(PptProError::InputCopyFailed)?
                    .to_owned();
                let safe_name = sanitize_file_name(&original_name);
                let destination = source_dir.join(&safe_name);
                let copied =
                    copy_regular_file(source_pptx, &destination, MAX_TEMPLATE_SOURCE_BYTES, true)?;
                validate_powerpoint_package(&destination)?;
                inputs.push(MaterializedInput {
                    role: MaterializedInputRole::SourcePresentation,
                    original_name,
                    relative_path: PathBuf::from("ppt-pro-inputs/source").join(safe_name),
                    sha256: copied.sha256,
                    size_bytes: copied.size_bytes,
                    template_identity: None,
                    frame_pack_identity: None,
                });
                references
            }
        };

        if !references.is_empty() {
            create_private_dir(&staging_root.join("references"))?;
        }
        for (position, source) in references.iter().enumerate() {
            inputs.push(copy_reference(
                source,
                &staging_root,
                position.saturating_add(1),
            )?);
        }
        write_manifest_create_new(&staging_root.join("manifest.json"), &inputs)?;
        Ok::<_, PptProError>(inputs)
    })();

    match result {
        Ok(inputs) => {
            fs::rename(&staging_root, &final_root).map_err(crate::model::storage_io_error)?;
            Ok(inputs)
        }
        Err(error) => {
            let _ = fs::remove_dir_all(&staging_root);
            Err(error)
        }
    }
}

/// Immutable per-version template snapshot for authoring in an existing chat.
/// Repeated preparation verifies and reuses it instead of overwriting user work.
pub fn prepare_template_snapshot(
    store: &PptProStore,
    cwd: &Path,
    template_id: &str,
) -> Result<PathBuf, PptProError> {
    let pack = store.ready_frame_pack_path(template_id)?;
    let validated = validate_frame_pack(&pack, None, None)?;
    let cwd = safe_cwd(cwd)?;
    let root = cwd.join("ppt-templates");
    if !root.exists() {
        create_private_dir(&root)?;
    }
    let root = safe_cwd(&root)?;
    // Bind both source and compiled bytes, so rebuilding a template cannot replace
    // the resources of an existing deck.
    let digest = file_sha256(&pack.join(FRAME_PACK_MANIFEST))?;
    let destination = root.join(&digest);
    if destination.symlink_metadata().is_ok() {
        validate_frame_pack(
            &destination.join("ppt-pro-inputs/template/frame-pack"),
            Some(&validated.source_sha256),
            Some(validated.source_size_bytes),
        )?;
        if file_sha256(
            &destination
                .join("ppt-pro-inputs/template/frame-pack")
                .join(FRAME_PACK_MANIFEST),
        )? != digest
        {
            return Err(PptProError::InputCopyFailed);
        }
    } else {
        let staging = tempfile::Builder::new()
            .prefix(".prepare-")
            .tempdir_in(&root)
            .map_err(|_| PptProError::InputCopyFailed)?;
        materialize_inputs_for_owner(
            store,
            &PptMaterializationContext::account_thread(store.owner().clone()),
            staging.path(),
            PptProInputSources::Create {
                template: &TemplateSelection::Template {
                    template_id: template_id.to_owned(),
                },
                references: &[],
            },
        )?;
        fs::rename(staging.path(), &destination).map_err(|_| PptProError::InputCopyFailed)?;
    }
    destination
        .join("ppt-pro-inputs/template/frame-pack")
        .join(FRAME_PACK_MANIFEST)
        .strip_prefix(&cwd)
        .map(Path::to_path_buf)
        .map_err(|_| PptProError::InputCopyFailed)
}

fn file_sha256(path: &Path) -> Result<String, PptProError> {
    let mut source = File::open(path).map_err(|_| PptProError::InputCopyFailed)?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let count = source
            .read(&mut buffer)
            .map_err(|_| PptProError::InputCopyFailed)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn copy_reference(
    source: &Path,
    staging_root: &Path,
    position: usize,
) -> Result<MaterializedInput, PptProError> {
    validate_reference_extension(source)?;
    let original_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .ok_or(PptProError::InputCopyFailed)?
        .to_owned();
    let safe_name = sanitize_file_name(&original_name);
    let relative_path =
        PathBuf::from("ppt-pro-inputs/references").join(format!("{position:03}-{safe_name}"));
    let destination = staging_root
        .join("references")
        .join(format!("{position:03}-{safe_name}"));
    let copied = copy_regular_file(source, &destination, MAX_REFERENCE_BYTES, false)?;
    Ok(MaterializedInput {
        role: MaterializedInputRole::Reference,
        original_name,
        relative_path,
        sha256: copied.sha256,
        size_bytes: copied.size_bytes,
        template_identity: None,
        frame_pack_identity: None,
    })
}

fn copy_regular_file(
    source: &Path,
    destination: &Path,
    max_bytes: u64,
    require_pptx: bool,
) -> Result<CopiedSource, PptProError> {
    if !source.is_absolute() {
        return Err(PptProError::InputCopyFailed);
    }
    if require_pptx
        && source
            .extension()
            .and_then(|extension| extension.to_str())
            .is_none_or(|extension| !extension.eq_ignore_ascii_case("pptx"))
    {
        return Err(PptProError::InputCopyFailed);
    }
    let metadata = fs::symlink_metadata(source).map_err(|_| source_read_error(require_pptx))?;
    if source_is_dataless(&metadata) {
        return Err(PptProError::SourceNotLocal);
    }
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() == 0
        || metadata.len() > max_bytes
    {
        return Err(source_read_error(require_pptx));
    }

    let mut input = File::open(source).map_err(|_| source_read_error(require_pptx))?;
    let mut output = private_create_new(destination)?;
    let mut digest = Sha256::new();
    let mut size_bytes = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = input
            .read(&mut buffer)
            .map_err(|_| source_read_error(require_pptx))?;
        if read == 0 {
            break;
        }
        size_bytes = size_bytes
            .checked_add(read as u64)
            .ok_or_else(|| source_read_error(require_pptx))?;
        if size_bytes > max_bytes {
            return Err(source_read_error(require_pptx));
        }
        digest.update(&buffer[..read]);
        output
            .write_all(&buffer[..read])
            .map_err(crate::model::storage_io_error)?;
    }
    output
        .flush()
        .and_then(|_| output.sync_all())
        .map_err(crate::model::storage_io_error)?;
    Ok(CopiedSource {
        sha256: format!("{:x}", digest.finalize()),
        size_bytes,
    })
}

fn source_read_error(require_pptx: bool) -> PptProError {
    if require_pptx {
        PptProError::InvalidSource
    } else {
        PptProError::InputCopyFailed
    }
}

fn validate_reference_extension(source: &Path) -> Result<(), PptProError> {
    let extension = source
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .ok_or(PptProError::InputCopyFailed)?;
    if !supported_reference_extension(&extension) {
        return Err(PptProError::InputCopyFailed);
    }
    Ok(())
}

fn sanitize_file_name(value: &str) -> String {
    let mut safe = String::new();
    for character in value.chars().take(120) {
        if character.is_alphanumeric() || matches!(character, '.' | '-' | '_') {
            safe.push(character);
        } else if character.is_whitespace() {
            safe.push('-');
        } else {
            safe.push('_');
        }
    }
    let safe = safe.trim_matches(['.', '-', '_']);
    if safe.is_empty() {
        "reference".to_owned()
    } else {
        safe.to_owned()
    }
}

fn safe_cwd(cwd: &Path) -> Result<PathBuf, PptProError> {
    let metadata = fs::symlink_metadata(cwd).map_err(|_| PptProError::InputCopyFailed)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(PptProError::InputCopyFailed);
    }
    fs::canonicalize(cwd).map_err(|_| PptProError::InputCopyFailed)
}

fn write_bytes_create_new(path: &Path, bytes: &[u8]) -> Result<(), PptProError> {
    let mut file = private_create_new(path)?;
    file.write_all(bytes)
        .and_then(|_| file.flush())
        .and_then(|_| file.sync_all())
        .map_err(crate::model::storage_io_error)
}

fn private_create_new(path: &Path) -> Result<File, PptProError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map_err(crate::model::storage_io_error)
}

fn create_private_dir(path: &Path) -> Result<(), PptProError> {
    fs::create_dir(path).map_err(crate::model::storage_io_error)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(crate::model::storage_io_error)?;
    }
    Ok(())
}

fn write_manifest_create_new(path: &Path, inputs: &[MaterializedInput]) -> Result<(), PptProError> {
    let bytes = serde_json::to_vec_pretty(&InputManifest {
        inputs: inputs.to_vec(),
    })
    .map_err(|_| PptProError::InputCopyFailed)?;
    write_bytes_create_new(path, &bytes)
}

#[cfg(test)]
mod tests {
    use super::{
        MACOS_SF_DATALESS, MAX_OOXML_COMPRESSION_RATIO, MAX_OOXML_ENTRIES, MAX_OOXML_ENTRY_BYTES,
        MAX_OOXML_TOTAL_BYTES, OOXML_PRECHECK_VERSION, macos_flags_are_dataless,
        safe_ooxml_entry_name, validate_ooxml_entry_limits,
    };

    #[test]
    fn recognizes_only_the_macos_dataless_flag() {
        assert!(macos_flags_are_dataless(MACOS_SF_DATALESS));
        assert!(macos_flags_are_dataless(MACOS_SF_DATALESS | 0x20));
        assert!(!macos_flags_are_dataless(0));
        assert!(!macos_flags_are_dataless(0x20));
    }

    #[test]
    fn ooxml_precheck_v1_limits_and_path_rules_are_exact() {
        assert_eq!(OOXML_PRECHECK_VERSION, "OOXML_PRECHECK_V1");
        assert_eq!(MAX_OOXML_ENTRIES, 10_000);
        assert_eq!(MAX_OOXML_ENTRY_BYTES, 256 * 1024 * 1024);
        assert_eq!(MAX_OOXML_TOTAL_BYTES, 1024 * 1024 * 1024);
        assert_eq!(MAX_OOXML_COMPRESSION_RATIO, 200);
        assert!(!safe_ooxml_entry_name("../escape.xml"));
        assert!(!safe_ooxml_entry_name("/absolute.xml"));
        assert!(!safe_ooxml_entry_name("C:/drive.xml"));
        assert!(!safe_ooxml_entry_name("ppt\\slide.xml"));
        assert!(validate_ooxml_entry_limits(MAX_OOXML_ENTRY_BYTES + 1, 1, 0).is_err());
        assert!(validate_ooxml_entry_limits(201, 1, 0).is_err());
        assert!(validate_ooxml_entry_limits(1, 1, MAX_OOXML_TOTAL_BYTES).is_err());
    }
}
