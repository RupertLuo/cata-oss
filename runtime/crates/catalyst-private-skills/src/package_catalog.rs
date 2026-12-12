use std::path::Path;
use std::path::PathBuf;

use catalyst_package_catalog::{PackageCatalog, PackageDescriptor, PackageExposure, PackageKind};
use serde::Deserialize;

use crate::PrivateSkillError;
use crate::PrivateSkillManifest;

const PRIVATE_SKILL_MANIFEST: &str = "catalyst-skill.toml";
const SKILL_INSTRUCTIONS: &str = "SKILL.md";
const EMBEDDED_PACKAGE_CATALOG: &str = include_str!("../../../skills/catalog.toml");

/// The package catalog source: the on-disk `catalog.toml` when running in dev source mode (so
/// adding or removing a Skill needs no rebuild), otherwise the copy compiled into the binary.
///
/// This lives beside the schema it parses so that every reader shares one embedded copy. Both the
/// capability RPC and the Skill provider ask the same question of it — which packages are offered,
/// and to whom — and answering them from two embeds would let the two drift apart within a build.
pub fn package_catalog_source() -> std::borrow::Cow<'static, str> {
    for env_key in ["CATALYST_BUILTIN_SKILLS_DIR", "CATALYST_PRIVATE_SKILLS_SOURCE"] {
        if let Some(dir) = std::env::var_os(env_key)
            && let Ok(text) =
                std::fs::read_to_string(std::path::Path::new(&dir).join("catalog.toml"))
        {
            return std::borrow::Cow::Owned(text);
        }
    }
    std::borrow::Cow::Borrowed(EMBEDDED_PACKAGE_CATALOG)
}

/// Packages the model must not be shown, keyed by Skill id.
///
/// A malformed catalog yields an empty set rather than an error: this only decides whether a
/// package is listed, and the catalog is parsed for real — with diagnostics — by the capability
/// RPC. Failing softly here keeps a bad catalog from also taking down Skill loading.
pub fn skills_hidden_from_the_model() -> std::collections::BTreeSet<String> {
    let Ok(catalog) = PackageCatalogFile::parse(package_catalog_source().as_ref()) else {
        return std::collections::BTreeSet::new();
    };
    catalog
        .iter()
        .filter(|package| !package.exposure.is_listed_for_the_model())
        .map(|package| package.id.clone())
        .collect()
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PackageCatalogFile {
    schema_version: u32,
    packages: Vec<PackageCatalogEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PackageCatalogEntry {
    id: String,
    path: PathBuf,
    kind: PackageKind,
    origin: String,
    exposure: PackageExposure,
}

impl From<PackageCatalogEntry> for PackageDescriptor {
    fn from(entry: PackageCatalogEntry) -> Self {
        Self {
            id: entry.id,
            path: entry.path,
            kind: entry.kind,
            origin: entry.origin,
            exposure: entry.exposure,
        }
    }
}

impl PackageCatalogFile {
    pub fn parse(contents: &str) -> Result<PackageCatalog, PrivateSkillError> {
        let file: Self = toml::from_str(contents).map_err(|error| {
            invalid(format!(
                "catalog.toml does not match the package catalog schema: {error}"
            ))
        })?;
        if !(1..=2).contains(&file.schema_version) || file.packages.is_empty() {
            return Err(invalid(
                "catalog.toml schema_version must be 1 or 2 and packages must not be empty",
            ));
        }

        let catalog = PackageCatalog::new(file.packages.into_iter().map(PackageDescriptor::from))
            .map_err(|error| invalid(format!("catalog.toml is invalid: {error}")))?;
        Ok(catalog)
    }

    pub fn load(root: &Path, contents: &str) -> Result<PackageCatalog, PrivateSkillError> {
        let catalog = Self::parse(contents)?;
        let canonical_root = root.canonicalize().map_err(|source| {
            PrivateSkillError::io("resolve package catalog root", root.to_path_buf(), source)
        })?;
        if !canonical_root.is_dir() {
            return Err(invalid("package catalog root must be a directory"));
        }

        for package in catalog.iter() {
            let declared_root = root.join(&package.path);
            let package_root = declared_root.canonicalize().map_err(|_| {
                invalid(format!(
                    "package directory `{}` does not exist",
                    package.path.display()
                ))
            })?;
            if !package_root.is_dir() || !package_root.starts_with(&canonical_root) {
                return Err(invalid(format!(
                    "package directory `{}` must stay inside the catalog root",
                    package.path.display()
                )));
            }
            if !package_root.join(SKILL_INSTRUCTIONS).is_file() {
                return Err(invalid(format!(
                    "package `{}` must contain {SKILL_INSTRUCTIONS}",
                    package.id
                )));
            }

            load_manifest(package, &package_root)?;
        }
        Ok(catalog)
    }
}

fn load_manifest(
    package: &PackageDescriptor,
    package_root: &Path,
) -> Result<(), PrivateSkillError> {
    // Every catalog entry is a private package: public Skills live in their own source tree and
    // are never listed here, so a missing manifest is a mistake rather than a second delivery kind.
    let private_manifest = package_root.join(PRIVATE_SKILL_MANIFEST);
    if !private_manifest.is_file() {
        return Err(invalid(format!(
            "package `{}` must contain {PRIVATE_SKILL_MANIFEST}",
            package.id
        )));
    }
    let manifest = PrivateSkillManifest::load(package_root)?;
    if manifest.skill_id != package.id {
        return Err(invalid(format!(
            "private manifest skill_id `{}` does not match package id `{}`",
            manifest.skill_id, package.id
        )));
    }
    Ok(())
}

fn invalid(message: impl Into<String>) -> PrivateSkillError {
    PrivateSkillError::Manifest(message.into())
}
