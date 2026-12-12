use std::time::{Duration, Instant};

use catalyst_selected_channel::followed_companies::{
    ChangeKind, CompanyModule, CompanyQuery, ConfirmedCompany, EventQuery, EventSeverity,
    FollowedCompaniesError, FollowedCompaniesStore, ModuleResultKind, ModuleRow, ModuleRunState,
    PageQuery, StructuredField, UpdateRunState,
};
use rusqlite::{Connection, params};

fn confirmed_company(code: &str, name: &str) -> ConfirmedCompany {
    ConfirmedCompany {
        unified_social_credit_code: code.to_owned(),
        name: name.to_owned(),
        qcc_key_no: format!("qcc-{code}"),
        status: Some("存续".to_owned()),
    }
}

#[test]
fn product_accounts_keep_follow_state_in_separate_domains() {
    let root = tempfile::tempdir().unwrap();
    let code = "91310000677833266F";
    let mut account_a = FollowedCompaniesStore::open_for_account(root.path(), "account-a").unwrap();
    account_a
        .follow(confirmed_company(code, "账号 A 企业"), 10)
        .unwrap();
    let mut account_b = FollowedCompaniesStore::open_for_account(root.path(), "account-b").unwrap();

    assert!(
        account_b
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
    account_b
        .follow(confirmed_company(code, "账号 B 企业"), 20)
        .unwrap();
    account_b.unfollow(code, 30).unwrap();

    let a = account_a.list_companies(CompanyQuery::default()).unwrap();
    assert_eq!(a.data.len(), 1);
    assert!(a.data[0].followed);
    assert_eq!(a.data[0].name, "账号 A 企业");
    assert!(
        account_b
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
}

#[test]
fn legacy_database_is_unowned_until_the_verified_account_claims_a_copy() {
    let root = tempfile::tempdir().unwrap();
    let code = "91310000677833266F";
    let mut legacy = FollowedCompaniesStore::open(root.path()).unwrap();
    legacy
        .follow(confirmed_company(code, "旧企业"), 10)
        .unwrap();
    drop(legacy);

    assert!(
        FollowedCompaniesStore::open_for_account(root.path(), "account-b")
            .unwrap()
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
    assert!(FollowedCompaniesStore::claim_legacy_for_account(root.path(), "account-a").unwrap());
    assert_eq!(
        FollowedCompaniesStore::open_for_account(root.path(), "account-a")
            .unwrap()
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data[0]
            .name,
        "旧企业"
    );
    assert!(root.path().join("followed-companies-v1.sqlite3").exists());
}

#[test]
fn store_uses_one_followed_companies_database_and_soft_unfollow() {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir(root.path().join("wechat")).unwrap();
    std::fs::write(root.path().join("wechat/marker"), b"untouched").unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(
            confirmed_company("91310000677833266F", "支付宝（中国）网络技术有限公司"),
            10,
        )
        .unwrap();
    store
        .follow(confirmed_company("91110000710928467L", "京东集团"), 11)
        .unwrap();
    store.unfollow("91110000710928467L", 12).unwrap();
    store.unfollow("91310000677833266F", 20).unwrap();
    store
        .follow(
            confirmed_company("91310000677833266F", "支付宝（中国）网络技术有限公司"),
            30,
        )
        .unwrap();
    assert!(root.path().join("followed-companies-v1.sqlite3").is_file());
    assert_eq!(
        store
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .len(),
        1
    );
    assert!(store.list_companies(CompanyQuery::default()).unwrap().data[0].followed);
    drop(store);

    assert_eq!(
        std::fs::read(root.path().join("wechat/marker")).unwrap(),
        b"untouched"
    );
    assert!(!root.path().join("wechat/wechat-v1.sqlite3").exists());
    let sqlite_files = std::fs::read_dir(root.path())
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".sqlite3"))
        .collect::<Vec<_>>();
    assert_eq!(sqlite_files, ["followed-companies-v1.sqlite3"]);

    let connection = Connection::open(root.path().join("followed-companies-v1.sqlite3")).unwrap();
    let persisted: (String, i64, Option<i64>, i64, String) = connection
        .query_row(
            "SELECT qcc_key_no, followed, unfollowed_at_ms, created_at_ms, name
             FROM followed_companies WHERE unified_social_credit_code=?1",
            ["91310000677833266F"],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        persisted,
        (
            "qcc-91310000677833266F".to_owned(),
            1,
            None,
            10,
            "支付宝（中国）网络技术有限公司".to_owned()
        )
    );
}

#[test]
fn schema_is_v2_with_exact_tables_keys_and_sqlite_settings() {
    let root = tempfile::tempdir().unwrap();
    let store = FollowedCompaniesStore::open(root.path()).unwrap();
    let path = store.database_path().to_owned();
    let connection = Connection::open(&path).unwrap();

    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    let journal_mode: String = connection
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 2);
    assert_eq!(journal_mode, "wal");

    let tables = connection
        .prepare(
            "SELECT name FROM sqlite_master
             WHERE type='table' AND name LIKE 'followed_%' ORDER BY name",
        )
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        tables,
        [
            "followed_companies",
            "followed_company_events",
            "followed_company_rows",
            "followed_company_snapshots",
            "followed_company_staging_rows",
            "followed_company_update_run_companies",
            "followed_company_update_run_modules",
            "followed_company_update_runs",
        ]
    );
    assert_eq!(
        primary_key(&connection, "followed_company_staging_rows"),
        ["run_id", "unified_social_credit_code", "module", "row_id"]
    );
    assert_eq!(
        primary_key(&connection, "followed_company_rows"),
        ["unified_social_credit_code", "module", "row_id"]
    );

    drop(connection);
    let mut store = store;
    assert!(
        store
            .begin_update_run("missing-company", &["missing".to_owned()], 1)
            .is_err()
    );
    let connection = Connection::open(&path).unwrap();
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM followed_company_update_runs WHERE run_id='missing-company'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 0, "foreign-key failure must roll back the run");
}

