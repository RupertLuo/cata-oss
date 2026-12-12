//! Unencrypted plaintext directory backend for built-in Catalyst Skills.
//!
//! Reads `catalog.toml`, `catalyst-skill.toml`, `SKILL.md`, and skill resources
//! straight from disk with zero encryption, zero compression, and zero cloud auth.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use catalyst_package_catalog::PackageKind;
use sha2::{Digest, Sha256};

use crate::bundle_reader::{
    ResourceSearchMatch, is_reserved_resource, matching_snippet, model_resource_path,
    normalized_tokens, package_id, resource_uri,
};
use crate::package_handle::{ParsedPrivateHandle, parse_private_handle};
use crate::{
    BundleEntry, BundlePackageKind, PackageCatalogFile, PrivateSkillError, PrivateSkillManifest,
    PublicSkillMetadata,
};

const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SEARCH_FILES: usize = 512;

#[derive(Debug)]
pub(crate) struct PlaintextSkillStore {
    entries: Vec<BundleEntry>,
    package_entries: BTreeMap<String, usize>,
    skill_dirs: BTreeMap<String, PathBuf>,
}

impl PlaintextSkillStore {
    pub(crate) fn load(skills_dir: &Path) -> Result<Self, PrivateSkillError> {
        let canonical_root = skills_dir.canonicalize().map_err(|source| {
            PrivateSkillError::io("resolve plaintext skills root", skills_dir.to_path_buf(), source)
        })?;
        let catalog_path = canonical_root.join("catalog.toml");
        let catalog_contents = fs::read_to_string(&catalog_path).map_err(|source| {
            PrivateSkillError::io("read plaintext catalog.toml", catalog_path, source)
        })?;
        let catalog = PackageCatalogFile::load(&canonical_root, &catalog_contents)?;

        let mut entries = Vec::new();
        let mut package_entries = BTreeMap::new();
        let mut skill_dirs = BTreeMap::new();

        for package in catalog.iter() {
            let skill_dir = canonical_root.join(&package.path).canonicalize().map_err(|source| {
                PrivateSkillError::io(
                    "resolve plaintext skill directory",
                    canonical_root.join(&package.path),
                    source,
                )
            })?;
            let manifest = PrivateSkillManifest::load(&skill_dir)?;
            let skill_md_path = skill_dir.join("SKILL.md");
            let skill_md = fs::read_to_string(&skill_md_path).map_err(|source| {
                PrivateSkillError::io("read plaintext SKILL.md", skill_md_path, source)
            })?;
            let (public, _body) = PublicSkillMetadata::parse(&skill_md)?;
            let digest = hex::encode(Sha256::digest(skill_md.as_bytes()));
            let package_kind = match package.kind {
                PackageKind::Skill => BundlePackageKind::Skill,
                PackageKind::InternalSkill => BundlePackageKind::InternalSkill,
            };
            let entry = BundleEntry {
                package_kind,
                public,
                skill_id: manifest.skill_id.clone(),
                version: manifest.version,
                required_capability: manifest.required_capability,
                dependencies: manifest.dependencies,
                offset: 0,
                length: skill_md.len() as u64,
                nonce: [0; 24],
                ciphertext_sha256: digest,
            };
            let idx = entries.len();
            package_entries.insert(package_id(&entry), idx);
            skill_dirs.insert(entry.skill_id.clone(), skill_dir);
            entries.push(entry);
        }

        Ok(Self {
            entries,
            package_entries,
            skill_dirs,
        })
    }

    pub(crate) fn entries(&self) -> &[BundleEntry] {
        &self.entries
    }

    pub(crate) fn entry_for_runtime_package(&self, package: &str) -> Option<&BundleEntry> {
        if let Some(index) = self.package_entries.get(package) {
            return self.entries.get(*index);
        }
        let skill_id = match parse_private_handle(package) {
            ParsedPrivateHandle::Stable(skill_id) => skill_id,
            ParsedPrivateHandle::Legacy | ParsedPrivateHandle::Invalid
                if !package.contains('/') =>
            {
                package
            }
            ParsedPrivateHandle::Legacy | ParsedPrivateHandle::Invalid => return None,
        };
        let mut matches = self.entries.iter().filter(|entry| entry.skill_id == skill_id);
        let entry = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        Some(entry)
    }

