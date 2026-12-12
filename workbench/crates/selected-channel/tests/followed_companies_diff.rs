use catalyst_selected_channel::followed_companies::{
    CompanyModule, ConfirmedCompany, EventQuery, EventSeverity, FollowedCompaniesError,
    FollowedCompaniesStore, ModuleResultKind, ModuleRow, PageQuery, StructuredField, stable_row_id,
};
use rusqlite::Connection;

const CODE: &str = "91310000677833266F";

#[test]
fn first_success_is_baseline_and_second_success_emits_atomic_attention_changes() {
    let (_root, mut store) = open_store();
    commit_rows(
        &mut store,
        "run-1",
        CompanyModule::Shareholders,
        1,
        vec![
            shareholder("alice", "张三", "40%"),
            shareholder("bob", "李四", "10%"),
        ],
    );
    assert!(events(&store).is_empty());

    commit_rows(
        &mut store,
        "run-2",
        CompanyModule::Shareholders,
        1,
        vec![
            shareholder("carol", "王五", "15%"),
            shareholder("alice", "张三", "35%"),
        ],
    );

    let mut actual = events(&store);
    actual.sort_by(|left, right| left.event_id.cmp(&right.event_id));
    assert_eq!(actual.len(), 3);
    assert!(
        actual
            .iter()
            .all(|event| event.severity == EventSeverity::Attention)
    );
    let percentage = actual
        .iter()
        .find(|event| event.field_key == "shareholdingPercentage")
        .unwrap();
    assert_eq!(percentage.before, Some(serde_json::json!("40%")));
    assert_eq!(percentage.after, Some(serde_json::json!("35%")));
    assert_eq!(percentage.row_id.as_deref(), Some("alice"));
    assert_eq!(
        actual
            .iter()
            .filter(|event| event.field_key == "__row__")
            .count(),
        2
    );
    assert_eq!(
        store
            .list_module_rows(CODE, CompanyModule::Shareholders, PageQuery::default())
            .unwrap()
            .data
            .iter()
            .map(|row| row.row_id.as_str())
            .collect::<Vec<_>>(),
        ["alice", "carol"]
    );
}

#[test]
fn ready_and_empty_transitions_replace_rows_and_emit_adds_or_removals_after_baseline() {
    let (_root, mut store) = open_store();
    commit_rows(
        &mut store,
        "run-1",
        CompanyModule::Branches,
        1,
        vec![named_row("sh", "上海分公司"), named_row("bj", "北京分公司")],
    );
    commit_row_result(
        &mut store,
        "run-2",
        CompanyModule::Branches,
        1,
        ModuleResultKind::Empty,
        vec![],
    );
    assert_eq!(events(&store).len(), 2);
    assert!(
        store
            .list_module_rows(CODE, CompanyModule::Branches, PageQuery::default())
            .unwrap()
            .data
            .is_empty()
    );

    commit_rows(
        &mut store,
        "run-3",
        CompanyModule::Branches,
        1,
        vec![named_row("sz", "深圳分公司")],
    );
    let current_events = events(&store);
    assert_eq!(current_events.len(), 3);
    assert!(current_events.iter().any(|event| {
        event.row_id.as_deref() == Some("sz")
            && event.change_kind.as_str() == "added"
            && event.before.is_none()
    }));

    let (_other_root, mut other) = open_store();
    commit_row_result(
        &mut other,
        "empty-baseline",
        CompanyModule::Branches,
        1,
        ModuleResultKind::Empty,
        vec![],
    );
    assert!(events(&other).is_empty());
}