#[test]
fn current_rows_and_events_are_paged_and_staging_is_invisible() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    let code = "91310000677833266F";
    store
        .follow(
            confirmed_company(code, "支付宝（中国）网络技术有限公司"),
            10,
        )
        .unwrap();
    seed_run_current_rows_and_events(store.database_path(), code);

    let first = store
        .list_module_rows(
            code,
            CompanyModule::Shareholders,
            PageQuery {
                offset: 0,
                limit: 1,
            },
        )
        .unwrap();
    assert_eq!(first.total, 2);
    assert_eq!(first.next_offset, Some(1));
    assert_eq!(first.data[0].row_id, "current-1");

    let events = store
        .list_events(EventQuery {
            unified_social_credit_code: Some(code.to_owned()),
            module: Some(CompanyModule::Shareholders),
            offset: 0,
            limit: 1,
        })
        .unwrap();
    assert_eq!(events.total, 2);
    assert_eq!(events.next_offset, Some(1));
    assert_eq!(events.data[0].event_id, "event-new");
    assert_eq!(events.data[0].severity, EventSeverity::Attention);
    assert_eq!(events.data[0].change_kind, ChangeKind::Decreased);

    store
        .begin_update_run("run-stage", &[code.to_owned()], 200)
        .unwrap();
    store
        .begin_update_module("run-stage", code, CompanyModule::Shareholders, 201)
        .unwrap();
    store
        .stage_rows(
            "run-stage",
            code,
            CompanyModule::Shareholders,
            0,
            &[module_row("staged-1", "新股东")],
        )
        .unwrap();

    let visible = store
        .list_module_rows(code, CompanyModule::Shareholders, PageQuery::default())
        .unwrap();
    assert_eq!(
        visible
            .data
            .iter()
            .map(|row| row.row_id.as_str())
            .collect::<Vec<_>>(),
        ["current-1", "current-2"]
    );
    store
        .abort_staging("run-stage", code, CompanyModule::Shareholders)
        .unwrap();
    assert_eq!(staging_count(store.database_path(), "run-stage"), 0);
}

