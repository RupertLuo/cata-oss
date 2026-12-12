// Boundary: PPT Pro deterministic Frame Pack validation; verifies portable compiler output and
// owns no semantic role selection, Runtime orchestration, Local API transport, or UI state.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Component, Path, PathBuf},
};

use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::{PptProError, TemplateRole};

pub const FRAME_PACK_SCHEMA: &str = "catalyst.ppt-template-frame-pack.v1";
pub const FRAME_PACK_COMPILER_VERSION: &str = "7";
pub const FRAME_PACK_MANIFEST: &str = "frame-pack.json";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidatedFramePack {
    pub root: PathBuf,
    pub source_sha256: String,
    pub source_size_bytes: u64,
    pub compiler_version: String,
    pub available_roles: Vec<TemplateRole>,
    pub files: Vec<PathBuf>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FramePackManifest {
    schema: String,
    compiler_version: String,
    source_pptx: SourceIdentity,
    slide_size: SlideSize,
    roles: Roles,
    native_structure: String,
    brand_profile: String,
    files: Vec<FileRow>,
    timings_ms: BTreeMap<String, u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceIdentity {
    sha256: String,
    size_bytes: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SlideSize {
    width_px: u64,
    height_px: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Roles {
    cover: Option<Frame>,
    body: Option<Frame>,
    toc: Option<Frame>,
    section: Option<Frame>,
    ending: Option<Frame>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Frame {
    source_slide: u64,
    master_key: String,
    layout_key: String,
    prototype: String,
    title_safe_area: Option<SafeArea>,
    content_safe_area: Option<SafeArea>,
    header_bottom: Option<f64>,
    protected_asset_sha256: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SafeArea {
    x: u64,
    y: u64,
    width: u64,
    height: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileRow {
    path: String,
    sha256: String,
    size_bytes: u64,
}

pub fn validate_frame_pack(
    root: &Path,
    expected_source_sha256: Option<&str>,
    expected_source_size_bytes: Option<u64>,
) -> Result<ValidatedFramePack, PptProError> {
    let root_meta = fs::symlink_metadata(root).map_err(|_| PptProError::FramePackInvalid)?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Err(PptProError::FramePackInvalid);
    }
    let bytes =
        fs::read(root.join(FRAME_PACK_MANIFEST)).map_err(|_| PptProError::FramePackInvalid)?;
    let manifest: FramePackManifest =
        serde_json::from_slice(&bytes).map_err(|_| PptProError::FramePackInvalid)?;
    if manifest.schema != FRAME_PACK_SCHEMA
        || manifest.compiler_version != FRAME_PACK_COMPILER_VERSION
        || !valid_sha256(&manifest.source_pptx.sha256)
        || manifest.source_pptx.size_bytes == 0
        || manifest.slide_size.width_px == 0
        || manifest.slide_size.height_px == 0
        || manifest.timings_ms.is_empty()
        || expected_source_sha256.is_some_and(|expected| expected != manifest.source_pptx.sha256)
        || expected_source_size_bytes
            .is_some_and(|expected| expected != manifest.source_pptx.size_bytes)
    {
        return Err(PptProError::FramePackInvalid);
    }

    let mut declared = BTreeMap::<PathBuf, &FileRow>::new();
    for row in &manifest.files {
        let relative = portable_path(&row.path)?;
        if row.size_bytes == 0
            || !valid_sha256(&row.sha256)
            || declared.insert(relative.clone(), row).is_some()
        {
            return Err(PptProError::FramePackInvalid);
        }
        let path = root.join(&relative);
        let metadata = fs::symlink_metadata(&path).map_err(|_| PptProError::FramePackInvalid)?;
        if metadata.file_type().is_symlink()
            || !metadata.is_file()
            || metadata.len() != row.size_bytes
            || sha256_file(&path)? != row.sha256
        {
            return Err(PptProError::FramePackInvalid);
        }
    }
    if declared.is_empty()
        || !declared.contains_key(&portable_path(&manifest.native_structure)?)
        || !declared.contains_key(&portable_path(&manifest.brand_profile)?)
    {
        return Err(PptProError::FramePackInvalid);
    }

    let mut available_roles = Vec::new();
    let mut source_slides = BTreeSet::new();
    validate_role(
        root,
        &declared,
        TemplateRole::Cover,
        manifest.roles.cover.as_ref(),
        true,
        manifest.slide_size.width_px,
        manifest.slide_size.height_px,
        &mut available_roles,
        &mut source_slides,
    )?;
    validate_role(
        root,
        &declared,
        TemplateRole::Body,
        manifest.roles.body.as_ref(),
        true,
        manifest.slide_size.width_px,
        manifest.slide_size.height_px,
        &mut available_roles,
        &mut source_slides,
    )?;
    for (role, frame) in [
        (TemplateRole::Toc, manifest.roles.toc.as_ref()),
        (TemplateRole::Section, manifest.roles.section.as_ref()),
        (TemplateRole::Ending, manifest.roles.ending.as_ref()),
    ] {
        validate_role(
            root,
            &declared,
            role,
            frame,
            false,
            manifest.slide_size.width_px,
            manifest.slide_size.height_px,
            &mut available_roles,
            &mut source_slides,
        )?;
    }

    let actual = collect_regular_files(root, root)?;
    let declared_paths = declared.keys().cloned().collect::<BTreeSet<_>>();
    if actual
        != declared_paths
            .into_iter()
            .chain([PathBuf::from(FRAME_PACK_MANIFEST)])
            .collect()
    {
        return Err(PptProError::FramePackInvalid);
    }
    Ok(ValidatedFramePack {
        root: root.to_path_buf(),
        source_sha256: manifest.source_pptx.sha256,
        source_size_bytes: manifest.source_pptx.size_bytes,
        compiler_version: manifest.compiler_version,
        available_roles,
        files: manifest
            .files
            .into_iter()
            .map(|row| PathBuf::from(row.path))
            .collect(),
    })
}

#[allow(clippy::too_many_arguments)]
fn validate_role(
    root: &Path,
    declared: &BTreeMap<PathBuf, &FileRow>,
    role: TemplateRole,
    frame: Option<&Frame>,
    required: bool,
    slide_width: u64,
    slide_height: u64,
    available: &mut Vec<TemplateRole>,
    source_slides: &mut BTreeSet<u64>,
) -> Result<(), PptProError> {
    let Some(frame) = frame else {
        return if required {
            Err(PptProError::FramePackInvalid)
        } else {
            Ok(())
        };
    };
    if frame.source_slide == 0
        || !source_slides.insert(frame.source_slide)
        || frame.master_key.trim().is_empty()
        || frame.layout_key.trim().is_empty()
        || frame
            .protected_asset_sha256
            .iter()
            .any(|digest| !valid_sha256(digest))
        || frame
            .protected_asset_sha256
            .iter()
            .collect::<BTreeSet<_>>()
            .len()
            != frame.protected_asset_sha256.len()
    {
        return Err(PptProError::FramePackInvalid);
    }
    let prototype = portable_path(&frame.prototype)?;
    if prototype.extension().and_then(|value| value.to_str()) != Some("svg")
        || !declared.contains_key(&prototype)
    {
        return Err(PptProError::FramePackInvalid);
    }
    for area in [&frame.title_safe_area, &frame.content_safe_area]
        .into_iter()
        .flatten()
    {
        if area.width == 0
            || area.height == 0
            || area
                .x
                .checked_add(area.width)
                .is_none_or(|value| value > slide_width)
            || area
                .y
                .checked_add(area.height)
                .is_none_or(|value| value > slide_height)
        {
            return Err(PptProError::FramePackInvalid);
        }
    }
    if matches!(role, TemplateRole::Cover) && frame.title_safe_area.is_none()
        || matches!(role, TemplateRole::Body)
            && (frame.title_safe_area.is_none()
                || frame.content_safe_area.is_none()
                || frame.header_bottom.is_none())
        || !matches!(role, TemplateRole::Cover | TemplateRole::Body)
            && frame.title_safe_area.is_none()
            && frame.content_safe_area.is_none()
        || !matches!(role, TemplateRole::Body) && frame.header_bottom.is_some()
    {
        return Err(PptProError::FramePackInvalid);
    }
    if matches!(role, TemplateRole::Body) {
        let title = frame
            .title_safe_area
            .as_ref()
            .ok_or(PptProError::FramePackInvalid)?;
        let content = frame
            .content_safe_area
            .as_ref()
            .ok_or(PptProError::FramePackInvalid)?;
        let header_bottom = frame.header_bottom.ok_or(PptProError::FramePackInvalid)?;
        let title_bottom = title
            .y
            .checked_add(title.height)
            .ok_or(PptProError::FramePackInvalid)? as f64;
        if !header_bottom.is_finite()
            || header_bottom < title_bottom
            || header_bottom > content.y as f64
        {
            return Err(PptProError::FramePackInvalid);
        }
    }
    let svg =
        fs::read_to_string(root.join(prototype)).map_err(|_| PptProError::FramePackInvalid)?;
    let role_name = match role {
        TemplateRole::Cover => "cover",
        TemplateRole::Body => "body",
        TemplateRole::Toc => "toc",
        TemplateRole::Section => "section",
        TemplateRole::Ending => "ending",
    };
    for marker in [
        "data-catalyst-frame-clean=\"true\"".to_owned(),
        format!("data-catalyst-frame-role=\"{role_name}\""),
        format!("data-pptx-master=\"{}\"", frame.master_key),
        format!("data-pptx-layout=\"{}\"", frame.layout_key),
    ] {
        if !svg.contains(&marker) {
            return Err(PptProError::FramePackInvalid);
        }
    }
    for (kind, area) in [
        ("title", frame.title_safe_area.as_ref()),
        ("content", frame.content_safe_area.as_ref()),
    ] {
        let Some(area) = area else {
            continue;
        };
        let marker = format!(
            "data-catalyst-{}-safe-area=\"{},{},{},{}\"",
            kind, area.x, area.y, area.width, area.height
        );
        if !svg.contains(&marker) {
            return Err(PptProError::FramePackInvalid);
        }
    }
    if let Some(header_bottom) = frame.header_bottom {
        let marker = format!("data-catalyst-header-bottom=\"{header_bottom}\"");
        if !svg.contains(&marker) {
            return Err(PptProError::FramePackInvalid);
        }
    }
    if svg.contains("data-pptx-layer=\"slide\"")
        || svg.contains("data-pptx-shape-scope=\"slide\"")
        || svg.contains("data-pptx-part=")
        || contains_unapproved_text(&svg)
    {
        return Err(PptProError::FramePackInvalid);
    }
    available.push(role);
    Ok(())
}

fn contains_unapproved_text(svg: &str) -> bool {
    let mut remaining = svg;
    while let Some(start) = remaining.find("<text") {
        let after_name = &remaining[start + "<text".len()..];
        if !after_name
            .chars()
            .next()
            .is_some_and(|value| value == '>' || value.is_ascii_whitespace())
        {
            remaining = after_name;
            continue;
        }
        let Some(end) = after_name.find('>') else {
            return true;
        };
        let opening_tag = &after_name[..end];
        let inherited_scope = opening_tag.contains("data-pptx-layer=\"layout\"")
            || opening_tag.contains("data-pptx-layer=\"master\"");
        let explicitly_static = opening_tag.contains("data-catalyst-static-brand-label=\"true\"");
        let placeholder =
            opening_tag.contains("data-ph-type=") || opening_tag.contains("data-pptx-placeholder=");
        if !explicitly_static || !inherited_scope || placeholder {
            return true;
        }
        remaining = &after_name[end + 1..];
    }
    false
}

fn portable_path(value: &str) -> Result<PathBuf, PptProError> {
    let path = Path::new(value);
    if value.is_empty()
        || value.contains('\\')
        || path.is_absolute()
        || path.components().any(|component| {
            !matches!(component, Component::Normal(_)) || component.as_os_str().to_str().is_none()
        })
    {
        return Err(PptProError::FramePackInvalid);
    }
    Ok(path.to_path_buf())
}

fn collect_regular_files(root: &Path, current: &Path) -> Result<BTreeSet<PathBuf>, PptProError> {
    let mut files = BTreeSet::new();
    for entry in fs::read_dir(current).map_err(|_| PptProError::FramePackInvalid)? {
        let entry = entry.map_err(|_| PptProError::FramePackInvalid)?;
        let metadata = entry
            .file_type()
            .map_err(|_| PptProError::FramePackInvalid)?;
        if metadata.is_symlink() {
            return Err(PptProError::FramePackInvalid);
        }
        if metadata.is_dir() {
            files.extend(collect_regular_files(root, &entry.path())?);
        } else if metadata.is_file() {
            files.insert(
                entry
                    .path()
                    .strip_prefix(root)
                    .map_err(|_| PptProError::FramePackInvalid)?
                    .to_path_buf(),
            );
        } else {
            return Err(PptProError::FramePackInvalid);
        }
    }
    Ok(files)
}

fn sha256_file(path: &Path) -> Result<String, PptProError> {
    let bytes = fs::read(path).map_err(|_| PptProError::FramePackInvalid)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