#[test]
fn status_only_draws_attention_for_actual_deterioration() {
    let (_root, mut store) = open_store();
    commit_direct(
        &mut store,
        "run-1",
        CompanyModule::Overview,
        1,
        vec![field("status", "经营状态", "存续")],
    );
    commit_direct(
        &mut store,
        "run-2",
        CompanyModule::Overview,
        1,
        vec![field("status", "经营状态", "注销")],
    );
    commit_direct(
        &mut store,
        "run-3",
        CompanyModule::Overview,
        1,
        vec![field("status", "经营状态", "吊销")],
    );

    let events = events(&store);
    assert_eq!(events.len(), 2);
    assert_eq!(
        events
            .iter()
            .filter(|event| event.severity == EventSeverity::Attention)
            .count(),
        1
    );
    let attention = events
        .iter()
        .find(|event| event.severity == EventSeverity::Attention)
        .unwrap();
    assert_eq!(attention.before, Some(serde_json::json!("存续")));
    assert_eq!(attention.after, Some(serde_json::json!("注销")));
}

#[test]
fn legal_representative_and_only_comparable_rmb_capital_decreases_draw_attention() {
    let (_root, mut store) = open_store();
    commit_direct(
        &mut store,
        "run-1",
        CompanyModule::Registration,
        1,
        vec![
            field("legalRepresentative", "法定代表人", "张三"),
            field("registeredCapital", "注册资本", "人民币100万元"),
        ],
    );
    commit_direct(
        &mut store,
        "run-2",
        CompanyModule::Registration,
        1,
        vec![
            field("legalRepresentative", "法定代表人", "李四"),
            field("registeredCapital", "注册资本", "0.009亿元人民币"),
        ],
    );
    let registration_events = events(&store);
    assert_eq!(registration_events.len(), 2);
    assert!(
        registration_events
            .iter()
            .all(|event| event.severity == EventSeverity::Attention)
    );
    let capital = registration_events
        .iter()
        .find(|event| event.field_key == "registeredCapital")
        .unwrap();
    assert_eq!(capital.change_kind.as_str(), "decreased");

    let (_equal_root, mut equal) = open_store();
    commit_direct(
        &mut equal,
        "equal-1",
        CompanyModule::Registration,
        1,
        vec![field("registeredCapital", "注册资本", "人民币100万元")],
    );
    commit_direct(
        &mut equal,
        "equal-2",
        CompanyModule::Registration,
        1,
        vec![field("registeredCapital", "资本", "1,000,000 元")],
    );
    assert!(events(&equal).is_empty());

    let (_foreign_root, mut foreign) = open_store();
    commit_direct(
        &mut foreign,
        "foreign-1",
        CompanyModule::Registration,
        1,
        vec![field("registeredCapital", "注册资本", "100万美元")],
    );
    commit_direct(
        &mut foreign,
        "foreign-2",
        CompanyModule::Registration,
        1,
        vec![field("registeredCapital", "注册资本", "50万美元")],
    );
    let foreign_events = events(&foreign);
    assert_eq!(foreign_events.len(), 1);
    assert_eq!(foreign_events[0].severity, EventSeverity::Normal);
    assert_eq!(foreign_events[0].change_kind.as_str(), "changed");
}

#[test]
fn attention_modules_stay_separate_while_risk_defaults_to_normal() {
    let (_root, mut store) = open_store();
    for (run, module, value) in [
        ("s-1", CompanyModule::Shareholders, "甲"),
        ("c-1", CompanyModule::ControlledCompanies, "甲"),
    ] {
        commit_rows(&mut store, run, module, 1, vec![named_row("same", value)]);
    }
    for (run, module, value) in [
        ("s-2", CompanyModule::Shareholders, "乙"),
        ("c-2", CompanyModule::ControlledCompanies, "乙"),
    ] {
        commit_rows(&mut store, run, module, 1, vec![named_row("same", value)]);
    }
    commit_direct(
        &mut store,
        "risk-1",
        CompanyModule::RiskOverview,
        1,
        vec![field("lawsuitCount", "诉讼数量", "1")],
    );
    commit_direct(
        &mut store,
        "risk-2",
        CompanyModule::RiskOverview,
        1,
        vec![field("lawsuitCount", "诉讼数量", "2")],
    );

    let events = events(&store);
    assert_eq!(events.len(), 3);
    assert_eq!(
        events
            .iter()
            .filter(|event| event.module == CompanyModule::Shareholders)
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| event.module == CompanyModule::ControlledCompanies)
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .find(|event| event.module == CompanyModule::RiskOverview)
            .unwrap()
            .severity,
        EventSeverity::Normal
    );
}

