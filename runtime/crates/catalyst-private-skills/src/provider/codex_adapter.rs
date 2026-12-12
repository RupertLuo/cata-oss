//! Maps the authorized private Skill provider onto the native Codex SkillProvider contract.
use super::{PrivateSkillProvider, coded, private_authority};
use crate::bundle_reader::main_resource_uri;
use crate::package_handle::stable_package_id;
use crate::{BundlePackageKind, BundleReader};
use codex_skills_extension::SkillProvider;
use codex_skills_extension::catalog::SkillCatalog;
use codex_skills_extension::catalog::SkillCatalogEntry;
use codex_skills_extension::catalog::SkillPackageDependency;
use codex_skills_extension::catalog::SkillPackageId;
use codex_skills_extension::catalog::SkillReadResult;
use codex_skills_extension::catalog::SkillResourceId;
use codex_skills_extension::catalog::SkillSearchMatch;
use codex_skills_extension::catalog::SkillSearchResult;
use codex_skills_extension::provider::SkillListQuery;
use codex_skills_extension::provider::SkillProviderFuture;
use codex_skills_extension::provider::SkillReadRequest;
use codex_skills_extension::provider::SkillSearchRequest;

impl SkillProvider for PrivateSkillProvider {
    fn list(&self, _query: SkillListQuery) -> SkillProviderFuture<'_, SkillCatalog> {
        Box::pin(async move {
            let lease = self.acquire_operation()?;
            let available_skills = self.available_skill_ids(lease.capabilities());
            let authorized = self
                .entries()
                .iter()
                .filter(|entry| {
                    entry.package_kind == BundlePackageKind::Skill
                        && lease.capabilities().contains(&entry.required_capability)
                })
                .collect::<Vec<_>>();
            let mut catalog = SkillCatalog::default();
            for entry in authorized {
                let main_resource = main_resource_uri(entry);
                let dependencies = entry
                    .dependencies
                    .iter()
                    .map(|dependency| SkillPackageDependency {
                        authority: private_authority(),
                        package: SkillPackageId(stable_package_id(dependency)),
                    })
                    .collect();
                let mut catalog_entry = SkillCatalogEntry::new(
                    SkillPackageId(stable_package_id(&entry.skill_id)),
                    private_authority(),
                    &entry.public.name,
                    &entry.public.description,
                    SkillResourceId::new(&main_resource),
                )
                .with_short_description(entry.public.short_description.clone())
                .with_display_path(main_resource)
                .with_package_dependencies(dependencies);
                if !self.dependencies_available(entry, &available_skills) {
                    catalog_entry = catalog_entry.disabled();
                }
                if self.hidden_from_the_model.contains(&entry.skill_id) {
                    catalog_entry = catalog_entry.hidden_from_prompt();
                }
                catalog.push_entry(catalog_entry);
            }
            self.ensure_lease_current(&lease)?;
            Ok(catalog)
        })
    }

    fn read(&self, request: SkillReadRequest) -> SkillProviderFuture<'_, SkillReadResult> {
        Box::pin(async move {
            let lease = self.acquire_operation()?;
            let entry = self
                .authorized_entry(&request.authority, &request.package, &lease)
                .await?;
            BundleReader::validate_model_resource(&entry, request.resource.as_str()).map_err(
                |_| {
                    coded(
                        "private_skill_resource_unknown",
                        "The requested private Skill resource is unknown.",
                    )
                },
            )?;
            let contents = if let Some(store) = &self.plaintext {
                store
                    .read_resource(&entry, request.resource.as_str())
                    .map_err(|_| {
                        coded(
                            "private_skill_resource_unknown",
                            "The requested private Skill resource is unknown.",
                        )
                    })?
            } else {
                let package = self.cached_package(&entry, lease.epoch()).await?;
                self.bundle
                    .read_decrypted_resource(&entry, &package, request.resource.as_str())
                    .map_err(|_| {
                        coded(
                            "private_skill_resource_unknown",
                            "The requested private Skill resource is unknown.",
                        )
                    })?
            };
            self.ensure_lease_current(&lease)?;
            Ok(SkillReadResult {
                resource: request.resource,
                contents,
            })
        })
    }

    fn search(&self, request: SkillSearchRequest) -> SkillProviderFuture<'_, SkillSearchResult> {
        Box::pin(async move {
            let lease = self.acquire_operation()?;
            let entry = self
                .authorized_entry(&request.authority, &request.package, &lease)
                .await?;
            let raw_matches = if let Some(store) = &self.plaintext {
                store.search_resources(&entry, &request.query)
            } else {
                let package = self.cached_package(&entry, lease.epoch()).await?;
                self.bundle
                    .search_decrypted_resources(&entry, &package, &request.query)
            };
            let matches = raw_matches
                .map_err(|_| {
                    coded(
                        "private_skill_resource_unknown",
                        "The requested private Skill resource is unknown.",
                    )
                })?
                .into_iter()
                .map(|matched| SkillSearchMatch {
                    resource: SkillResourceId::new(matched.uri),
                    title: matched.title,
                    snippet: matched.snippet,
                })
                .collect();
            self.ensure_lease_current(&lease)?;
            Ok(SkillSearchResult { matches })
        })
    }
}
