use catalyst_selected_channel::home::{HOME_TURN_RESERVATION_TTL_MS, HomeError, HomeStore};

#[test]
fn home_store_isolates_accounts_orders_history_and_recovers_turn_links() {
    let root = tempfile::tempdir().unwrap();
    let mut store = HomeStore::open(root.path()).unwrap();

    store
        .register_conversation("account-a", "main-old", 10)
        .unwrap();
    store
        .register_conversation("account-a", "main-new", 20)
        .unwrap();
    store
        .register_conversation("account-b", "main-b", 30)
        .unwrap();
    store
        .register_side_conversation("account-a", "main-old", "side-a", 11)
        .unwrap();
    store
        .select_conversation("account-a", Some("main-old"), 12)
        .unwrap();

    assert!(store.owns_thread("account-a", "main-old").unwrap());
    assert!(store.owns_thread("account-a", "side-a").unwrap());
    assert!(!store.owns_thread("account-b", "side-a").unwrap());
    assert_eq!(store.list_conversations("account-a").unwrap().len(), 2);
    assert_eq!(
        store
            .side_conversations_for_parent("account-a", "main-old")
            .unwrap()[0]
            .thread_id,
        "side-a"
    );
    assert_eq!(
        store.selected_conversation("account-a").unwrap().as_deref(),
        Some("main-old")
    );
    assert_eq!(store.selected_conversation("account-b").unwrap(), None);

    begin_turn(
        &mut store,
        (
            "account-a",
            7,
            "main-old",
            "request-main",
            "runtime-request-main",
            "sha256:main",
            40,
        ),
    )
    .unwrap();
    begin_turn(
        &mut store,
        (
            "account-a",
            7,
            "side-a",
            "request-side",
            "runtime-request-side",
            "sha256:side",
            41,
        ),
    )
    .unwrap();
    drop(store);
    let mut store = HomeStore::open(root.path()).unwrap();
    assert_eq!(store.pending_turns().unwrap().len(), 2);
    store
        .commit_turn("account-a", 7, "request-main", "turn-main", 50)
        .unwrap();
    store.abort_turn("account-a", 7, "request-side").unwrap();

    assert_eq!(
        store
            .snapshot_for_turn("account-a", "main-old", "turn-main")
            .unwrap()
            .as_deref(),
        Some("sha256:main")
    );
    assert!(store.pending_turns().unwrap().is_empty());
    assert_eq!(
        store.referenced_snapshot_digests().unwrap(),
        vec!["sha256:main"]
    );
    assert_eq!(
        store
            .list_conversations("account-a")
            .unwrap()
            .into_iter()
            .map(|conversation| conversation.thread_id)
            .collect::<Vec<_>>(),
        ["main-old", "main-new"]
    );

    store.remove_conversation("account-a", "main-old").unwrap();
    assert!(!store.owns_thread("account-a", "main-old").unwrap());
    assert!(!store.owns_thread("account-a", "side-a").unwrap());
    assert_eq!(store.selected_conversation("account-a").unwrap(), None);
    assert!(store.referenced_snapshot_digests().unwrap().is_empty());
}

#[test]
fn home_store_rejects_invalid_or_cross_account_identifiers() {
    let root = tempfile::tempdir().unwrap();
    let mut store = HomeStore::open(root.path()).unwrap();
    let maximum = "a".repeat(512);
    let too_long = "a".repeat(513);

    store
        .register_conversation("account-a", &maximum, 10)
        .unwrap();
    assert!(matches!(
        store.register_conversation("account-a", &too_long, 11),
        Err(HomeError::InvalidInput)
    ));
    assert!(matches!(
        store.register_conversation("account\0a", "thread", 12),
        Err(HomeError::InvalidInput)
    ));
    assert!(matches!(
        store.register_side_conversation("account-b", &maximum, "side", 13),
        Err(HomeError::InvalidInput)
    ));
    assert!(matches!(
        store.select_conversation("account-b", Some(&maximum), 14),
        Err(HomeError::InvalidInput)
    ));
    assert!(matches!(
        begin_turn(
            &mut store,
            (
                "account-b",
                1,
                maximum.as_str(),
                "request",
                "runtime-request",
                "sha256:value",
                15,
            )
        ),
        Err(HomeError::InvalidInput)
    ));
}