#[test]
fn numbered_table_rows_are_sorted_before_pagination() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    let code = "91310000677833266F";
    store
        .follow(
            confirmed_company(code, "支付宝（中国）网络技术有限公司"),
            10,
        )
        .unwrap();

    let connection = Connection::open(store.database_path()).unwrap();
    for (position, sequence) in ["20", "2", "未知", "1"].into_iter().enumerate() {
        let row_id = format!("shareholder-{position}");
        let fields = serde_json::to_string(&vec![StructuredField {
            key: "sequence".to_owned(),
            label: "序号".to_owned(),
            value: sequence.to_owned(),
        }])
        .unwrap();
        connection
            .execute(
                "INSERT INTO followed_company_rows
                 (unified_social_credit_code,module,row_id,position,fields_json,content_hash)
                 VALUES (?1,'shareholders',?2,?3,?4,?5)",
                params![
                    code,
                    row_id,
                    i64::try_from(position).unwrap(),
                    fields,
                    format!("hash-{position}")
                ],
            )
            .unwrap();
    }
    drop(connection);

    let first = store
        .list_module_rows(
            code,
            CompanyModule::Shareholders,
            PageQuery {
                offset: 0,
                limit: 2,
            },
        )
        .unwrap();
    let second = store
        .list_module_rows(
            code,
            CompanyModule::Shareholders,
            PageQuery {
                offset: 2,
                limit: 2,
            },
        )
        .unwrap();

    assert_eq!(
        first
            .data
            .iter()
            .chain(&second.data)
            .map(|row| row.fields[0].value.as_str())
            .collect::<Vec<_>>(),
        ["1", "2", "20", "未知"]
    );
}

#[test]
fn overview_and_detail_aggregate_only_committed_followed_company_state() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    let code = "91310000677833266F";
    store
        .follow(
            confirmed_company(code, "支付宝（中国）网络技术有限公司"),
            10,
        )
        .unwrap();
    store
        .follow(confirmed_company("91110000710928467L", "京东集团"), 11)
        .unwrap();
    store.unfollow("91110000710928467L", 12).unwrap();
    seed_detail_state(store.database_path(), code);

    let overview = store.overview().unwrap();
    assert_eq!(overview.followed_company_count, 1);
    assert_eq!(overview.latest_run_event_count, 2);
    assert_eq!(overview.attention_event_count, 1);
    assert_eq!(overview.needs_attention_company_count, 1);
    assert_eq!(overview.last_update_at_ms, Some(220));

    let detail = store.company_detail(code).unwrap();
    assert_eq!(detail.company.unified_social_credit_code, code);
    assert_eq!(detail.latest_update_state, Some(UpdateRunState::Partial));
    assert_eq!(detail.latest_update_error_code, None);
    assert_eq!(
        detail
            .modules
            .iter()
            .map(|module| module.module)
            .collect::<Vec<_>>(),
        CompanyModule::ALL
    );
    let overview_module = detail
        .modules
        .iter()
        .find(|module| module.module == CompanyModule::Overview)
        .unwrap();
    assert_eq!(overview_module.result_kind, Some(ModuleResultKind::Ready));
    assert_eq!(overview_module.last_success_at_ms, Some(210));
    assert_eq!(
        overview_module.latest_run_state,
        Some(ModuleRunState::Succeeded)
    );
    assert_eq!(overview_module.direct_rows[0].row_id, "direct:overview");
    let shareholders = detail
        .modules
        .iter()
        .find(|module| module.module == CompanyModule::Shareholders)
        .unwrap();
    assert_eq!(shareholders.result_kind, Some(ModuleResultKind::Ready));
    assert_eq!(shareholders.latest_run_state, Some(ModuleRunState::Failed));
    assert_eq!(
        shareholders.latest_run_result_kind,
        Some(ModuleResultKind::Failed)
    );
    assert_eq!(
        shareholders.latest_run_error_code.as_deref(),
        Some("module_failed")
    );
    assert!(shareholders.direct_rows.is_empty());
    let registration = detail
        .modules
        .iter()
        .find(|module| module.module == CompanyModule::Registration)
        .unwrap();
    assert_eq!(registration.result_kind, None);
    assert_eq!(registration.latest_run_state, None);
    let controller = detail
        .modules
        .iter()
        .find(|module| module.module == CompanyModule::ActualController)
        .unwrap();
    assert_eq!(controller.direct_rows[0].row_id, "direct:controller");

    assert!(matches!(
        store.company_detail("unknown"),
        Err(FollowedCompaniesError::NotFound)
    ));
}

