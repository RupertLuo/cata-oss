use std::collections::BTreeMap;
use std::io::Cursor;
use std::io::Read;
use std::path::Component;
use std::path::Path;

use serde::Serialize;
use zeroize::Zeroizing;

use crate::BundleEntry;
use crate::ParsedBundle;
use crate::PrivateSkillError;
use crate::PrivateSkillManifest;
use crate::SkillDataKey;
use crate::decrypt_skill;
use crate::package_handle::{ParsedPrivateHandle, parse_private_handle};
use crate::parse_bundle;
use crate::skill_payload_aad;

const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 32768;
const MAX_RESOURCE_BYTES: u64 = 16 * 1024 * 1024;
const PRIVATE_BODY_PATH: &str = "SKILL.body.md";
const PRIVATE_MANIFEST_PATH: &str = "catalyst-skill.toml";

pub struct BundleReader {
    bundle: ParsedBundle,
    package_entries: BTreeMap<String, usize>,
}

impl BundleReader {
    pub fn new(bundle: Vec<u8>) -> Result<Self, PrivateSkillError> {
        let bundle = parse_bundle(&bundle)?;
        let package_entries = bundle
            .entries()
            .iter()
            .enumerate()
            .map(|(index, entry)| (package_id(entry), index))
            .collect();
        Ok(Self {
            bundle,
            package_entries,
        })
    }

    pub fn entries(&self) -> &[BundleEntry] {
        self.bundle.entries()
    }

    pub(crate) fn entry_for_package(&self, package: &str) -> Option<&BundleEntry> {
        self.package_entries
            .get(package)
            .and_then(|index| self.bundle.entries().get(*index))
    }