#[test]
fn turn_requests_are_isolated_by_account_and_epoch() {
    let root = tempfile::tempdir().unwrap();
    let mut store = HomeStore::open(root.path()).unwrap();
    store
        .register_conversation("account-a", "thread-a", 1)
        .unwrap();
    store
        .register_conversation("account-b", "thread-b", 1)
        .unwrap();

    for (account, epoch, thread) in [
        ("account-a", 1, "thread-a"),
        ("account-a", 2, "thread-a"),
        ("account-b", 1, "thread-b"),
    ] {
        begin_turn(
            &mut store,
            (
                account,
                epoch,
                thread,
                "same-request",
                "runtime-same-request",
                "sha256:value",
                2,
            ),
        )
        .unwrap();
    }
    assert!(matches!(
        begin_turn(
            &mut store,
            (
                "account-a",
                1,
                "thread-a",
                "same-request",
                "runtime-same-request",
                "sha256:value",
                3,
            )
        ),
        Err(HomeError::RequestExists)
    ));
    assert_eq!(store.pending_turns().unwrap().len(), 3);
}

#[test]
fn legacy_turn_snapshot_schema_is_migrated_without_losing_rows() {
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("home-v1.sqlite3");
    let connection = rusqlite::Connection::open(&database).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE home_turn_snapshots (
               client_request_id TEXT PRIMARY KEY,
               account_id TEXT NOT NULL,
               thread_id TEXT NOT NULL,
               turn_id TEXT,
               snapshot_digest TEXT NOT NULL,
               created_at_ms INTEGER NOT NULL,
               committed_at_ms INTEGER,
               UNIQUE (account_id, thread_id, turn_id)
             );
             INSERT INTO home_turn_snapshots VALUES(
               'legacy-request','account-a','thread-a','turn-a','sha256:legacy',1,2
             );",
        )
        .unwrap();
    drop(connection);

    let store = HomeStore::open(root.path()).unwrap();
    assert_eq!(
        store
            .snapshot_for_turn("account-a", "thread-a", "turn-a")
            .unwrap()
            .as_deref(),
        Some("sha256:legacy")
    );
    let connection = rusqlite::Connection::open(database).unwrap();
    assert_eq!(
        connection
            .query_row(
                "SELECT account_epoch,runtime_client_request_id FROM home_turn_snapshots
                 WHERE client_request_id='legacy-request'",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .unwrap(),
        (0, "legacy-request".to_owned())
    );
}

#[test]
fn composite_key_schema_backfills_runtime_request_id_without_losing_rows() {
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("home-v1.sqlite3");
    let connection = rusqlite::Connection::open(&database).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE home_turn_snapshots (
               account_id TEXT NOT NULL,
               account_epoch INTEGER NOT NULL,
               client_request_id TEXT NOT NULL,
               thread_id TEXT,
               turn_id TEXT,
               snapshot_digest TEXT NOT NULL,
               created_at_ms INTEGER NOT NULL,
               committed_at_ms INTEGER,
               PRIMARY KEY (account_id, account_epoch, client_request_id),
               UNIQUE (account_id, account_epoch, thread_id, turn_id)
             );
             INSERT INTO home_turn_snapshots VALUES(
               'account-a',7,'external-request','thread-a',NULL,'sha256:pending',1,NULL
             );",
        )
        .unwrap();
    drop(connection);

    let store = HomeStore::open(root.path()).unwrap();
    let pending = store.pending_turns().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].client_request_id, "external-request");
    assert_eq!(pending[0].runtime_client_request_id, "external-request");
}