#[test]
fn unfollow_returns_the_written_company_without_parsing_detail_rows() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    let code = "91310000677833266F";
    store
        .follow(
            confirmed_company(code, "支付宝（中国）网络技术有限公司"),
            10,
        )
        .unwrap();
    Connection::open(store.database_path())
        .unwrap()
        .execute(
            "INSERT INTO followed_company_rows
             (unified_social_credit_code,module,row_id,position,fields_json,content_hash)
             VALUES (?1,'overview','broken',0,'not-json','hash')",
            [code],
        )
        .unwrap();

    let company = store.unfollow(code, 20).unwrap();

    assert_eq!(company.unified_social_credit_code, code);
    assert!(!company.followed);
    assert_eq!(company.unfollowed_at_ms, Some(20));
}

#[test]
fn reopening_clears_staging_and_interrupts_every_running_scope() {
    let root = tempfile::tempdir().unwrap();
    let code = "91310000677833266F";
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(
            confirmed_company(code, "支付宝（中国）网络技术有限公司"),
            10,
        )
        .unwrap();
    store
        .begin_update_run("run-recover", &[code.to_owned()], 100)
        .unwrap();
    store
        .begin_update_module("run-recover", code, CompanyModule::Overview, 101)
        .unwrap();
    store
        .stage_rows(
            "run-recover",
            code,
            CompanyModule::Overview,
            0,
            &[module_row("staged", "待恢复")],
        )
        .unwrap();
    assert_eq!(staging_count(store.database_path(), "run-recover"), 1);
    drop(store);

    let store = FollowedCompaniesStore::open(root.path()).unwrap();
    assert_eq!(staging_count(store.database_path(), "run-recover"), 0);
    let connection = Connection::open(store.database_path()).unwrap();
    for (table, predicate) in [
        ("followed_company_update_runs", "run_id='run-recover'"),
        (
            "followed_company_update_run_companies",
            "run_id='run-recover'",
        ),
        (
            "followed_company_update_run_modules",
            "run_id='run-recover'",
        ),
    ] {
        let (state, finished_at_ms, error_code, failure_json): (
            String,
            Option<i64>,
            Option<String>,
            Option<String>,
        ) = connection
            .query_row(
                &format!(
                    "SELECT state, finished_at_ms, error_code, failure_json FROM {table} WHERE {predicate}"
                ),
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(state, "interrupted");
        let finished_at_ms = finished_at_ms.unwrap();
        assert_eq!(error_code.as_deref(), Some("core_restarted"));
        let failure: serde_json::Value =
            serde_json::from_str(failure_json.as_deref().unwrap()).unwrap();
        assert_eq!(failure["version"], 1);
        assert_eq!(failure["code"], "core_restarted");
        assert_eq!(failure["occurredAtMs"], finished_at_ms);
    }

    drop(connection);
    drop(store);
    let store = FollowedCompaniesStore::open(root.path()).unwrap();
    let detail = store.company_detail(code).unwrap();
    let overview = detail
        .modules
        .iter()
        .find(|module| module.module == CompanyModule::Overview)
        .unwrap();
    assert_eq!(
        overview
            .latest_run_failure
            .as_ref()
            .map(|failure| failure.code.as_str()),
        Some("core_restarted")
    );
    assert!(
        overview
            .latest_run_failure
            .as_ref()
            .is_some_and(|failure| failure.occurred_at_ms > 0)
    );
}

#[test]
fn v1_database_migrates_code_only_failures_without_touching_success_rows() {
    let root = tempfile::tempdir().unwrap();
    let path = {
        let store = FollowedCompaniesStore::open(root.path()).unwrap();
        store.database_path().to_owned()
    };
    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch(
            "ALTER TABLE followed_company_update_runs DROP COLUMN failure_json;
             ALTER TABLE followed_company_update_run_companies DROP COLUMN failure_json;
             ALTER TABLE followed_company_update_run_modules DROP COLUMN failure_json;
             PRAGMA user_version=1;",
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO followed_companies
             (unified_social_credit_code,qcc_key_no,name,followed,followed_at_ms,created_at_ms,updated_at_ms)
             VALUES ('failed-company','failed-key','失败企业',1,1,1,1),
                    ('success-company','success-key','成功企业',1,1,1,1)",
            [],
        )
        .unwrap();
    for (run_id, code, state) in [
        ("failed-run", "legacy_failure", "failed"),
        ("success-run", "", "succeeded"),
    ] {
        let error_code = (!code.is_empty()).then_some(code);
        let company = if state == "failed" {
            "failed-company"
        } else {
            "success-company"
        };
        connection
            .execute(
                "INSERT INTO followed_company_update_runs
                 (run_id,state,started_at_ms,finished_at_ms,total_companies,completed_companies,error_code)
                 VALUES (?1,?2,10,20,1,1,?3)",
                params![run_id, state, error_code],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO followed_company_update_run_companies
                 (run_id,unified_social_credit_code,queue_position,state,started_at_ms,finished_at_ms,error_code)
                 VALUES (?1,?2,0,?3,10,20,?4)",
                params![run_id, company, state, error_code],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO followed_company_update_run_modules
                 (run_id,unified_social_credit_code,module,state,result_kind,started_at_ms,finished_at_ms,error_code)
                 VALUES (?1,?2,'overview',?3,?4,10,20,?5)",
                params![
                    run_id,
                    company,
                    state,
                    if state == "failed" { "failed" } else { "ready" },
                    error_code
                ],
            )
            .unwrap();
    }
    drop(connection);

    let store = FollowedCompaniesStore::open(root.path()).unwrap();
    let failed = store.company_detail("failed-company").unwrap();
    assert_eq!(
        failed
            .latest_update_failure
            .as_ref()
            .map(|failure| (failure.code.as_str(), failure.occurred_at_ms)),
        Some(("legacy_failure", 20))
    );
    assert_eq!(
        failed.modules[0]
            .latest_run_failure
            .as_ref()
            .map(|failure| (failure.code.as_str(), failure.occurred_at_ms)),
        Some(("legacy_failure", 20))
    );
    let success = store.company_detail("success-company").unwrap();
    assert!(success.latest_update_failure.is_none());
    assert!(success.modules[0].latest_run_failure.is_none());
}

#[test]
fn v1_running_rows_recover_with_matching_error_code_and_failure_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let path = {
        let store = FollowedCompaniesStore::open(root.path()).unwrap();
        store.database_path().to_owned()
    };
    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch(
            "ALTER TABLE followed_company_update_runs DROP COLUMN failure_json;
             ALTER TABLE followed_company_update_run_companies DROP COLUMN failure_json;
             ALTER TABLE followed_company_update_run_modules DROP COLUMN failure_json;
             PRAGMA user_version=1;
             INSERT INTO followed_company_update_runs
               (run_id,state,started_at_ms,finished_at_ms,total_companies,completed_companies,error_code)
             VALUES ('legacy-running','running',10,NULL,1,0,'legacy_running_error');",
        )
        .unwrap();
    drop(connection);

    let store = FollowedCompaniesStore::open(root.path()).unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    let (state, error_code, failure_json): (String, String, String) = connection
        .query_row(
            "SELECT state,error_code,failure_json FROM followed_company_update_runs
             WHERE run_id='legacy-running'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    let failure: serde_json::Value = serde_json::from_str(&failure_json).unwrap();
    assert_eq!(state, "interrupted");
    assert_eq!(error_code, "core_restarted");
    assert_eq!(failure["code"], error_code);
}

#[test]
fn every_page_limit_is_restricted_to_one_through_two_hundred() {
    let root = tempfile::tempdir().unwrap();
    let store = FollowedCompaniesStore::open(root.path()).unwrap();
    for limit in [0, 201] {
        assert!(matches!(
            store.list_companies(CompanyQuery {
                followed: Some(true),
                offset: 0,
                limit,
            }),
            Err(FollowedCompaniesError::InvalidQuery)
        ));
        assert!(matches!(
            store.list_events(EventQuery {
                unified_social_credit_code: None,
                module: None,
                offset: 0,
                limit,
            }),
            Err(FollowedCompaniesError::InvalidQuery)
        ));
        assert!(matches!(
            store.list_module_rows(
                "code",
                CompanyModule::Overview,
                PageQuery { offset: 0, limit }
            ),
            Err(FollowedCompaniesError::InvalidQuery)
        ));
    }
}

#[test]
fn read_queries_reject_an_explicit_empty_credit_code() {
    let root = tempfile::tempdir().unwrap();
    let store = FollowedCompaniesStore::open(root.path()).unwrap();

    assert!(matches!(
        store.list_module_rows("", CompanyModule::Overview, PageQuery::default()),
        Err(FollowedCompaniesError::InvalidQuery)
    ));
    assert!(matches!(
        store.list_events(EventQuery {
            unified_social_credit_code: Some(String::new()),
            ..EventQuery::default()
        }),
        Err(FollowedCompaniesError::InvalidQuery)
    ));
}

#[test]
fn store_rejects_empty_identity_and_unknown_unfollow() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    for company in [
        ConfirmedCompany {
            unified_social_credit_code: String::new(),
            name: "企业".to_owned(),
            qcc_key_no: "key".to_owned(),
            status: None,
        },
        ConfirmedCompany {
            unified_social_credit_code: "code".to_owned(),
            name: String::new(),
            qcc_key_no: "key".to_owned(),
            status: None,
        },
        ConfirmedCompany {
            unified_social_credit_code: "code".to_owned(),
            name: "企业".to_owned(),
            qcc_key_no: String::new(),
            status: None,
        },
    ] {
        assert!(matches!(
            store.follow(company, 1),
            Err(FollowedCompaniesError::InvalidMutation)
        ));
    }
    assert!(matches!(
        store.unfollow("unknown", 2),
        Err(FollowedCompaniesError::NotFound)
    ));
}