    pub(crate) fn entry_for_runtime_package(&self, package: &str) -> Option<&BundleEntry> {
        if let Some(entry) = self.entry_for_package(package) {
            return Some(entry);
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
        let mut matches = self
            .bundle
            .entries()
            .iter()
            .filter(|entry| entry.skill_id == skill_id);
        let entry = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        Some(entry)
    }

    pub(crate) fn read_decrypted_resource(
        &self,
        entry: &BundleEntry,
        package: &DecryptedPackage,
        resource: &str,
    ) -> Result<String, PrivateSkillError> {
        let path = model_resource_path(entry, resource)?;
        let resources = &package.resources;
        if path == "SKILL.md" {
            return reconstruct_skill_md(entry, resources);
        }
        let contents = resources
            .get(&path)
            .ok_or_else(|| PrivateSkillError::Bundle("resource not found".to_string()))?;
        std::str::from_utf8(contents)
            .map(str::to_string)
            .map_err(|_| PrivateSkillError::Bundle("resource is not UTF-8 text".to_string()))
    }

    pub(crate) fn validate_model_resource(
        entry: &BundleEntry,
        resource: &str,
    ) -> Result<(), PrivateSkillError> {
        model_resource_path(entry, resource).map(|_| ())
    }

    pub(crate) fn search_decrypted_resources(
        &self,
        entry: &BundleEntry,
        package: &DecryptedPackage,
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

        let resources = &package.resources;
        let skill_md = reconstruct_skill_md(entry, resources)?;
        let mut text_resources = BTreeMap::from([("SKILL.md".to_string(), skill_md)]);
        for (path, contents) in resources {
            if is_reserved_resource(path) {
                continue;
            }
            if let Ok(text) = std::str::from_utf8(contents) {
                text_resources.insert(path.clone(), text.to_string());
            }
        }

        let mut matches = Vec::new();
        for (path, text) in text_resources {
            let Some(snippet) = matching_snippet(&text, &query_tokens) else {
                continue;
            };
            matches.push(ResourceSearchMatch {
                uri: resource_uri(entry, &path),
                title: path,
                snippet,
            });
            if matches.len() == 20 {
                break;
            }
        }
        Ok(matches)
    }

    pub(crate) fn runtime_package_from_decrypted(
        &self,
        entry: &BundleEntry,
        package: &DecryptedPackage,
    ) -> Result<DecryptedRuntimePackage, PrivateSkillError> {
        let resources = clone_resources(&package.resources);
        let manifest = resources
            .get(PRIVATE_MANIFEST_PATH)
            .ok_or_else(|| PrivateSkillError::Archive("private manifest is missing".to_string()))?;
        let manifest = std::str::from_utf8(manifest)
            .map_err(|_| PrivateSkillError::Archive("private manifest is not UTF-8".to_string()))?;
        let manifest = PrivateSkillManifest::parse_embedded(manifest)?;
        if manifest.skill_id != entry.skill_id
            || manifest.version != entry.version
            || manifest.required_capability != entry.required_capability
        {
            return Err(PrivateSkillError::Bundle(
                "private manifest identity does not match bundle index".to_string(),
            ));
        }
        Ok(DecryptedRuntimePackage {
            manifest,
            resources,
        })
    }

    pub(crate) fn decrypt_package(
        &self,
        entry: &BundleEntry,
        key: &SkillDataKey,
    ) -> Result<DecryptedPackage, PrivateSkillError> {
        let resources = self.decrypt_resources(entry, key)?;
        validate_private_manifest(entry, &resources)?;
        let byte_len = resources.values().map(|contents| contents.len()).sum();
        Ok(DecryptedPackage {
            resources,
            byte_len,
        })
    }

    fn decrypt_resources(
        &self,
        entry: &BundleEntry,
        key: &SkillDataKey,
    ) -> Result<BTreeMap<String, Zeroizing<Vec<u8>>>, PrivateSkillError> {
        let payload = self.bundle.encrypted_payload(entry)?;
        let aad = skill_payload_aad(
            entry.package_kind,
            &entry.public,
            &entry.skill_id,
            &entry.version,
            &entry.required_capability,
            &entry.dependencies,
        )?;
        let compressed = decrypt_skill(&payload, key, &aad)?;
        let decoder = zstd::stream::read::Decoder::new(Cursor::new(compressed.as_slice()))
            .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
        let mut limited = decoder.take(MAX_ARCHIVE_BYTES + 1);
        let mut tar_bytes = Zeroizing::new(Vec::new());
        limited
            .read_to_end(&mut tar_bytes)
            .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
        if tar_bytes.len() as u64 > MAX_ARCHIVE_BYTES {
            return Err(PrivateSkillError::Archive(
                "decompressed archive exceeds size limit".to_string(),
            ));
        }

        let mut archive = tar::Archive::new(Cursor::new(tar_bytes.as_slice()));
        let mut resources = BTreeMap::new();
        let entries = archive
            .entries()
            .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
        for (index, item) in entries.enumerate() {
            if index >= MAX_ARCHIVE_ENTRIES {
                return Err(PrivateSkillError::Archive(
                    "archive contains too many entries".to_string(),
                ));
            }
            let item = item.map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
            if !item.header().entry_type().is_file() {
                return Err(PrivateSkillError::Archive(
                    "archive contains a non-file entry".to_string(),
                ));
            }
            if item
                .header()
                .size()
                .map_err(|error| PrivateSkillError::Archive(error.to_string()))?
                > MAX_RESOURCE_BYTES
            {
                return Err(PrivateSkillError::Archive(
                    "archive resource exceeds size limit".to_string(),
                ));
            }
            let path = normalized_archive_path(
                &item
                    .path()
                    .map_err(|error| PrivateSkillError::Archive(error.to_string()))?,
            )?;
            let mut contents = Zeroizing::new(Vec::new());
            item.take(MAX_RESOURCE_BYTES + 1)
                .read_to_end(&mut contents)
                .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
            if contents.len() as u64 > MAX_RESOURCE_BYTES {
                return Err(PrivateSkillError::Archive(
                    "archive resource exceeds size limit".to_string(),
                ));
            }
            if resources.insert(path, contents).is_some() {
                return Err(PrivateSkillError::Archive(
                    "archive contains duplicate paths".to_string(),
                ));
            }
        }
        if !resources.contains_key(PRIVATE_BODY_PATH)
            || !resources.contains_key(PRIVATE_MANIFEST_PATH)
        {
            return Err(PrivateSkillError::Archive(
                "Skill archive has invalid private resources".to_string(),
            ));
        }
        Ok(resources)
    }
}

pub(crate) struct DecryptedPackage {
    resources: BTreeMap<String, Zeroizing<Vec<u8>>>,
    byte_len: usize,
}

impl DecryptedPackage {
    pub(crate) fn byte_len(&self) -> usize {
        self.byte_len
    }
}

pub(crate) struct DecryptedRuntimePackage {
    pub manifest: PrivateSkillManifest,
    pub resources: BTreeMap<String, Zeroizing<Vec<u8>>>,
}

pub(crate) struct ResourceSearchMatch {
    pub uri: String,
    pub title: String,
    pub snippet: String,
}

fn validate_private_manifest(
    entry: &BundleEntry,
    resources: &BTreeMap<String, Zeroizing<Vec<u8>>>,
) -> Result<(), PrivateSkillError> {
    let manifest = resources
        .get(PRIVATE_MANIFEST_PATH)
        .ok_or_else(|| PrivateSkillError::Archive("private manifest is missing".to_string()))?;
    let manifest = std::str::from_utf8(manifest)
        .map_err(|_| PrivateSkillError::Archive("private manifest is not UTF-8".to_string()))?;
    let manifest = PrivateSkillManifest::parse_embedded(manifest)?;
    if manifest.skill_id != entry.skill_id
        || manifest.version != entry.version
        || manifest.required_capability != entry.required_capability
        || manifest.dependencies != entry.dependencies
    {
        return Err(PrivateSkillError::Bundle(
            "private manifest identity does not match bundle index".to_string(),
        ));
    }
    Ok(())
}

fn clone_resources(
    resources: &BTreeMap<String, Zeroizing<Vec<u8>>>,
) -> BTreeMap<String, Zeroizing<Vec<u8>>> {
    resources
        .iter()
        .map(|(path, contents)| (path.clone(), Zeroizing::new(contents.to_vec())))
        .collect()
}

pub(crate) fn package_id(entry: &BundleEntry) -> String {
    format!("private/{}/{}", entry.skill_id, entry.version)
}

pub(crate) fn main_resource_uri(entry: &BundleEntry) -> String {
    resource_uri(entry, "SKILL.md")
}

pub(crate) fn resource_uri(entry: &BundleEntry, path: &str) -> String {
    format!("skill://catalyst-private/{}/{path}", entry.skill_id)
}

fn resource_path(entry: &BundleEntry, resource: &str) -> Result<String, PrivateSkillError> {
    let prefix = format!(
        "skill://catalyst-private/{}/{}/",
        entry.skill_id, entry.version
    );
    let versionless_prefix = format!("skill://catalyst-private/{}/", entry.skill_id);
    let path = if let Some(path) = resource.strip_prefix(&prefix) {
        path
    } else if let Some(path) = resource.strip_prefix(&versionless_prefix) {
        if path
            .split('/')
            .next()
            .is_some_and(|segment| semver::Version::parse(segment).is_ok())
        {
            return Err(PrivateSkillError::Bundle(
                "resource version mismatch".to_string(),
            ));
        }
        path
    } else if !resource.contains("://") {
        resource
    } else {
        return Err(PrivateSkillError::Bundle(
            "resource authority mismatch".to_string(),
        ));
    };
    let normalized = normalized_archive_path(Path::new(path))?;
    if normalized != path {
        return Err(PrivateSkillError::Bundle(
            "resource path is not slash-normalized".to_string(),
        ));
    }
    Ok(normalized)
}

pub(crate) fn model_resource_path(entry: &BundleEntry, resource: &str) -> Result<String, PrivateSkillError> {
    let path = resource_path(entry, resource)?;
    if path != "SKILL.md" && is_reserved_resource(&path) {
        return Err(PrivateSkillError::Bundle(
            "requested resource is not model-readable".to_string(),
        ));
    }
    Ok(path)
}

fn normalized_archive_path(path: &Path) -> Result<String, PrivateSkillError> {
    let mut components = Vec::new();
    for component in path.components() {
        let Component::Normal(part) = component else {
            return Err(PrivateSkillError::Bundle(
                "resource path contains a non-normal component".to_string(),
            ));
        };
        let part = part
            .to_str()
            .ok_or_else(|| PrivateSkillError::Bundle("resource path is not UTF-8".to_string()))?;
        if part.contains('\\') {
            return Err(PrivateSkillError::Bundle(
                "resource path is not slash-normalized".to_string(),
            ));
        }
        components.push(part);
    }
    if components.is_empty() {
        return Err(PrivateSkillError::Bundle(
            "resource path must not be empty".to_string(),
        ));
    }
    Ok(components.join("/"))
}

fn reconstruct_skill_md(
    entry: &BundleEntry,
    resources: &BTreeMap<String, Zeroizing<Vec<u8>>>,
) -> Result<String, PrivateSkillError> {
    #[derive(Serialize)]
    struct Metadata<'a> {
        #[serde(rename = "short-description")]
        short_description: &'a str,
    }