#[test]
fn reservation_reclaim_requires_an_expired_unassociated_row() {
    let root = tempfile::tempdir().unwrap();
    let mut store = HomeStore::open(root.path()).unwrap();
    store
        .register_conversation("account-a", "thread-a", 1)
        .unwrap();
    store
        .reserve_turn(
            "account-a",
            4,
            "orphan-request",
            "runtime-orphan",
            "sha256:orphan",
            100,
        )
        .unwrap();
    begin_turn(
        &mut store,
        (
            "account-a",
            4,
            "thread-a",
            "pending-request",
            "runtime-pending",
            "sha256:pending",
            101,
        ),
    )
    .unwrap();
    begin_turn(
        &mut store,
        (
            "account-a",
            4,
            "thread-a",
            "committed-request",
            "runtime-committed",
            "sha256:committed",
            102,
        ),
    )
    .unwrap();
    store
        .commit_turn("account-a", 4, "committed-request", "turn-a", 103)
        .unwrap();
    drop(store);

    let mut reopened = HomeStore::open(root.path()).unwrap();
    assert!(matches!(
        reopened.reserve_turn(
            "account-a",
            4,
            "orphan-request",
            "runtime-retry",
            "sha256:retry",
            100 + HOME_TURN_RESERVATION_TTL_MS - 1,
        ),
        Err(HomeError::RequestExists)
    ));
    reopened
        .reserve_turn(
            "account-a",
            4,
            "orphan-request",
            "runtime-retry",
            "sha256:retry",
            100 + HOME_TURN_RESERVATION_TTL_MS,
        )
        .unwrap();
    assert!(matches!(
        reopened.reserve_turn(
            "account-a",
            4,
            "pending-request",
            "runtime-retry",
            "sha256:retry",
            101 + HOME_TURN_RESERVATION_TTL_MS,
        ),
        Err(HomeError::RequestExists)
    ));
    assert_eq!(
        reopened
            .snapshot_for_turn("account-a", "thread-a", "turn-a")
            .unwrap()
            .as_deref(),
        Some("sha256:committed")
    );
}

fn begin_turn(
    store: &mut HomeStore,
    (account_id, account_epoch, thread_id, request_id, runtime_request_id, digest, now_ms): (
        &str,
        u64,
        &str,
        &str,
        &str,
        &str,
        i64,
    ),
) -> Result<(), HomeError> {
    store.reserve_turn(
        account_id,
        account_epoch,
        request_id,
        runtime_request_id,
        digest,
        now_ms,
    )?;
    if let Err(error) = store.associate_turn(account_id, account_epoch, request_id, thread_id) {
        let _ = store.abort_turn(account_id, account_epoch, request_id);
        return Err(error);
    }
    Ok(())
}

#[test]
fn legacy_schema_backup_failure_preserves_unversioned_and_current_version_rows() {
    for version in [0, 1] {
        let root = tempfile::tempdir().unwrap();
        let database = root.path().join("home-v1.sqlite3");
        let connection = rusqlite::Connection::open(&database).unwrap();
        connection.execute_batch(
            "CREATE TABLE home_turn_snapshots(value TEXT); INSERT INTO home_turn_snapshots VALUES ('customer-data');"
        ).unwrap();
        connection
            .pragma_update(None, "user_version", version)
            .unwrap();
        std::fs::write(root.path().join(".schema-backups"), b"blocked directory").unwrap();

        assert!(matches!(
            HomeStore::open(root.path()),
            Err(HomeError::Migration(_))
        ));
        assert_eq!(
            connection
                .query_row("SELECT value FROM home_turn_snapshots", [], |row| row
                    .get::<_, String>(0))
                .unwrap(),
            "customer-data"
        );
        assert_eq!(
            connection
                .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            version
        );
        assert!(!root.path().join(".quarantined-data").exists());
    }
}

#[test]
fn future_schema_is_rejected_before_home_schema_changes() {
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("home-v1.sqlite3");
    let connection = rusqlite::Connection::open(&database).unwrap();
    connection.execute_batch("CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES ('customer-data'); PRAGMA user_version=2;").unwrap();
    assert!(matches!(
        HomeStore::open(root.path()),
        Err(HomeError::SchemaTooNew(2))
    ));
    assert_eq!(
        connection
            .query_row("SELECT value FROM future_data", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        "customer-data"
    );
    assert_eq!(
        connection
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name='home_turn_snapshots'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[test]
fn corrupt_home_database_open_preserves_original_bytes_without_rebuilding() {
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("home-v1.sqlite3");
    let original = b"not a SQLite database: retained customer evidence";
    std::fs::write(&database, original).unwrap();

    assert!(matches!(
        HomeStore::open(root.path()),
        Err(HomeError::Migration(
            migration_support::MigrationError::IntegrityCheckFailed
        ))
    ));
    assert_eq!(std::fs::read(&database).unwrap(), original);
    assert!(!root.path().join(".schema-backups").exists());
    assert!(!root.path().join(".quarantined-data").exists());
}
