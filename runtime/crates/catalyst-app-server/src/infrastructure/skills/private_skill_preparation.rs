use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use catalyst_desktop_core::application::capability_resolver::{
    CapabilityPolicyCatalog, CapabilityResolver, CapabilityResolverError, TurnCapabilitySelection,
};
use catalyst_desktop_core::application::ports::thread_skill_defaults_repository::ThreadSkillDefaultsRepository;
use catalyst_desktop_core::application::ports::turn_gateway::{
    NativeCapabilityRelease, NativeSkillSelection,
};
use catalyst_desktop_core::application::turn_preflight::{
    PreparedSkills, SkillPreparationFuture, SkillPreparer, TurnPreflightError,
};
use catalyst_desktop_core::domain::capabilities::PackageKind;
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::skills::AtomicSkillRef;
use catalyst_desktop_core::domain::turn_capabilities::SkillReleaseRef;
use catalyst_desktop_core::domain::turn_presentations::{
    TurnPresentationDraft, TurnPresentationProfile, TurnPresentationSelectedSkill,
    TurnPresentationSkillSource, TurnPresentationVisibleSkill,
};
use catalyst_desktop_core::infrastructure::sqlite::thread_skill_defaults_repository::SqliteThreadSkillDefaultsRepository;
use catalyst_private_skills::{
    PackageCatalogFile, PrivateSkillProvider, PrivateSkillReleaseMetadata, ReleaseIdentity,
};

use crate::application::turns::ports::{TurnCapabilityRequest, TurnSkillPreparation};
use crate::infrastructure::sqlite::SharedDatabase;

use catalyst_private_skills::package_catalog_source;

pub(super) struct ProductSkillPreparer {
    database: SharedDatabase,
    provider: Arc<PrivateSkillProvider>,
    requested: TurnCapabilityRequest,
}

impl ProductSkillPreparer {
    pub(super) fn new(
        database: SharedDatabase,
        provider: Arc<PrivateSkillProvider>,
        requested: TurnCapabilityRequest,
    ) -> Self {
        Self {
            database,
            provider,
            requested,
        }
    }

    async fn prepare_capabilities(
        &self,
        thread_defaults: Vec<AtomicSkillRef>,
    ) -> Result<
        (
            Vec<AtomicSkillRef>,
            Vec<NativeSkillSelection>,
            String,
            Vec<NativeCapabilityRelease>,
            Vec<String>,
            TurnPresentationDraft,
        ),
        TurnPreflightError,
    > {
        let package_catalog = PackageCatalogFile::parse(package_catalog_source().as_ref())
            .map_err(|_| TurnPreflightError::SkillsUnavailable)?;
        let releases = self.provider.release_catalog();
        let by_release = releases
            .iter()
            .map(|release| {
                (
                    (
                        release.identity.skill_id.clone(),
                        release.identity.version.clone(),
                    ),
                    release,
                )
            })
            .collect::<BTreeMap<_, _>>();
        let skills = releases
            .iter()
            .filter(|release| {
                matches!(
                    package_catalog.get(&release.identity.skill_id),
                    Some(package) if package.kind == PackageKind::Skill
                )
            })
            .map(skill_ref)
            .collect::<Vec<_>>();
        // The debug-only account bypass has no product session and therefore cannot receive
        // release keys. Keep plain conversation E2E deterministic without weakening Expert,
        // explicit Skill, QuickStart, or production authorization boundaries.
        #[cfg(debug_assertions)]
        let skills = {
            let mut skills = skills;
            if should_clear_e2e_skill_catalog(
                e2e_account_bypass_enabled(),
                !self.requested.explicit_skills.is_empty(),
                !thread_defaults.is_empty(),
            ) {
                skills.clear();
            }
            skills
        };

        let available_by_id = skills
            .iter()
            .map(|skill| (skill.id.clone(), skill.clone()))
            .collect::<BTreeMap<_, _>>();
        let policy_catalog =
            CapabilityPolicyCatalog::new_with_plugins(skills, self.requested.plugins.clone())
                .map_err(map_resolver_error)?;
        let requested_skills = self.requested_skill_refs(&available_by_id)?;
        let requested_skill_keys = requested_skills
            .iter()
            .map(|skill| (skill.id.clone(), skill.version.clone()))
            .collect::<BTreeSet<_>>();
        let mut explicit_skills = requested_skills;
        explicit_skills.extend(reconcile_thread_default_skills(
            &thread_defaults,
            &available_by_id,
        ));
        let selection = TurnCapabilitySelection {
            explicit_skills,
            external_roots: vec![],
        };
        let resolver = CapabilityResolver::new(&policy_catalog);
        let view = resolver
            .resolve_with_plugin_grants(selection, &self.requested.plugin_grants)
            .map_err(map_resolver_error)?;
        let mut selected_plugin_ids = view
            .external_roots
            .iter()
            .map(|root| root.plugin_id.clone())
            .collect::<Vec<_>>();
        selected_plugin_ids.sort();
        selected_plugin_ids.dedup();
        let policy_revision = view.policy_revision.clone();

        let (explicit_releases, selected_releases, allowed_releases) =
            resolve_release_sets(&view, &by_release)?;
        let presentation = presentation_draft(
            &allowed_releases,
            &selected_releases,
            &requested_skill_keys,
            self.requested.explicit_skill_source,
            &by_release,
        )?;
        authorize_all(&self.provider, &allowed_releases).await?;

        let selected_skills = selected_releases
            .iter()
            .map(|release| native_selection(&self.provider, release))
            .collect::<Result<Vec<_>, _>>()?;
        let atomics = explicit_releases
            .into_iter()
            .map(atomic_ref)
            .collect::<Result<Vec<_>, _>>()?;
        let allowed_skill_releases = allowed_releases
            .into_iter()
            .map(native_capability_release)
            .collect::<Result<Vec<_>, _>>()?;
        Ok((
            atomics,
            selected_skills,
            policy_revision,
            allowed_skill_releases,
            selected_plugin_ids,
            presentation,
        ))
    }

