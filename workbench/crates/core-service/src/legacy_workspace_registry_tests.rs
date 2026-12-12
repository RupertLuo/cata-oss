use super::*;

#[test]
fn workspace_recovery_requires_the_receipt_and_preserves_unfinished_mutations_atomically() {
    let directory = tempfile::tempdir().unwrap();
    let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    let owner_b = registry.resolve_or_create_owner("account-b", 1).unwrap();
    assert_eq!(registry.legacy_workspace_cutoff(&owner_a).unwrap(), None);
    registry
        .claim_legacy_once_for_single_account_upgrade(&owner_a, &[], &[], 1, 100)
        .unwrap();
    assert_eq!(
        registry.legacy_workspace_cutoff(&owner_a).unwrap(),
        Some(100)
    );
    assert_eq!(registry.legacy_workspace_cutoff(&owner_b).unwrap(), None);
    let pending = ResourceOwnership::new(
        "runtime_task",
        "pending-group",
        OwnerScope::account(owner_b),
        1,
        10,
    )
    .unwrap();
    registry
        .begin_workspace_mutation(
            WorkspaceMutationOperation::TaskCreate,
            &pending,
            0,
            "pending-request",
            "sha256:pending-intent",
            10,
        )
        .unwrap();
    let resources = [
        LegacyResource::account("runtime_project", "old-project").unwrap(),
        LegacyResource::account("runtime_task", "pending-group").unwrap(),
    ];
    assert!(matches!(
        registry.claim_legacy_once_for_single_account_upgrade(&owner_a, &resources, &[], 1, 200,),
        Err(AccountOwnerRegistryError::OwnershipConflict)
    ));
    assert!(
        registry
            .lookup("runtime_project", "old-project")
            .unwrap()
            .is_none()
    );
    assert!(
        registry
            .lookup("runtime_task", "pending-group")
            .unwrap()
            .is_none()
    );
    assert_eq!(registry.legacy_claim_owner().unwrap(), Some(owner_a));
    let connection = lock(&registry.connection).unwrap();
    assert_eq!(
        connection
            .query_row(
                "SELECT resource_count FROM legacy_claim_receipts",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    assert_eq!(
        connection
            .query_row("SELECT state FROM workspace_mutation_receipts", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
        "prepared"
    );
}