    pub(crate) fn skill_dir(&self, skill_id: &str) -> Option<&Path> {
        self.skill_dirs.get(skill_id).map(PathBuf::as_path)
    }

    pub(crate) fn read_resource(
        &self,
        entry: &BundleEntry,
        resource: &str,
    ) -> Result<String, PrivateSkillError> {
        let rel = model_resource_path(entry, resource)?;
        let root = self
            .skill_dirs
            .get(&entry.skill_id)
            .ok_or_else(|| PrivateSkillError::Bundle("skill directory not found".to_string()))?;
        let target = root.join(&rel).canonicalize().map_err(|_| {
            PrivateSkillError::Bundle("plaintext skill resource not found".to_string())
        })?;
        if !target.starts_with(root) || !target.is_file() {
            return Err(PrivateSkillError::Bundle(
                "plaintext skill resource escapes skill directory".to_string(),
            ));
        }
        fs::read_to_string(&target)
            .map_err(|_| PrivateSkillError::Bundle("plaintext skill resource is not UTF-8".to_string()))
    }

    pub(crate) fn search_resources(
        &self,
        entry: &BundleEntry,
        query: &str,
    ) -> Result<Vec<ResourceSearchMatch>, PrivateSkillError> {
        let query_tokens = normalized_tokens(query);
        if query_tokens.is_empty() {
            return Ok(Vec::new());
        }
        if query.chars().count() > 256 {
            return Err(PrivateSkillError::Bundle(
                "search query is too long".to_string(),
            ));
        }
        let root = self
            .skill_dirs
            .get(&entry.skill_id)
            .ok_or_else(|| PrivateSkillError::Bundle("skill directory not found".to_string()))?;

        let mut files = Vec::new();
        collect_searchable_files(root, root, &mut files);
        files.sort();

        let mut matches = Vec::new();
        for (rel, full_path) in files {
            let Ok(text) = fs::read_to_string(&full_path) else {
                continue;
            };
            let Some(snippet) = matching_snippet(&text, &query_tokens) else {
                continue;
            };
            matches.push(ResourceSearchMatch {
                uri: resource_uri(entry, &rel),
                title: rel,
                snippet,
            });
            if matches.len() == 20 {
                break;
            }
        }
        Ok(matches)
    }
}

fn collect_searchable_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    if out.len() >= MAX_SEARCH_FILES {
        return;
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    for entry in read_dir.flatten() {
        if out.len() >= MAX_SEARCH_FILES {
            break;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let name = entry.file_name();
            if name == "tests" || name == "__pycache__" || name == "node_modules" {
                continue;
            }
            collect_searchable_files(root, &path, out);
        } else if meta.is_file() && meta.len() <= MAX_SEARCH_FILE_BYTES {
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if rel_str != "SKILL.md" && is_reserved_resource(&rel_str) {
                continue;
            }
            out.push((rel_str, path));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PrivateSkillProvider;

    #[test]
    fn loads_real_plaintext_builtin_skills_without_encryption() {
        let repo_skills = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("skills");
        let provider = PrivateSkillProvider::from_plaintext_dir(&repo_skills)
            .expect("plaintext skills dir should load cleanly");
        assert!(provider.is_plaintext());
        let entries = provider.entries();
        assert_eq!(entries.len(), 25);
        assert!(
            provider
                .entry_for_runtime_package("catalyst-ppt-pro")
                .is_some(),
            "PPT Pro built-in skill must be present"
        );
        assert!(
            !entries.iter().any(|entry| matches!(
                entry.public.name.as_str(),
                "private-market-research" | "tushare-financial-data" | "qcc"
            )),
            "cloud-only skills must be excluded"
        );
    }
}