#[test]
fn batch_follow_validates_every_company_before_writing_any_company() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    let valid = confirmed_company("91310000677833266F", "支付宝（中国）网络技术有限公司");
    let invalid = ConfirmedCompany {
        unified_social_credit_code: "91110000710928467L".to_owned(),
        name: "京东集团".to_owned(),
        qcc_key_no: String::new(),
        status: Some("存续".to_owned()),
    };

    assert!(matches!(
        store.follow_many(&[valid, invalid], 10),
        Err(FollowedCompaniesError::InvalidMutation)
    ));
    assert!(
        store
            .list_companies(CompanyQuery {
                followed: None,
                ..CompanyQuery::default()
            })
            .unwrap()
            .data
            .is_empty()
    );
}

#[test]
fn batch_follow_rolls_back_when_a_later_database_write_fails() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER reject_second_company
             BEFORE INSERT ON followed_companies
             WHEN NEW.unified_social_credit_code='91110000710928467L'
             BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
        )
        .unwrap();
    drop(connection);

    let result = store.follow_many(
        &[
            confirmed_company("91310000677833266F", "支付宝（中国）网络技术有限公司"),
            confirmed_company("91110000710928467L", "京东集团"),
        ],
        10,
    );

    assert!(matches!(result, Err(FollowedCompaniesError::Database(_))));
    assert!(
        store
            .list_companies(CompanyQuery {
                followed: None,
                ..CompanyQuery::default()
            })
            .unwrap()
            .data
            .is_empty()
    );
}