    #[derive(Serialize)]
    struct Frontmatter<'a> {
        name: &'a str,
        description: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        metadata: Option<Metadata<'a>>,
    }

    let body = resources
        .get(PRIVATE_BODY_PATH)
        .ok_or_else(|| PrivateSkillError::Archive("private body is missing".to_string()))?;
    let body = std::str::from_utf8(body)
        .map_err(|_| PrivateSkillError::Archive("private body is not UTF-8".to_string()))?;
    let frontmatter = serde_yaml::to_string(&Frontmatter {
        name: &entry.public.name,
        description: &entry.public.description,
        metadata: entry
            .public
            .short_description
            .as_deref()
            .map(|short_description| Metadata { short_description }),
    })
    .map_err(|error| PrivateSkillError::Archive(error.to_string()))?;
    Ok(format!("---\n{frontmatter}---\n\n{body}"))
}

pub(crate) fn is_reserved_resource(path: &str) -> bool {
    matches!(path, PRIVATE_BODY_PATH | PRIVATE_MANIFEST_PATH | "SKILL.md")
}

pub(crate) fn normalized_tokens(value: &str) -> Vec<String> {
    value
        .split(|character: char| !character.is_alphanumeric())
        .filter(|token| !token.is_empty())
        .map(str::to_lowercase)
        .collect()
}

