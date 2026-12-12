use std::path::PathBuf;

use catalyst_desktop_core::domain::capabilities::{
    PackageCatalog, PackageCatalogError, PackageDescriptor, PackageExposure, PackageKind,
};

fn package(
    id: &str,
    path: &str,
    kind: PackageKind,
    exposure: PackageExposure,
) -> PackageDescriptor {
    PackageDescriptor {
        id: id.to_string(),
        path: PathBuf::from(path),
        kind,
        origin: "product".to_string(),
        exposure,
    }
}

#[test]
fn catalog_preserves_every_kind_delivery_and_exposure_and_filters_deterministically() {
    let catalog = PackageCatalog::new(vec![
        package(
            "valuation",
            "valuation",
            PackageKind::Skill,
            PackageExposure::User,
        ),
        package(
            "skill-creator",
            "skill-creator",
            PackageKind::InternalSkill,
            PackageExposure::Internal,
        ),
    ])
    .unwrap();

    assert_eq!(catalog.len(), 2);
    assert!(!catalog.is_empty());
    assert_eq!(
        catalog.get("valuation").unwrap().path,
        PathBuf::from("valuation")
    );
    assert_eq!(
        catalog
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        vec!["skill-creator", "valuation"]
    );
    assert_eq!(
        catalog
            .iter_by_exposure(PackageExposure::User)
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        vec!["valuation"]
    );
}

#[test]
fn catalog_rejects_duplicate_ids() {
    let entry = package(
        "valuation",
        "valuation",
        PackageKind::Skill,
        PackageExposure::User,
    );

    assert_eq!(
        PackageCatalog::new(vec![entry.clone(), entry]),
        Err(PackageCatalogError::DuplicateId("valuation".to_string()))
    );
}

#[test]
fn catalog_rejects_empty_absolute_and_parent_paths() {
    for (id, path, expected) in [
        (
            "empty",
            "",
            PackageCatalogError::EmptyPath("empty".to_string()),
        ),
        (
            "absolute",
            if cfg!(windows) {
                r"C:\skills\absolute"
            } else {
                "/skills/absolute"
            },
            PackageCatalogError::NonRelativePath("absolute".to_string()),
        ),
        (
            "parent",
            "skills/../private",
            PackageCatalogError::ParentPath("parent".to_string()),
        ),
    ] {
        let result = PackageCatalog::new(vec![package(
            id,
            path,
            PackageKind::Skill,
            PackageExposure::User,
        )]);
        assert_eq!(result, Err(expected));
    }
}

#[test]
fn internal_skills_are_never_user_visible() {
    assert_eq!(
        PackageCatalog::new(vec![package(
            "skill-creator",
            "skill-creator",
            PackageKind::InternalSkill,
            PackageExposure::User,
        )]),
        Err(PackageCatalogError::InvalidInternalExposure(
            "skill-creator".to_string()
        ))
    );
}

#[test]
fn retired_team_only_exposure_does_not_deserialize() {
    assert!(serde_json::from_str::<PackageExposure>("\"team-only\"").is_err());
}

#[test]
fn ids_and_origins_must_not_be_blank() {
    let blank_id = package(" ", "skill", PackageKind::Skill, PackageExposure::User);
    assert_eq!(
        PackageCatalog::new(vec![blank_id]),
        Err(PackageCatalogError::EmptyId)
    );

    let mut blank_origin = package("skill", "skill", PackageKind::Skill, PackageExposure::User);
    blank_origin.origin = " ".to_string();
    assert_eq!(
        PackageCatalog::new(vec![blank_origin]),
        Err(PackageCatalogError::EmptyOrigin("skill".to_string()))
    );
}
