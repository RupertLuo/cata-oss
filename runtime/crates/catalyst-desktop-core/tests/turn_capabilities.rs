use std::fs;
use std::path::Path;

use catalyst_desktop_core::application::capability_resolver::{
    CapabilityPolicyCatalog, CapabilityResolver, CapabilityResolverError, TurnCapabilitySelection,
};
use catalyst_desktop_core::domain::turn_capabilities::SkillReleaseRef;

fn skill(id: &str, version: &str) -> SkillReleaseRef {
    SkillReleaseRef::new(id, version).unwrap()
}

fn catalog() -> CapabilityPolicyCatalog {
    CapabilityPolicyCatalog::new(vec![
        skill("research", "1.0.0"),
        skill("valuation", "1.0.0"),
        skill("web-search", "2.0.0"),
    ])
    .unwrap()
}

#[test]
fn every_turn_allows_the_catalog_and_unions_duplicate_explicit_skills() {
    let catalog = catalog();
    let resolver = CapabilityResolver::new(&catalog);
    let view = resolver
        .resolve(TurnCapabilitySelection {
            explicit_skills: vec![
                skill("valuation", "1.0.0"),
                skill("research", "1.0.0"),
                skill("valuation", "1.0.0"),
            ],
            external_roots: vec![],
        })
        .unwrap();

    assert_eq!(
        view.allowed_skills,
        vec![
            skill("research", "1.0.0"),
            skill("valuation", "1.0.0"),
            skill("web-search", "2.0.0")
        ]
    );
    assert_eq!(
        view.explicit_skills,
        vec![skill("research", "1.0.0"), skill("valuation", "1.0.0")]
    );
    assert_eq!(view.policy_revision.len(), 64);
    assert!(
        view.policy_revision
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    );
}

#[test]
fn unknown_skill_versions_fail_closed() {
    let catalog = catalog();
    let resolver = CapabilityResolver::new(&catalog);
    let unknown = resolver
        .resolve(TurnCapabilitySelection {
            explicit_skills: vec![skill("research", "9.0.0")],
            external_roots: vec![],
        })
        .unwrap_err();
    assert_eq!(
        unknown,
        CapabilityResolverError::UnknownSkillRelease(skill("research", "9.0.0"))
    );

    let missing = resolver
        .resolve(TurnCapabilitySelection {
            explicit_skills: vec![skill("absent", "1.0.0")],
            external_roots: vec![],
        })
        .unwrap_err();
    assert_eq!(
        missing,
        CapabilityResolverError::UnknownSkillRelease(skill("absent", "1.0.0"))
    );
}

#[test]
fn policy_revision_is_deterministic_and_changes_with_the_effective_view() {
    let catalog = catalog();
    let resolver = CapabilityResolver::new(&catalog);
    let base = resolver
        .resolve(TurnCapabilitySelection {
            explicit_skills: vec![],
            external_roots: vec![],
        })
        .unwrap();
    let repeated = resolver
        .resolve(TurnCapabilitySelection {
            explicit_skills: vec![],
            external_roots: vec![],
        })
        .unwrap();
    let changed = resolver
        .resolve(TurnCapabilitySelection {
            explicit_skills: vec![skill("research", "1.0.0")],
            external_roots: vec![],
        })
        .unwrap();

    assert_eq!(base.policy_revision, repeated.policy_revision);
    assert_ne!(base.policy_revision, changed.policy_revision);
}

/// Expert teams and, later, Expert profiles were both retired. Nothing outside
/// the historical migration registrations may still name them.
#[test]
fn capability_source_surface_has_no_retired_profile_symbols() {
    let source_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let retired_symbols = [
        "ExpertTeam",
        "expert_team",
        "ExpertCapabilityPolicy",
        "ActiveProfileRef",
        "ProfileReleaseRef",
    ];
    let migration_registry = Path::new("src/infrastructure/sqlite/mod.rs");
    let allowed_legacy_registrations = [
        // Migration 15/16/19 registration lines (multi-line after rustfmt).
        r#""expert_team_runs","#,
        r#"include_str!("../../../migrations/0015_expert_team_runs.sql"),"#,
        r#""expert_team_orchestration","#,
        r#"include_str!("../../../migrations/0016_expert_team_orchestration.sql"),"#,
        r#""retire_expert_teams","#,
        r#"include_str!("../../../migrations/0019_retire_expert_teams_and_turn_presentations.sql"),"#,
    ];
    let mut pending = vec![source_root];

    while let Some(path) = pending.pop() {
        for entry in fs::read_dir(path).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.is_dir() {
                pending.push(path);
                continue;
            }

            let relative = path.strip_prefix(env!("CARGO_MANIFEST_DIR")).unwrap();
            let relative_display = relative.to_string_lossy();
            let source = fs::read_to_string(&path).unwrap();
            assert!(
                !retired_symbols
                    .iter()
                    .any(|symbol| relative_display.contains(symbol)),
                "retired profile surface remains in {relative_display}"
            );
            for (index, line) in source.lines().enumerate() {
                let contains_retired_symbol =
                    retired_symbols.iter().any(|symbol| line.contains(symbol));
                let allowed_legacy_registration = relative == migration_registry
                    && allowed_legacy_registrations.contains(&line.trim());
                assert!(
                    !contains_retired_symbol || allowed_legacy_registration,
                    "retired profile surface remains in {relative_display}:{}",
                    index + 1
                );
            }
        }
    }
}