pub(crate) fn matching_snippet(text: &str, query_tokens: &[String]) -> Option<String> {
    text.lines().find_map(|line| {
        let line_tokens = normalized_tokens(line);
        if query_tokens
            .iter()
            .all(|query| line_tokens.iter().any(|token| token.contains(query)))
        {
            Some(line.chars().take(240).collect())
        } else {
            None
        }
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use crate::{PackRequest, pack_skills};

    use super::*;

    #[test]
    fn reusable_decrypted_package_supports_read_search_and_runtime_copy() {
        let source = tempfile::tempdir().unwrap();
        let root = source.path().join("alpha");
        fs::create_dir_all(root.join("references")).unwrap();
        fs::write(
            root.join("SKILL.md"),
            "---\nname: alpha\ndescription: Alpha description\n---\n\nAlpha secret body\n",
        )
        .unwrap();
        fs::write(
            root.join("catalyst-skill.toml"),
            "schema_version = 2\nskill_id = \"alpha\"\nversion = \"1.0.0\"\nrequired_capability = \"skill.alpha\"\n",
        )
        .unwrap();
        fs::write(root.join("references/guide.md"), "PRIVATE ALPHA EVIDENCE").unwrap();

        let packed = pack_skills(PackRequest {
            source: source.path().to_path_buf(),
        })
        .unwrap();
        let keys = packed.encrypted.keys.clone();
        let reader = BundleReader::new(packed.encrypted.bundle).unwrap();
        let entry = reader.entries().first().unwrap();
        let key = keys
            .iter()
            .find(|key| {
                key.identity.skill_id == entry.skill_id && key.identity.version == entry.version
            })
            .unwrap()
            .data_key()
            .unwrap();

        let package = reader.decrypt_package(entry, &key).unwrap();
        assert!(package.byte_len() > 0);
        assert!(
            reader
                .read_decrypted_resource(entry, &package, &main_resource_uri(entry))
                .unwrap()
                .contains("Alpha secret body")
        );
        assert!(
            reader
                .read_decrypted_resource(entry, &package, "references/guide.md")
                .unwrap()
                .contains("PRIVATE ALPHA EVIDENCE")
        );
        assert!(
            !reader
                .search_decrypted_resources(entry, &package, "alpha evidence")
                .unwrap()
                .is_empty()
        );

        let mut first = reader
            .runtime_package_from_decrypted(entry, &package)
            .unwrap();
        let second = reader
            .runtime_package_from_decrypted(entry, &package)
            .unwrap();
        first.resources.get_mut("references/guide.md").unwrap()[0] = b'X';
        assert_ne!(
            first.resources["references/guide.md"],
            second.resources["references/guide.md"]
        );
    }
}