#[test]
fn actual_controller_changes_draw_attention() {
    let (_root, mut store) = open_store();
    commit_direct(
        &mut store,
        "run-1",
        CompanyModule::ActualController,
        1,
        vec![field("name", "实际控制人", "张三")],
    );
    commit_direct(
        &mut store,
        "run-2",
        CompanyModule::ActualController,
        1,
        vec![field("name", "控制人", "李四")],
    );
    let events = events(&store);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].severity, EventSeverity::Attention);
}

#[test]
fn display_fields_formatting_position_and_peer_analysis_never_emit_events() {
    let (_root, mut store) = open_store();
    commit_direct(
        &mut store,
        "overview-1",
        CompanyModule::Overview,
        1,
        vec![
            field("name", "名称", "催化 科技"),
            field("tags", "标签", "人工智能"),
            field("introduction", "简介", "旧简介"),
            field("phone", "电话", "10086"),
            field("email", "邮箱", "old@example.com"),
            field("website", "官网", "https://old.example.com"),
        ],
    );
    commit_direct(
        &mut store,
        "overview-2",
        CompanyModule::Overview,
        1,
        vec![
            field("website", "企业官网", "https://new.example.com"),
            field("email", "电子邮箱", "new@example.com"),
            field("phone", "联系电话", "10010"),
            field("introduction", "企业简介", "新简介"),
            field("tags", "企业标签", "机器人"),
            field("name", "企业名称", "催化   科技"),
        ],
    );
    commit_rows(
        &mut store,
        "branch-1",
        CompanyModule::Branches,
        1,
        vec![named_row("a", "甲"), named_row("b", "乙")],
    );
    commit_rows(
        &mut store,
        "branch-2",
        CompanyModule::Branches,
        1,
        vec![named_row("b", "乙"), named_row("a", "甲")],
    );
    commit_direct(
        &mut store,
        "peer-1",
        CompanyModule::PeerAnalysis,
        1,
        vec![field("rank", "排名", "1")],
    );
    commit_direct(
        &mut store,
        "peer-2",
        CompanyModule::PeerAnalysis,
        1,
        vec![field("rank", "行业排名", "2")],
    );

    assert!(events(&store).is_empty());
    let overview = store
        .list_module_rows(CODE, CompanyModule::Overview, PageQuery::default())
        .unwrap();
    assert_eq!(
        field_value(&overview.data[0], "website"),
        "https://new.example.com"
    );
}

#[test]
fn direct_row_id_changes_do_not_turn_display_fields_into_row_events() {
    let (_root, mut store) = open_store();
    commit_direct_with_id(
        &mut store,
        "run-1",
        CompanyModule::Overview,
        1,
        "page-generated-a",
        vec![field("phone", "电话", "10086")],
    );
    commit_direct_with_id(
        &mut store,
        "run-2",
        CompanyModule::Overview,
        1,
        "page-generated-b",
        vec![field("phone", "联系电话", "10010")],
    );
    assert!(events(&store).is_empty());
    assert_eq!(
        current_ids(&store, CompanyModule::Overview),
        ["direct:overview"]
    );
}

