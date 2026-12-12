use super::ports::*;
use catalyst_desktop_core::domain::capabilities::{PackageCatalog, PackageExposure, PackageKind};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub(crate) struct CapabilityPackage {
    pub id: String,
    pub version: String,
    pub kind: PackageKind,
    pub origin: String,
    pub exposure: PackageExposure,
    pub display_name: String,
    pub description: String,
    pub short_description: Option<String>,
}
pub(crate) fn project_catalog(
    catalog: &PackageCatalog,
    releases: Vec<PublicSkillRelease>,
) -> Result<Vec<CapabilityPackage>, String> {
    let releases = releases
        .into_iter()
        .map(|release| (release.identity.skill_id.clone(), release))
        .collect::<BTreeMap<_, _>>();
    catalog
        .iter()
        .filter(|package| package.exposure != PackageExposure::Internal)
        .map(|package| {
            let release = releases.get(&package.id).ok_or_else(|| {
                format!("package `{}` has no matching release metadata", package.id)
            })?;
            Ok(CapabilityPackage {
                id: package.id.clone(),
                version: release.identity.version.clone(),
                kind: package.kind,
                origin: package.origin.clone(),
                exposure: package.exposure,
                display_name: release
                    .short_description
                    .clone()
                    .unwrap_or_else(|| release.name.clone()),
                description: release.description.clone(),
                short_description: release.short_description.clone(),
            })
        })
        .collect()
}
pub(crate) struct CapabilityCatalogService {
    catalog: Result<Vec<CapabilityPackage>, String>,
    access: Option<Arc<dyn SkillReleaseAccess>>,
}
#[derive(Debug)]
pub(crate) enum CapabilityPrewarmError {
    InvalidParams,
    Unavailable,
}
impl CapabilityCatalogService {
    pub(crate) fn new(
        catalog: Result<Vec<CapabilityPackage>, String>,
        access: Option<Arc<dyn SkillReleaseAccess>>,
    ) -> Self {
        Self { catalog, access }
    }
    pub(crate) fn list(&self) -> Result<Vec<CapabilityPackage>, String> {
        self.catalog.clone()
    }
    pub(crate) async fn prewarm(
        &self,
        requested: Vec<SkillReference>,
    ) -> Result<Vec<SkillReference>, CapabilityPrewarmError> {
        if requested.is_empty() || requested.len() > 16 {
            return Err(CapabilityPrewarmError::InvalidParams);
        }
        let mut seen = BTreeSet::new();
        let requested = requested
            .into_iter()
            .filter(|release| seen.insert((release.id.clone(), release.version.clone())))
            .collect::<Vec<_>>();
        let access = self
            .access
            .as_ref()
            .ok_or(CapabilityPrewarmError::Unavailable)?;
        // Unlike default selection, explicit prewarm historically refreshes readiness before lookup.
        access.ensure_session().await;
        let catalog = access.releases();
        let identities = requested
            .iter()
            .map(|release| {
                catalog
                    .iter()
                    .find(|candidate| {
                        candidate.identity.skill_id == release.id
                            && candidate.identity.version == release.version
                    })
                    .map(|candidate| candidate.identity.clone())
                    .ok_or(CapabilityPrewarmError::Unavailable)
            })
            .collect::<Result<Vec<_>, _>>()?;
        access
            .prewarm(&identities)
            .await
            .map_err(|_| CapabilityPrewarmError::Unavailable)?;
        Ok(requested)
    }
}
