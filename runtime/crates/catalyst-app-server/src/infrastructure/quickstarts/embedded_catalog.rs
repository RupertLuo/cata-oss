//! Embedded QuickStart configuration bound to the installed exact Skill release catalog.
use catalyst_desktop_core::application::quickstart_service::QuickStartService;
use catalyst_desktop_core::domain::skills::AtomicSkillRef;
use catalyst_private_skills::PrivateSkillProvider;

pub(crate) const CONFIGS: &[(&str, &str)] = &[
    (
        "comparable-cases.json",
        include_str!("../../../resources/quickstarts/comparable-cases.json"),
    ),
    (
        "professional-memo.json",
        include_str!("../../../resources/quickstarts/professional-memo.json"),
    ),
    (
        "market-research.json",
        include_str!("../../../resources/quickstarts/market-research.json"),
    ),
];

pub(crate) fn load_quickstart_catalog(provider: &PrivateSkillProvider) -> QuickStartService {
    let releases = provider
        .release_catalog()
        .into_iter()
        .filter_map(|release| {
            AtomicSkillRef::new(
                release.identity.skill_id,
                release.identity.version,
                release.identity.ciphertext_sha256,
            )
            .ok()
        })
        .collect::<Vec<_>>();
    QuickStartService::load(CONFIGS, &releases)
}

#[cfg(test)]
pub(crate) fn empty_quickstart_catalog() -> QuickStartService {
    QuickStartService::load(CONFIGS, &[])
}