#[test]
fn direct_row_id_changes_still_emit_field_level_status_and_legal_representative_attention() {
    let (_root, mut store) = open_store();
    commit_direct_with_id(
        &mut store,
        "overview-1",
        CompanyModule::Overview,
        1,
        "overview-a",
        vec![field("status", "经营状态", "存续")],
    );
    commit_direct_with_id(
        &mut store,
        "overview-2",
        CompanyModule::Overview,
        1,
        "overview-b",
        vec![field("status", "状态", "注销")],
    );
    commit_direct_with_id(
        &mut store,
        "registration-1",
        CompanyModule::Registration,
        1,
        "registration-a",
        vec![field("legalRepresentative", "法定代表人", "张三")],
    );
    commit_direct_with_id(
        &mut store,
        "registration-2",
        CompanyModule::Registration,
        1,
        "registration-b",
        vec![field("legalRepresentative", "法人", "李四")],
    );
    let actual = events(&store);
    assert_eq!(actual.len(), 2);
    assert!(actual.iter().all(|event| {
        event.field_key != "__row__" && event.severity == EventSeverity::Attention
    }));
    assert!(actual.iter().any(|event| event.field_key == "status"));
    assert!(
        actual
            .iter()
            .any(|event| event.field_key == "legalRepresentative")
    );
}

#[test]
fn direct_ready_empty_ready_uses_one_canonical_identity() {
    let (_root, mut store) = open_store();
    commit_direct_with_id(
        &mut store,
        "run-1",
        CompanyModule::Overview,
        1,
        "unstable-a",
        vec![field("status", "经营状态", "存续")],
    );
    commit_direct_result(
        &mut store,
        "run-2",
        CompanyModule::Overview,
        1,
        ModuleResultKind::Empty,
        None,
    );
    commit_direct_result(
        &mut store,
        "run-3",
        CompanyModule::Overview,
        1,
        ModuleResultKind::Ready,
        Some(ModuleRow {
            row_id: "unstable-b".to_owned(),
            fields: vec![field("status", "状态", "存续")],
        }),
    );
    let actual = events(&store);
    assert_eq!(actual.len(), 2);
    assert!(actual.iter().all(|event| {
        event.field_key == "__row__" && event.row_id.as_deref() == Some("direct:overview")
    }));
    assert_eq!(
        current_ids(&store, CompanyModule::Overview),
        ["direct:overview"]
    );
}

#[test]
fn incompatible_schema_rebuilds_baseline_without_events() {
    let (_root, mut store) = open_store();
    commit_rows(
        &mut store,
        "run-1",
        CompanyModule::Branches,
        1,
        vec![named_row("a", "甲")],
    );
    commit_rows(
        &mut store,
        "run-2",
        CompanyModule::Branches,
        2,
        vec![named_row("b", "乙")],
    );
    assert!(events(&store).is_empty());
    commit_rows(
        &mut store,
        "run-3",
        CompanyModule::Branches,
        2,
        vec![named_row("c", "丙")],
    );
    assert_eq!(events(&store).len(), 2);
}

#[test]
fn expected_total_null_never_proves_a_partial_row_result_is_complete() {
    let (_root, mut store) = open_store();
    commit_rows(
        &mut store,
        "baseline",
        CompanyModule::Branches,
        1,
        vec![named_row("a", "甲"), named_row("b", "乙")],
    );
    begin(&mut store, "partial", CompanyModule::Branches);
    store
        .stage_rows(
            "partial",
            CODE,
            CompanyModule::Branches,
            0,
            &[named_row("a", "甲")],
        )
        .unwrap();
    assert!(matches!(
        store.finalize_staging(
            "partial",
            CODE,
            CompanyModule::Branches,
            2,
            "terminal:page-2",
        ),
        Err(FollowedCompaniesError::InvalidMutation)
    ));
    assert!(matches!(
        store.commit_row_module(
            "partial",
            CODE,
            CompanyModule::Branches,
            1,
            ModuleResultKind::Ready,
            30,
        ),
        Err(FollowedCompaniesError::InvalidMutation)
    ));
    assert_eq!(current_ids(&store, CompanyModule::Branches), ["a", "b"]);
}