    fn requested_skill_refs(
        &self,
        available_by_id: &BTreeMap<String, SkillReleaseRef>,
    ) -> Result<Vec<SkillReleaseRef>, TurnPreflightError> {
        reconcile_requested_skills(&self.requested.explicit_skills, available_by_id)
    }
}

fn reconcile_requested_skills(
    requested: &[crate::application::turns::SkillSelection],
    available_by_id: &BTreeMap<String, SkillReleaseRef>,
) -> Result<Vec<SkillReleaseRef>, TurnPreflightError> {
    requested
        .iter()
        .map(|skill| {
            let parsed = SkillReleaseRef::new(&skill.id, &skill.version)
                .map_err(|_| TurnPreflightError::SkillsUnavailable)?;
            if let Some(current) = available_by_id.get(&parsed.id)
                && current.version != parsed.version
            {
                tracing::info!(
                    skill_id = %parsed.id,
                    requested_version = %parsed.version,
                    resolved_version = %current.version,
                    "reconciled stale explicit skill version to active catalog release"
                );
                return Ok(current.clone());
            }
            Ok(parsed)
        })
        .collect()
}

fn reconcile_thread_default_skills(
    thread_defaults: &[AtomicSkillRef],
    available_by_id: &BTreeMap<String, SkillReleaseRef>,
) -> Vec<SkillReleaseRef> {
    let mut reconciled = Vec::new();
    let mut seen_ids = BTreeSet::new();
    for skill in thread_defaults {
        let Some(current) = available_by_id.get(&skill.skill_id) else {
            tracing::warn!(
                skill_id = %skill.skill_id,
                stored_version = %skill.version,
                "ignoring retired or unavailable thread default skill during turn preflight"
            );
            continue;
        };
        if current.version != skill.version {
            tracing::info!(
                skill_id = %skill.skill_id,
                stored_version = %skill.version,
                resolved_version = %current.version,
                "migrated legacy thread default skill version to active catalog release"
            );
        }
        if seen_ids.insert(current.id.clone()) {
            reconciled.push(current.clone());
        }
    }
    reconciled
}

#[cfg(debug_assertions)]
fn e2e_account_bypass_enabled() -> bool {
    std::env::var("CATALYST_E2E_ACCOUNT_BYPASS").as_deref() == Ok("1")
}

#[cfg(debug_assertions)]
fn should_clear_e2e_skill_catalog(
    bypass_enabled: bool,
    has_explicit_skills: bool,
    has_thread_defaults: bool,
) -> bool {
    bypass_enabled && !has_explicit_skills && !has_thread_defaults
}

impl SkillPreparer for ProductSkillPreparer {
    fn prepare<'a>(&'a self, thread_id: &'a ThreadId) -> SkillPreparationFuture<'a> {
        Box::pin(async move {
            let defaults = {
                let database = self
                    .database
                    .lock()
                    .map_err(|_| TurnPreflightError::SkillsUnavailable)?;
                SqliteThreadSkillDefaultsRepository::new(database.connection())
                    .read(thread_id)
                    .map_err(|_| TurnPreflightError::SkillsUnavailable)?
            };
            let (
                atomics,
                selected_skills,
                policy_revision,
                allowed_skill_releases,
                selected_plugin_ids,
                presentation,
            ) = self.prepare_capabilities(defaults.skills).await?;
            Ok(PreparedSkills {
                atomics,
                selected_skills,
                policy_revision,
                allowed_skill_releases,
                selected_plugin_ids,
                presentation,
            })
        })
    }
}

