// Boundary: Skill Release packaging; owns deterministic private Skill archive inputs and excludes host-generated cache artifacts.

use std::collections::BTreeMap;
use std::fs;
use std::io::Cursor;
use std::path::Component;
use std::path::Path;

use tar::EntryType;
use tar::Header;
use walkdir::WalkDir;

use crate::PrivateSkillError;
use crate::PrivateSkillManifest;

const PRIVATE_BODY_PATH: &str = "SKILL.body.md";
const PRIVATE_MANIFEST_PATH: &str = "catalyst-skill.toml";
const SOURCE_SKILL_PATH: &str = "SKILL.md";

/// zstd level for shipped Skill releases — maximizes compression so the signed
/// bundle downloaded by clients stays small.
pub const RELEASE_COMPRESSION_LEVEL: i32 = 9;

/// zstd level for dev source packing — minimizes CPU so packing the whole
/// skills/ tree at startup is fast. Bundle size is irrelevant for a local dev
/// build (it lives in a temp dir), and level 9 on already-compressed docx/xlsx
/// assets is what makes debug startup packing take minutes.
pub const DEV_COMPRESSION_LEVEL: i32 = 1;

pub fn build_archive(
    skill_root: &Path,
    body: &str,
    manifest: &PrivateSkillManifest,
) -> Result<Vec<u8>, PrivateSkillError> {
    build_skill_archive(skill_root, body, manifest, RELEASE_COMPRESSION_LEVEL)
}

pub fn build_skill_archive(
    skill_root: &Path,
    body: &str,
    manifest: &PrivateSkillManifest,
    compression_level: i32,
) -> Result<Vec<u8>, PrivateSkillError> {
    manifest.validate(skill_root)?;
    let canonical_root = skill_root.canonicalize().map_err(|source| {
        PrivateSkillError::io(
            "resolve private Skill root",
            skill_root.to_path_buf(),
            source,
        )
    })?;

    let mut files = BTreeMap::new();
    files.insert(PRIVATE_BODY_PATH.to_string(), body.as_bytes().to_vec());
    for entry in WalkDir::new(&canonical_root).follow_links(false) {
        let entry = entry.map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
        if entry.path() == canonical_root {
            continue;
        }
        if entry.file_type().is_symlink() {
            return Err(PrivateSkillError::InvalidPath {
                path: display_relative(&canonical_root, entry.path())?,
                reason: "symbolic links are not allowed",
            });
        }
        if entry.file_type().is_dir() {
            continue;
        }
        if !entry.file_type().is_file() {
            return Err(PrivateSkillError::InvalidPath {
                path: display_relative(&canonical_root, entry.path())?,
                reason: "only regular files are allowed",
            });
        }

        let relative = display_relative(&canonical_root, entry.path())?;
        if relative.ends_with(".pyc")
            || relative
                .split('/')
                .any(|component| component == "__pycache__")
        {
            return Err(PrivateSkillError::InvalidPath {
                path: relative,
                reason: "Python bytecode caches are not allowed in private Skill archives",
            });
        }
        if relative == SOURCE_SKILL_PATH {
            continue;
        }
        if relative == PRIVATE_BODY_PATH {
            return Err(PrivateSkillError::InvalidPath {
                path: relative,
                reason: "path is reserved by the private archive format",
            });
        }
        let contents = fs::read(entry.path()).map_err(|source| {
            PrivateSkillError::io(
                "read private Skill file",
                entry.path().to_path_buf(),
                source,
            )
        })?;
        if files.insert(relative.clone(), contents).is_some() {
            return Err(PrivateSkillError::InvalidPath {
                path: relative,
                reason: "duplicate normalized archive path",
            });
        }
    }
    let embedded_manifest = toml::to_string(manifest).map_err(|error| {
        PrivateSkillError::Manifest(format!("serialize private Skill manifest: {error}"))
    })?;
    files.insert(
        PRIVATE_MANIFEST_PATH.to_string(),
        embedded_manifest.into_bytes(),
    );

    encode_files(files, compression_level)
}

fn encode_files(
    files: BTreeMap<String, Vec<u8>>,
    compression_level: i32,
) -> Result<Vec<u8>, PrivateSkillError> {
    let mut builder = tar::Builder::new(Vec::new());
    for (path, contents) in files {
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Regular);
        header.set_size(contents.len() as u64);
        header.set_uid(0);
        header.set_gid(0);
        header.set_mtime(0);
        header.set_mode(0o600);
        builder
            .append_data(&mut header, &path, Cursor::new(contents))
            .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
    }
    builder
        .finish()
        .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
    let tar = builder
        .into_inner()
        .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
    zstd::stream::encode_all(Cursor::new(tar), compression_level)
        .map_err(|error| PrivateSkillError::Archive(error.to_string()))
}

fn display_relative(root: &Path, path: &Path) -> Result<String, PrivateSkillError> {
    let relative = path
        .strip_prefix(root)
        .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
    let mut components = Vec::new();
    for component in relative.components() {
        let Component::Normal(part) = component else {
            return Err(PrivateSkillError::InvalidPath {
                path: relative.to_string_lossy().into_owned(),
                reason: "archive path contains a non-normal component",
            });
        };
        let part = part
            .to_str()
            .ok_or_else(|| PrivateSkillError::InvalidPath {
                path: relative.to_string_lossy().into_owned(),
                reason: "archive paths must be valid UTF-8",
            })?;
        components.push(part);
    }
    if components.is_empty() {
        return Err(PrivateSkillError::InvalidPath {
            path: String::new(),
            reason: "archive path must not be empty",
        });
    }
    Ok(components.join("/"))
}