#[test]
fn unfinalized_direct_page_cannot_commit_even_when_the_row_looks_complete() {
    let (_root, mut store) = open_store();
    begin(&mut store, "unfinalized", CompanyModule::Overview);
    store
        .stage_rows(
            "unfinalized",
            CODE,
            CompanyModule::Overview,
            0,
            &[named_row("page-id", "企业")],
        )
        .unwrap();
    assert!(matches!(
        store.finalize_staging("unfinalized", CODE, CompanyModule::Overview, 1, "",),
        Err(FollowedCompaniesError::InvalidMutation)
    ));
    assert!(matches!(
        store.commit_direct_module(
            "unfinalized",
            CODE,
            CompanyModule::Overview,
            1,
            ModuleResultKind::Ready,
            30,
        ),
        Err(FollowedCompaniesError::InvalidMutation)
    ));
    assert!(current_ids(&store, CompanyModule::Overview).is_empty());
}

#[test]
fn aborted_staging_is_terminal_and_cannot_later_commit_empty() {
    let (_root, mut store) = open_store();
    commit_rows(
        &mut store,
        "baseline",
        CompanyModule::Branches,
        1,
        vec![named_row("a", "甲")],
    );
    begin(&mut store, "aborted", CompanyModule::Branches);
    store
        .abort_staging("aborted", CODE, CompanyModule::Branches)
        .unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    let terminal: (String, Option<String>, Option<String>) = connection
        .query_row(
            "SELECT state,result_kind,error_code FROM followed_company_update_run_modules
             WHERE run_id='aborted' AND unified_social_credit_code=?1 AND module='branches'",
            [CODE],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        terminal,
        (
            "failed".to_owned(),
            Some("failed".to_owned()),
            Some("staging_aborted".to_owned()),
        )
    );
    assert!(matches!(
        store.commit_row_module(
            "aborted",
            CODE,
            CompanyModule::Branches,
            1,
            ModuleResultKind::Empty,
            30,
        ),
        Err(FollowedCompaniesError::InvalidMutation)
    ));
    assert_eq!(current_ids(&store, CompanyModule::Branches), ["a"]);
    assert!(events(&store).is_empty());
}

#[test]
fn failed_unavailable_incomplete_and_abort_never_replace_or_delete() {
    let (_root, mut store) = open_store();
    commit_rows(
        &mut store,
        "baseline",
        CompanyModule::Branches,
        1,
        vec![named_row("a", "甲"), named_row("b", "乙")],
    );

    begin(&mut store, "unavailable", CompanyModule::Branches);
    store
        .stage_rows(
            "unavailable",
            CODE,
            CompanyModule::Branches,
            0,
            &[named_row("a", "甲")],
        )
        .unwrap();
    for result in [ModuleResultKind::Unavailable, ModuleResultKind::Failed] {
        assert!(matches!(
            store.commit_row_module("unavailable", CODE, CompanyModule::Branches, 1, result, 20,),
            Err(FollowedCompaniesError::InvalidMutation)
        ));
    }
    store
        .abort_staging("unavailable", CODE, CompanyModule::Branches)
        .unwrap();

    begin(&mut store, "incomplete", CompanyModule::Branches);
    store
        .stage_rows(
            "incomplete",
            CODE,
            CompanyModule::Branches,
            0,
            &[named_row("a", "甲")],
        )
        .unwrap();
    Connection::open(store.database_path())
        .unwrap()
        .execute(
            "UPDATE followed_company_update_run_modules SET expected_total=2
             WHERE run_id='incomplete' AND unified_social_credit_code=?1 AND module='branches'",
            [CODE],
        )
        .unwrap();
    assert!(matches!(
        store.commit_row_module(
            "incomplete",
            CODE,
            CompanyModule::Branches,
            1,
            ModuleResultKind::Ready,
            30,
        ),
        Err(FollowedCompaniesError::InvalidMutation)
    ));

    assert_eq!(
        store
            .list_module_rows(CODE, CompanyModule::Branches, PageQuery::default())
            .unwrap()
            .data
            .len(),
        2
    );
    assert!(events(&store).is_empty());
}