fn skill_ref(release: &PrivateSkillReleaseMetadata) -> SkillReleaseRef {
    SkillReleaseRef::new(&release.identity.skill_id, &release.identity.version)
        .expect("bundle release identities are non-empty")
}

fn exact_release(
    releases: &BTreeMap<(String, String), &PrivateSkillReleaseMetadata>,
    id: &str,
    version: &str,
) -> Result<ReleaseIdentity, TurnPreflightError> {
    releases
        .get(&(id.to_string(), version.to_string()))
        .map(|release| release.identity.clone())
        .ok_or(TurnPreflightError::SkillsUnavailable)
}

fn release_for(
    releases: &BTreeMap<(String, String), &PrivateSkillReleaseMetadata>,
    skill: &SkillReleaseRef,
) -> Result<ReleaseIdentity, TurnPreflightError> {
    exact_release(releases, &skill.id, &skill.version)
}

async fn authorize_all(
    provider: &PrivateSkillProvider,
    releases: &[ReleaseIdentity],
) -> Result<(), TurnPreflightError> {
    if releases.is_empty() {
        return Ok(());
    }
    let authorized = provider
        .authorize_releases(releases)
        .await
        .map_err(|_| TurnPreflightError::PrivateSkillAuthorizationUnavailable)?;
    releases
        .iter()
        .all(|release| authorized.contains(release))
        .then_some(())
        .ok_or(TurnPreflightError::PrivateSkillAuthorizationUnavailable)
}

fn native_selection(
    provider: &PrivateSkillProvider,
    release: &ReleaseIdentity,
) -> Result<NativeSkillSelection, TurnPreflightError> {
    let resource = provider
        .release_main_resource(release)
        .ok_or(TurnPreflightError::PrivateSkillResourceUnavailable)?;
    NativeSkillSelection::new(resource.name, resource.main_resource)
        .map_err(|_| TurnPreflightError::PrivateSkillResourceUnavailable)
}

fn atomic_ref(release: ReleaseIdentity) -> Result<AtomicSkillRef, TurnPreflightError> {
    AtomicSkillRef::new(release.skill_id, release.version, release.ciphertext_sha256)
        .map_err(|_| TurnPreflightError::SkillsUnavailable)
}

fn native_capability_release(
    release: ReleaseIdentity,
) -> Result<NativeCapabilityRelease, TurnPreflightError> {
    NativeCapabilityRelease::new(release.skill_id, release.version, release.ciphertext_sha256)
        .map_err(|_| TurnPreflightError::SkillsUnavailable)
}

fn deduplicate(releases: &mut Vec<ReleaseIdentity>) {
    let mut seen = BTreeSet::new();
    releases.retain(|release| {
        seen.insert((
            release.skill_id.clone(),
            release.version.clone(),
            release.ciphertext_sha256.clone(),
        ))
    });
}

type ResolvedReleaseSets = (
    Vec<ReleaseIdentity>,
    Vec<ReleaseIdentity>,
    Vec<ReleaseIdentity>,
);