#[test]
fn staging_requires_an_existing_run_module_even_for_an_empty_page() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();

    let result = store.stage_rows(
        "missing-run",
        "missing-company",
        CompanyModule::Overview,
        0,
        &[],
    );

    assert!(matches!(result, Err(FollowedCompaniesError::NotFound)));
}

#[test]
fn writes_wait_for_the_configured_five_second_busy_timeout() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    let blocker = Connection::open(store.database_path()).unwrap();
    blocker.execute_batch("BEGIN IMMEDIATE").unwrap();
    let started = Instant::now();

    let result = store.follow(confirmed_company("code", "企业"), 1);

    let elapsed = started.elapsed();
    blocker.execute_batch("ROLLBACK").unwrap();
    assert!(result.is_err());
    assert!(
        elapsed >= Duration::from_millis(4_500),
        "elapsed={elapsed:?}"
    );
    assert!(elapsed < Duration::from_secs(7), "elapsed={elapsed:?}");
}

fn primary_key(connection: &Connection, table: &str) -> Vec<String> {
    let mut columns = connection
        .prepare(&format!("PRAGMA table_info({table})"))
        .unwrap()
        .query_map([], |row| {
            Ok((row.get::<_, i64>(5)?, row.get::<_, String>(1)?))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    columns.retain(|(position, _)| *position > 0);
    columns.sort_by_key(|(position, _)| *position);
    columns.into_iter().map(|(_, name)| name).collect()
}

fn module_row(row_id: &str, value: &str) -> ModuleRow {
    ModuleRow {
        row_id: row_id.to_owned(),
        fields: vec![StructuredField {
            key: "name".to_owned(),
            label: "名称".to_owned(),
            value: value.to_owned(),
        }],
    }
}

fn seed_run_current_rows_and_events(path: &std::path::Path, code: &str) {
    let connection = Connection::open(path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection
        .execute(
            "INSERT INTO followed_company_update_runs
             (run_id,state,started_at_ms,finished_at_ms,total_companies,completed_companies)
             VALUES ('run-current','succeeded',1,2,1,1)",
            [],
        )
        .unwrap();
    for (row_id, position, value) in [("current-1", 0, "旧股东甲"), ("current-2", 1, "旧股东乙")]
    {
        let fields = serde_json::to_string(&module_row(row_id, value).fields).unwrap();
        connection
            .execute(
                "INSERT INTO followed_company_rows
                 (unified_social_credit_code,module,row_id,position,fields_json,content_hash)
                 VALUES (?1,'shareholders',?2,?3,?4,?5)",
                params![code, row_id, position, fields, format!("hash-{row_id}")],
            )
            .unwrap();
    }
    for (event_id, severity, change_kind, discovered_at_ms) in [
        ("event-old", "normal", "added", 10),
        ("event-new", "attention", "decreased", 20),
    ] {
        connection
            .execute(
                "INSERT INTO followed_company_events
                 (event_id,run_id,unified_social_credit_code,module,schema_version,severity,
                  change_kind,row_id,field_key,field_label,before_json,after_json,discovered_at_ms)
                 VALUES (?1,'run-current',?2,'shareholders',1,?3,?4,NULL,'amount','持股比例',
                         ?5,?6,?7)",
                params![
                    event_id,
                    code,
                    severity,
                    change_kind,
                    "\"20%\"",
                    "\"10%\"",
                    discovered_at_ms
                ],
            )
            .unwrap();
    }
}

fn seed_detail_state(path: &std::path::Path, code: &str) {
    let connection = Connection::open(path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection
        .execute(
            "INSERT INTO followed_company_update_runs
             (run_id,state,started_at_ms,finished_at_ms,total_companies,completed_companies)
             VALUES ('run-old','succeeded',100,120,1,1)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO followed_company_update_runs
             (run_id,state,started_at_ms,finished_at_ms,total_companies,completed_companies)
             VALUES ('run-detail','partial',200,220,1,1)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO followed_company_events
             (event_id,run_id,unified_social_credit_code,module,schema_version,severity,
              change_kind,field_key,field_label,discovered_at_ms)
             VALUES ('old-attention','run-old',?1,'shareholders',1,'attention','changed',
                     'name','名称',110)",
            [code],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO followed_company_update_run_companies
             (run_id,unified_social_credit_code,queue_position,state,started_at_ms,finished_at_ms)
             VALUES ('run-detail',?1,0,'partial',200,220)",
            [code],
        )
        .unwrap();
    for (module, state, result_kind, last_success_at, error_code) in [
        ("overview", "succeeded", Some("ready"), Some(210), None),
        (
            "shareholders",
            "failed",
            Some("failed"),
            Some(190),
            Some("module_failed"),
        ),
    ] {
        connection
            .execute(
                "INSERT INTO followed_company_update_run_modules
                 (run_id,unified_social_credit_code,module,state,result_kind,finished_at_ms,error_code)
                 VALUES ('run-detail',?1,?2,?3,?4,220,?5)",
                params![code, module, state, result_kind, error_code],
            )
            .unwrap();
        let row = module_row(
            if module == "overview" {
                "direct:overview"
            } else {
                "shareholder-1"
            },
            if module == "overview" {
                "企业概况"
            } else {
                "旧股东"
            },
        );
        let fields = serde_json::to_string(&row.fields).unwrap();
        connection
            .execute(
                "INSERT INTO followed_company_rows
                 (unified_social_credit_code,module,row_id,position,fields_json,content_hash)
                 VALUES (?1,?2,?3,0,?4,'hash')",
                params![code, module, row.row_id, fields],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO followed_company_snapshots
                 (unified_social_credit_code,module,schema_version,result_kind,payload_json,
                  content_hash,last_success_run_id,last_success_at_ms)
                 VALUES (?1,?2,1,'ready','[]','hash','run-detail',?3)",
                params![code, module, last_success_at],
            )
            .unwrap();
    }
    for (event_id, severity) in [
        ("detail-event-normal", "normal"),
        ("detail-event-attn", "attention"),
    ] {
        connection
            .execute(
                "INSERT INTO followed_company_events
                 (event_id,run_id,unified_social_credit_code,module,schema_version,severity,
                  change_kind,field_key,field_label,discovered_at_ms)
                 VALUES (?1,'run-detail',?2,'shareholders',1,?3,'changed','name','名称',215)",
                params![event_id, code, severity],
            )
            .unwrap();
    }
    let controller_fields =
        serde_json::to_string(&module_row("direct:controller", "控制人").fields).unwrap();
    connection
        .execute(
            "INSERT INTO followed_company_rows
             (unified_social_credit_code,module,row_id,position,fields_json,content_hash)
             VALUES (?1,'actual_controller','direct:controller',0,?2,'controller-hash')",
            params![code, controller_fields],
        )
        .unwrap();
}

fn staging_count(path: &std::path::Path, run_id: &str) -> i64 {
    Connection::open(path)
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM followed_company_staging_rows WHERE run_id=?1",
            [run_id],
            |row| row.get(0),
        )
        .unwrap()
}