#[test]
fn any_sql_failure_rolls_back_events_rows_snapshot_metadata_and_staging_cleanup() {
    let (_root, mut store) = open_store();
    commit_rows(
        &mut store,
        "baseline",
        CompanyModule::Branches,
        1,
        vec![named_row("old", "旧分公司")],
    );
    begin(&mut store, "broken", CompanyModule::Branches);
    store
        .stage_rows(
            "broken",
            CODE,
            CompanyModule::Branches,
            0,
            &[named_row("new", "新分公司")],
        )
        .unwrap();
    store
        .finalize_staging(
            "broken",
            CODE,
            CompanyModule::Branches,
            1,
            "terminal:rollback",
        )
        .unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER reject_new_current BEFORE INSERT ON followed_company_rows
             WHEN NEW.row_id='new' BEGIN SELECT RAISE(ABORT, 'forced rollback'); END;",
        )
        .unwrap();
    assert!(
        store
            .commit_row_module(
                "broken",
                CODE,
                CompanyModule::Branches,
                1,
                ModuleResultKind::Ready,
                30,
            )
            .is_err()
    );
    assert_eq!(current_ids(&store, CompanyModule::Branches), ["old"]);
    assert!(events(&store).is_empty());
    let (last_run, module_state, complete, staging_count): (String, String, i64, i64) = connection
        .query_row(
            "SELECT s.last_success_run_id,m.state,m.complete,
                    (SELECT COUNT(*) FROM followed_company_staging_rows
                     WHERE run_id='broken' AND unified_social_credit_code=?1 AND module='branches')
             FROM followed_company_snapshots s
             JOIN followed_company_update_run_modules m
               ON m.run_id='broken' AND m.unified_social_credit_code=s.unified_social_credit_code
              AND m.module=s.module
             WHERE s.unified_social_credit_code=?1 AND s.module='branches'",
            [CODE],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(last_run, "baseline");
    assert_eq!(module_state, "running");
    assert_eq!(complete, 1);
    assert_eq!(staging_count, 1);
}

#[test]
fn stable_business_ids_use_only_the_first_available_source_identity() {
    let left = vec![
        field("id", "来源 ID", "stable-1"),
        field("qccKeyNo", "企查查 Key", "qcc-old"),
        field("keyNo", "候选 Key", "key-old"),
        field("name", "名称", "上海分公司"),
        field("alias", "别名", "上海一部"),
    ];
    let right = vec![
        field("alias", "简称", "上海二部"),
        field("name", "企业名称", "上海分公司新名称"),
        field("keyNo", "候选 Key", "key-new"),
        field("qccKeyNo", "企查查 Key", "qcc-new"),
        field("id", "来源 ID", "stable-1"),
    ];
    assert_eq!(
        stable_row_id(CompanyModule::Branches, &left),
        stable_row_id(CompanyModule::Branches, &right)
    );
    assert_eq!(stable_row_id(CompanyModule::Branches, &left).len(), 64);
}

#[test]
fn stable_business_ids_fall_back_to_an_explicit_module_composite_key() {
    let old = vec![
        field("name", "姓名", "张三"),
        field("position", "职务", "董事"),
        field("phone", "电话", "10086"),
    ];
    let display_only = vec![
        field("position", "岗位", "董事"),
        field("name", "姓名", "张三"),
        field("phone", "电话", "10010"),
    ];
    let changed_key = vec![
        field("name", "姓名", "张三"),
        field("position", "职务", "监事"),
    ];
    assert_eq!(
        stable_row_id(CompanyModule::KeyPersonnel, &old),
        stable_row_id(CompanyModule::KeyPersonnel, &display_only)
    );
    assert_ne!(
        stable_row_id(CompanyModule::KeyPersonnel, &old),
        stable_row_id(CompanyModule::KeyPersonnel, &changed_key)
    );
}

fn open_store() -> (tempfile::TempDir, FollowedCompaniesStore) {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(
            ConfirmedCompany {
                unified_social_credit_code: CODE.to_owned(),
                name: "催化科技".to_owned(),
                qcc_key_no: "qcc-key".to_owned(),
                status: Some("存续".to_owned()),
            },
            1,
        )
        .unwrap();
    (root, store)
}