fn resolve_release_sets(
    view: &catalyst_desktop_core::domain::turn_capabilities::TurnCapabilityView,
    releases: &BTreeMap<(String, String), &PrivateSkillReleaseMetadata>,
) -> Result<ResolvedReleaseSets, TurnPreflightError> {
    let allowed_skill_releases = view
        .allowed_skills
        .iter()
        .map(|skill| {
            release_for(releases, skill).map_err(|_| TurnPreflightError::ExpertSkillUnavailable)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let explicit_releases = view
        .explicit_skills
        .iter()
        .map(|skill| release_for(releases, skill))
        .collect::<Result<Vec<_>, _>>()?;

    let mut selected_releases = explicit_releases.clone();
    let mut allowed_releases = allowed_skill_releases;
    deduplicate(&mut allowed_releases);
    deduplicate(&mut selected_releases);
    Ok((explicit_releases, selected_releases, allowed_releases))
}

fn presentation_draft(
    visible: &[ReleaseIdentity],
    selected: &[ReleaseIdentity],
    requested_skill_keys: &BTreeSet<(String, String)>,
    requested_source: TurnPresentationSkillSource,
    releases: &BTreeMap<(String, String), &PrivateSkillReleaseMetadata>,
) -> Result<TurnPresentationDraft, TurnPreflightError> {
    let profile = TurnPresentationProfile::Default;
    let visible_skills = visible
        .iter()
        .map(|visible| {
            let release = releases
                .get(&(visible.skill_id.clone(), visible.version.clone()))
                .ok_or(TurnPreflightError::ExpertSkillUnavailable)?;
            TurnPresentationVisibleSkill::new(
                &visible.skill_id,
                &visible.version,
                release
                    .public
                    .short_description
                    .as_deref()
                    .unwrap_or(&release.public.name),
            )
            .map_err(|_| TurnPreflightError::ExpertSkillUnavailable)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let selected_skills = selected
        .iter()
        .map(|selected| {
            let release = releases
                .get(&(selected.skill_id.clone(), selected.version.clone()))
                .ok_or(TurnPreflightError::SkillsUnavailable)?;
            let source = if requested_skill_keys
                .contains(&(selected.skill_id.clone(), selected.version.clone()))
            {
                requested_source
            } else {
                TurnPresentationSkillSource::Explicit
            };
            TurnPresentationSelectedSkill::new(
                &selected.skill_id,
                &selected.version,
                release
                    .public
                    .short_description
                    .as_deref()
                    .unwrap_or(&release.public.name),
                source,
            )
            .map_err(|_| TurnPreflightError::SkillsUnavailable)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(TurnPresentationDraft {
        profile,
        visible_skills,
        selected_skills,
    })
}

fn map_resolver_error(_error: CapabilityResolverError) -> TurnPreflightError {
    TurnPreflightError::SkillsUnavailable
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};

    use catalyst_desktop_core::domain::turn_capabilities::{SkillReleaseRef, TurnCapabilityView};
    use catalyst_desktop_core::domain::turn_presentations::{
        TurnPresentationProfile, TurnPresentationSkillSource,
    };
    use catalyst_private_skills::{
        PrivateSkillReleaseMetadata, PublicSkillMetadata, ReleaseIdentity,
    };

    use super::{
        presentation_draft, reconcile_requested_skills, reconcile_thread_default_skills,
        resolve_release_sets, should_clear_e2e_skill_catalog,
    };
    use crate::application::turns::SkillSelection;
    use catalyst_desktop_core::domain::skills::AtomicSkillRef;

    fn release(id: &str) -> PrivateSkillReleaseMetadata {
        PrivateSkillReleaseMetadata {
            identity: ReleaseIdentity::new(id, "1.0.0", id.as_bytes()),
            public: PublicSkillMetadata {
                name: id.to_string(),
                description: format!("{id} public metadata"),
                short_description: None,
            },
        }
    }

    fn skill(id: &str) -> SkillReleaseRef {
        SkillReleaseRef::new(id, "1.0.0").unwrap()
    }

    #[test]
    fn e2e_account_bypass_only_clears_unconfigured_turns() {
        assert!(should_clear_e2e_skill_catalog(true, false, false));
        assert!(!should_clear_e2e_skill_catalog(false, false, false));
        assert!(!should_clear_e2e_skill_catalog(true, true, false));
        assert!(!should_clear_e2e_skill_catalog(true, false, true));
    }

    #[test]
    fn releases_outside_the_view_are_not_selected_or_visible() {
        let releases = [
            release("expert"),
            release("research"),
            release("explicit"),
            release("evidence"),
        ];
        let by_release = releases
            .iter()
            .map(|release| {
                (
                    (
                        release.identity.skill_id.clone(),
                        release.identity.version.clone(),
                    ),
                    release,
                )
            })
            .collect::<BTreeMap<_, _>>();
        let view = TurnCapabilityView {
            allowed_skills: vec![skill("research"), skill("explicit"), skill("evidence")],
            explicit_skills: vec![skill("explicit")],
            external_roots: vec![],
            policy_revision: "revision".to_string(),
        };

        let (explicit, selected, allowed) = resolve_release_sets(&view, &by_release).unwrap();
        assert_eq!(
            explicit
                .iter()
                .map(|release| release.skill_id.as_str())
                .collect::<Vec<_>>(),
            vec!["explicit"]
        );
        assert_eq!(
            selected
                .iter()
                .map(|release| release.skill_id.as_str())
                .collect::<Vec<_>>(),
            vec!["explicit"]
        );
        assert_eq!(
            allowed
                .iter()
                .map(|release| release.skill_id.as_str())
                .collect::<Vec<_>>(),
            vec!["research", "explicit", "evidence"]
        );
        assert!(!selected.iter().any(|release| release.skill_id == "expert"));
    }

    #[test]
    fn presentation_keeps_visible_pool_separate_from_quickstart_selection() {
        let releases = [release("expert"), release("research"), release("evidence")];
        let by_release = releases
            .iter()
            .map(|release| {
                (
                    (
                        release.identity.skill_id.clone(),
                        release.identity.version.clone(),
                    ),
                    release,
                )
            })
            .collect::<BTreeMap<_, _>>();
        let draft = presentation_draft(
            &[releases[1].identity.clone(), releases[2].identity.clone()],
            &[releases[1].identity.clone()],
            &BTreeSet::from([("research".to_string(), "1.0.0".to_string())]),
            TurnPresentationSkillSource::QuickStart,
            &by_release,
        )
        .unwrap();

        assert!(matches!(draft.profile, TurnPresentationProfile::Default));
        assert_eq!(
            draft
                .visible_skills
                .iter()
                .map(|skill| skill.id.as_str())
                .collect::<Vec<_>>(),
            ["research", "evidence"]
        );
        assert_eq!(draft.selected_skills.len(), 1);
        assert_eq!(
            draft.selected_skills[0].source,
            TurnPresentationSkillSource::QuickStart
        );
    }

    #[test]
    fn thread_default_skills_migrate_legacy_versions_and_skip_retired_skills() {
        let available = BTreeMap::from([
            (
                "competitive-analysis".to_string(),
                SkillReleaseRef::new("competitive-analysis", "1.0.5").unwrap(),
            ),
            (
                "catalyst-ppt-pro".to_string(),
                SkillReleaseRef::new("catalyst-ppt-pro", "1.0.1").unwrap(),
            ),
        ]);
        let digest = "a".repeat(64);
        let stored_defaults = vec![
            AtomicSkillRef::new("competitive-analysis", "1.0.4+release.17", &digest).unwrap(),
            AtomicSkillRef::new("catalyst-ppt-lite", "0.3.5", &digest).unwrap(),
            AtomicSkillRef::new("officecli-financial-model", "1.0.143+release.37", &digest)
                .unwrap(),
            AtomicSkillRef::new("catalyst-ppt-pro", "1.0.0+release.20", &digest).unwrap(),
            AtomicSkillRef::new("catalyst-ppt-pro", "1.0.1+release.34", &digest).unwrap(),
        ];

        let reconciled = reconcile_thread_default_skills(&stored_defaults, &available);
        assert_eq!(
            reconciled,
            vec![
                SkillReleaseRef::new("competitive-analysis", "1.0.5").unwrap(),
                SkillReleaseRef::new("catalyst-ppt-pro", "1.0.1").unwrap(),
            ]
        );
    }

    #[test]
    fn requested_skills_reconcile_stale_versions_but_keep_unknown_ids_for_rejection() {
        let available = BTreeMap::from([(
            "competitive-analysis".to_string(),
            SkillReleaseRef::new("competitive-analysis", "1.0.5").unwrap(),
        )]);
        let requested = vec![
            SkillSelection {
                id: "competitive-analysis".to_string(),
                version: "1.0.4+release.17".to_string(),
            },
            SkillSelection {
                id: "retired-skill".to_string(),
                version: "0.1.0".to_string(),
            },
        ];

        let reconciled = reconcile_requested_skills(&requested, &available).unwrap();
        assert_eq!(
            reconciled,
            vec![
                SkillReleaseRef::new("competitive-analysis", "1.0.5").unwrap(),
                SkillReleaseRef::new("retired-skill", "0.1.0").unwrap(),
            ]
        );
    }
}

/// A process-scoped adapter; per-submission capability selection remains borrowed input.
pub(crate) struct PrivateSkillPreparation {
    database: SharedDatabase,
    provider: Arc<PrivateSkillProvider>,
}
impl PrivateSkillPreparation {
    pub(crate) fn new(database: SharedDatabase, provider: Arc<PrivateSkillProvider>) -> Self {
        Self { database, provider }
    }
}
impl TurnSkillPreparation for PrivateSkillPreparation {
    fn prepare<'a>(
        &'a self,
        thread_id: &'a ThreadId,
        requested: &'a TurnCapabilityRequest,
    ) -> SkillPreparationFuture<'a> {
        Box::pin(async move {
            ProductSkillPreparer::new(
                self.database.clone(),
                self.provider.clone(),
                requested.clone(),
            )
            .prepare(thread_id)
            .await
        })
    }
}
