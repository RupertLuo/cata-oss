//! Pure-data package catalog types for Catalyst private Skills.
//!
//! This crate intentionally has no I/O, database, or runtime dependencies so
//! that it can be shared by both heavy crates (desktop-core, private-skills)
//! and lightweight clients (auth-client) without pulling in SQLite.

use std::collections::BTreeMap;
use std::path::{Component, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PackageKind {
    Skill,
    InternalSkill,
}

/// Who a cataloged package is offered to.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PackageExposure {
    /// Listed in the picker and in the model's skills list.
    User,
    /// Absent from the capability catalog entirely.
    Internal,
    /// Owned by one product surface: the catalog still carries it, because that surface resolves
    /// and prewarms it by id, but it is offered to nobody — not the picker, not the model's
    /// skills list. `Internal` cannot express this; it drops the package from the catalog, and
    /// the owning surface would no longer find it either.
    Reserved,
}

impl PackageExposure {
    /// Whether the model should see this package in its skills list.
    pub fn is_listed_for_the_model(self) -> bool {
        matches!(self, Self::User)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
/// A private Skill package in `skills/catalog.toml`.
///
/// There is no delivery axis: public Skills live in their own source tree, ship as a Runtime asset,
/// and are never cataloged here.
pub struct PackageDescriptor {
    pub id: String,
    pub path: PathBuf,
    pub kind: PackageKind,
    pub origin: String,
    pub exposure: PackageExposure,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PackageCatalog {
    packages: BTreeMap<String, PackageDescriptor>,
}

impl PackageCatalog {
    pub fn new(
        packages: impl IntoIterator<Item = PackageDescriptor>,
    ) -> Result<Self, PackageCatalogError> {
        let mut catalog = BTreeMap::new();
        for package in packages {
            validate(&package)?;
            let id = package.id.clone();
            if catalog.insert(id.clone(), package).is_some() {
                return Err(PackageCatalogError::DuplicateId(id));
            }
        }
        Ok(Self { packages: catalog })
    }

    pub fn get(&self, id: &str) -> Option<&PackageDescriptor> {
        self.packages.get(id)
    }

    pub fn iter(&self) -> impl Iterator<Item = &PackageDescriptor> {
        self.packages.values()
    }

    pub fn iter_by_kind(&self, kind: PackageKind) -> impl Iterator<Item = &PackageDescriptor> {
        self.iter().filter(move |package| package.kind == kind)
    }

    pub fn iter_by_exposure(
        &self,
        exposure: PackageExposure,
    ) -> impl Iterator<Item = &PackageDescriptor> {
        self.iter()
            .filter(move |package| package.exposure == exposure)
    }

    pub fn len(&self) -> usize {
        self.packages.len()
    }

    pub fn is_empty(&self) -> bool {
        self.packages.is_empty()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum PackageCatalogError {
    #[error("package id must not be empty")]
    EmptyId,
    #[error("package `{0}` has an empty origin")]
    EmptyOrigin(String),
    #[error("package `{0}` has an empty path")]
    EmptyPath(String),
    #[error("package `{0}` path must be relative")]
    NonRelativePath(String),
    #[error("package `{0}` path must not contain parent components")]
    ParentPath(String),
    #[error("package id `{0}` is duplicated")]
    DuplicateId(String),
    #[error("internal package `{0}` must use internal exposure")]
    InvalidInternalExposure(String),
}

fn validate(package: &PackageDescriptor) -> Result<(), PackageCatalogError> {
    if package.id.trim().is_empty() {
        return Err(PackageCatalogError::EmptyId);
    }
    if package.origin.trim().is_empty() {
        return Err(PackageCatalogError::EmptyOrigin(package.id.clone()));
    }
    if package.path.as_os_str().is_empty() {
        return Err(PackageCatalogError::EmptyPath(package.id.clone()));
    }
    if package.path.is_absolute()
        || package
            .path
            .components()
            .any(|component| matches!(component, Component::Prefix(_) | Component::RootDir))
    {
        return Err(PackageCatalogError::NonRelativePath(package.id.clone()));
    }
    if package
        .path
        .components()
        .any(|component| component == Component::ParentDir)
    {
        return Err(PackageCatalogError::ParentPath(package.id.clone()));
    }
    if package.kind == PackageKind::InternalSkill && package.exposure != PackageExposure::Internal {
        return Err(PackageCatalogError::InvalidInternalExposure(
            package.id.clone(),
        ));
    }
    Ok(())
}