fn begin(store: &mut FollowedCompaniesStore, run_id: &str, module: CompanyModule) {
    store
        .begin_update_run(run_id, &[CODE.to_owned()], 10)
        .unwrap();
    store.begin_update_module(run_id, CODE, module, 11).unwrap();
}

fn commit_rows(
    store: &mut FollowedCompaniesStore,
    run_id: &str,
    module: CompanyModule,
    schema_version: i64,
    rows: Vec<ModuleRow>,
) {
    commit_row_result(
        store,
        run_id,
        module,
        schema_version,
        ModuleResultKind::Ready,
        rows,
    );
}

fn commit_row_result(
    store: &mut FollowedCompaniesStore,
    run_id: &str,
    module: CompanyModule,
    schema_version: i64,
    result: ModuleResultKind,
    rows: Vec<ModuleRow>,
) {
    begin(store, run_id, module);
    store.stage_rows(run_id, CODE, module, 0, &rows).unwrap();
    store
        .finalize_staging(run_id, CODE, module, rows.len(), "terminal:end")
        .unwrap();
    store
        .commit_row_module(run_id, CODE, module, schema_version, result, 20)
        .unwrap();
}

fn commit_direct(
    store: &mut FollowedCompaniesStore,
    run_id: &str,
    module: CompanyModule,
    schema_version: i64,
    fields: Vec<StructuredField>,
) {
    commit_direct_with_id(store, run_id, module, schema_version, "direct", fields);
}

fn commit_direct_with_id(
    store: &mut FollowedCompaniesStore,
    run_id: &str,
    module: CompanyModule,
    schema_version: i64,
    row_id: &str,
    fields: Vec<StructuredField>,
) {
    commit_direct_result(
        store,
        run_id,
        module,
        schema_version,
        ModuleResultKind::Ready,
        Some(ModuleRow {
            row_id: row_id.to_owned(),
            fields,
        }),
    );
}

fn commit_direct_result(
    store: &mut FollowedCompaniesStore,
    run_id: &str,
    module: CompanyModule,
    schema_version: i64,
    result: ModuleResultKind,
    row: Option<ModuleRow>,
) {
    begin(store, run_id, module);
    let rows = row.into_iter().collect::<Vec<_>>();
    store.stage_rows(run_id, CODE, module, 0, &rows).unwrap();
    store
        .finalize_staging(run_id, CODE, module, rows.len(), "terminal:direct")
        .unwrap();
    store
        .commit_direct_module(run_id, CODE, module, schema_version, result, 20)
        .unwrap();
}

fn events(
    store: &FollowedCompaniesStore,
) -> Vec<catalyst_selected_channel::followed_companies::CompanyEvent> {
    store.list_events(EventQuery::default()).unwrap().data
}

fn current_ids(store: &FollowedCompaniesStore, module: CompanyModule) -> Vec<String> {
    store
        .list_module_rows(CODE, module, PageQuery::default())
        .unwrap()
        .data
        .into_iter()
        .map(|row| row.row_id)
        .collect()
}

fn field(key: &str, label: &str, value: &str) -> StructuredField {
    StructuredField {
        key: key.to_owned(),
        label: label.to_owned(),
        value: value.to_owned(),
    }
}

fn named_row(row_id: &str, name: &str) -> ModuleRow {
    ModuleRow {
        row_id: row_id.to_owned(),
        fields: vec![field("name", "名称", name)],
    }
}

fn shareholder(row_id: &str, name: &str, percentage: &str) -> ModuleRow {
    ModuleRow {
        row_id: row_id.to_owned(),
        fields: vec![
            field("name", "股东名称", name),
            field("shareholdingPercentage", "持股比例", percentage),
        ],
    }
}

fn field_value<'a>(row: &'a ModuleRow, key: &str) -> &'a str {
    row.fields
        .iter()
        .find(|field| field.key == key)
        .unwrap()
        .value
        .as_str()
}
