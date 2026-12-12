use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use catalyst_selected_channel::followed_companies::{
    BrowserCommand, BrowserCommandAction, BrowserCommandError, BrowserCommandPort,
    BrowserCommandResult, BrowserFuture, CompanyModule, QCC_BROWSER_SESSION, QCC_BROWSER_SURFACE,
    QCC_BROWSER_WINDOW_MODE, QccCompanyIdentity, QccDirectModuleState, QccLoginState,
    QccSearchCandidate, QccWorkflow, WorkflowError,
};
use serde_json::{Value, json};

#[tokio::test]
async fn standalone_login_check_prepares_home_and_emits_a_raw_expression() {
    let port = TestPort::new([
        Ok(browser_result(navigation_value("https://www.qcc.com/"))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/",
            login_value("logged_out"),
        ))),
    ]);
    let workflow = QccWorkflow::new(Arc::new(port.clone()));

    assert_eq!(
        workflow.check_login().await.unwrap(),
        QccLoginState::LoggedOut
    );
    let commands = port.commands();
    assert!(matches!(
        &commands[0].action,
        BrowserCommandAction::Navigate { url } if url == "https://www.qcc.com/"
    ));
    assert!(matches!(
        &commands[1].action,
        BrowserCommandAction::Exec { code } if code.starts_with("void 0, Promise.resolve(")
    ));
}

#[tokio::test]
async fn login_checks_fail_closed_on_origin_session_and_surface_mismatches() {
    let bad_origin = TestPort::new([
        home_navigation_result(),
        Ok(browser_result(wrapped(
            "https://evil.example",
            "/",
            login_value("logged_in"),
        ))),
    ]);
    assert_eq!(
        QccWorkflow::new(Arc::new(bad_origin))
            .check_login()
            .await
            .unwrap_err(),
        WorkflowError::InvalidOrigin
    );

    let mut bad_session_result = browser_result(wrapped(
        "https://www.qcc.com",
        "/",
        login_value("logged_in"),
    ));
    bad_session_result.session = "other-session".to_owned();
    let bad_session = TestPort::new([home_navigation_result(), Ok(bad_session_result)]);
    assert_eq!(
        QccWorkflow::new(Arc::new(bad_session))
            .check_login()
            .await
            .unwrap_err(),
        WorkflowError::BrowserProtocolFailed
    );

    let mut bad_surface_result = browser_result(wrapped(
        "https://www.qcc.com",
        "/",
        login_value("logged_in"),
    ));
    bad_surface_result.surface = "agent-background".to_owned();
    let bad_surface = TestPort::new([home_navigation_result(), Ok(bad_surface_result)]);
    assert_eq!(
        QccWorkflow::new(Arc::new(bad_surface))
            .check_login()
            .await
            .unwrap_err(),
        WorkflowError::BrowserProtocolFailed
    );
}

#[tokio::test]
async fn login_checks_classify_login_captcha_and_rate_limit_evidence() {
    for (value, expected) in [
        ("logged_in", QccLoginState::LoggedIn),
        ("logged_out", QccLoginState::LoggedOut),
        ("captcha", QccLoginState::Captcha),
        ("rate_limited", QccLoginState::RateLimited),
    ] {
        let port = TestPort::new([
            home_navigation_result(),
            Ok(browser_result(wrapped(
                "https://www.qcc.com",
                "/",
                login_value(value),
            ))),
        ]);
        assert_eq!(
            QccWorkflow::new(Arc::new(port))
                .check_login()
                .await
                .unwrap(),
            expected
        );
    }
}

#[tokio::test]
async fn open_company_rejects_injected_urls_and_mismatched_page_identity() {
    let injected_port = TestPort::new([]);
    let injected_workflow = QccWorkflow::new(Arc::new(injected_port.clone()));
    let injected = search_candidate("https://www.qcc.com/firm/key.html?redirect=evil");
    assert_eq!(
        injected_workflow.open_company(&injected).await.unwrap_err(),
        WorkflowError::InvalidInput
    );
    assert!(injected_port.commands().is_empty());

    let port = TestPort::new([
        Ok(browser_result(navigation_value(
            "https://www.qcc.com/firm/key.html",
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            identity_value("other-key", "91310000MA1K123456"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
    ]);
    assert_eq!(
        QccWorkflow::new(Arc::new(port))
            .open_company(&search_candidate("https://www.qcc.com/firm/key.html"))
            .await
            .unwrap_err(),
        WorkflowError::CompanyIdentityMismatch
    );
}

#[tokio::test]
async fn advance_observes_identity_status_and_page_after_a_browser_500() {
    let port = TestPort::new(advance_responses("logged_in", "1/2"));
    let workflow = QccWorkflow::new(Arc::new(port.clone()));

    assert_eq!(
        workflow
            .advance_table_page(&company_identity(), CompanyModule::Shareholders, "1/2")
            .await
            .unwrap_err(),
        WorkflowError::PageAdvanceFailed
    );

    let commands = port.commands();
    assert_eq!(click_count(&commands), 1);
    assert!(
        commands.len() >= 9,
        "failure must trigger fixed read-only observations"
    );
    assert!(exec_code(&commands[7]).contains("unifiedSocialCreditCode"));
    assert!(exec_code(&commands[8]).contains("rate_limited"));
}

#[tokio::test]
async fn advance_never_replays_click_when_secondary_status_is_unknown() {
    let mut responses = advance_responses("unknown", "1/2");
    responses.truncate(9);
    let port = TestPort::new(responses);
    let workflow = QccWorkflow::new(Arc::new(port.clone()));

    assert_eq!(
        workflow
            .advance_table_page(&company_identity(), CompanyModule::Shareholders, "1/2")
            .await
            .unwrap_err(),
        WorkflowError::BrowserStateUnknown
    );
    assert_eq!(click_count(&port.commands()), 1);
}

#[tokio::test]
async fn advance_never_observes_after_a_fatal_browser_port_error() {
    for error in [
        BrowserCommandError::Transport,
        BrowserCommandError::Timeout,
        BrowserCommandError::Rejected,
        BrowserCommandError::ResponseTooLarge,
        BrowserCommandError::InvalidResponse,
    ] {
        let mut responses = read_table_responses("1/2");
        responses.push(Err(error));
        let port = TestPort::new(responses);
        assert_eq!(
            QccWorkflow::new(Arc::new(port.clone()))
                .advance_table_page(&company_identity(), CompanyModule::Shareholders, "1/2")
                .await
                .unwrap_err(),
            WorkflowError::BrowserCommandFailed
        );
        assert_eq!(port.commands().len(), 7);
        assert_eq!(click_count(&port.commands()), 1);
    }
}

#[tokio::test]
async fn browser_result_and_script_location_fields_are_bounded() {
    let mut oversized_page = browser_result(wrapped(
        "https://www.qcc.com",
        "/",
        login_value("logged_in"),
    ));
    oversized_page.page = Some("p".repeat(257));
    assert_eq!(
        QccWorkflow::new(Arc::new(TestPort::new([
            home_navigation_result(),
            Ok(oversized_page),
        ])))
        .check_login()
        .await
        .unwrap_err(),
        WorkflowError::BrowserProtocolFailed
    );

    let oversized_path = browser_result(wrapped(
        "https://www.qcc.com",
        &format!("/{}", "p".repeat(500)),
        login_value("logged_in"),
    ));
    assert_eq!(
        QccWorkflow::new(Arc::new(TestPort::new([
            home_navigation_result(),
            Ok(oversized_path),
        ])))
        .check_login()
        .await
        .unwrap_err(),
        WorkflowError::InvalidBrowserResponse
    );

    let oversized_title = TestPort::new([Ok(browser_result(json!({
        "title": "企".repeat(201),
        "url": "https://www.qcc.com/firm/key.html",
        "timedOut": false
    })))]);
    assert_eq!(
        QccWorkflow::new(Arc::new(oversized_title))
            .open_company(&search_candidate("https://www.qcc.com/firm/key.html"))
            .await
            .unwrap_err(),
        WorkflowError::InvalidBrowserResponse
    );
}

#[tokio::test]
async fn open_company_rejects_oversized_candidate_fields_before_navigation() {
    let mut candidates = Vec::new();
    for (field, value) in [
        ("name", "企".repeat(201)),
        ("status", "存".repeat(81)),
        ("legalRepresentative", "人".repeat(201)),
        ("registeredCapital", "资".repeat(201)),
        ("establishedOn", "日".repeat(81)),
        ("region", "区".repeat(121)),
        (
            "qccUrl",
            format!("https://www.qcc.com/firm/{}.html", "k".repeat(470)),
        ),
    ] {
        let mut candidate = search_candidate("https://www.qcc.com/firm/key.html");
        match field {
            "name" => candidate.name = value,
            "status" => candidate.status = value,
            "legalRepresentative" => candidate.legal_representative = value,
            "registeredCapital" => candidate.registered_capital = value,
            "establishedOn" => candidate.established_on = value,
            "region" => candidate.region = value,
            "qccUrl" => candidate.qcc_url = value,
            _ => unreachable!(),
        }
        candidates.push(candidate);
    }

    for candidate in candidates {
        let port = TestPort::new([]);
        assert_eq!(
            QccWorkflow::new(Arc::new(port.clone()))
                .open_company(&candidate)
                .await
                .unwrap_err(),
            WorkflowError::InvalidInput
        );
        assert!(port.commands().is_empty());
    }
}

#[tokio::test]
async fn open_company_rejects_invalid_credit_code_and_identity_lengths() {
    let invalid = [
        identity_value_with("测试公司", "91310000TEST", &["股东信息"]),
        identity_value_with("测试公司", "91310000MA1I123456", &["股东信息"]),
        identity_value_with(&"企".repeat(201), "91310000MA1K123456", &["股东信息"]),
        identity_value_with("测试公司", "91310000MA1K123456", &[&"模".repeat(81)]),
    ];
    for identity in invalid {
        let port = TestPort::new(open_company_responses(identity));
        assert_eq!(
            QccWorkflow::new(Arc::new(port))
                .open_company(&search_candidate("https://www.qcc.com/firm/key.html"))
                .await
                .unwrap_err(),
            WorkflowError::CompanyIdentityMismatch
        );
    }
}

#[tokio::test]
async fn search_accepts_only_explicit_empty_state_contract() {
    let port = TestPort::new(search_responses(
        json!({"state": "empty", "candidates": []}),
    ));
    assert!(
        QccWorkflow::new(Arc::new(port))
            .search("测试")
            .await
            .unwrap()
            .is_empty()
    );

    let forged = TestPort::new(search_responses(json!({
        "state": "empty",
        "candidates": [search_candidate_value("测试公司")]
    })));
    assert_eq!(
        QccWorkflow::new(Arc::new(forged))
            .search("测试")
            .await
            .unwrap_err(),
        WorkflowError::InvalidBrowserResponse
    );
}

#[tokio::test]
async fn direct_modules_require_observed_titles_and_reject_forgery() {
    let valid = TestPort::new(direct_responses(direct_value("企业概况")));
    let modules = QccWorkflow::new(Arc::new(valid))
        .read_direct_modules(&company_identity())
        .await
        .unwrap();
    assert_eq!(modules.overview.state, QccDirectModuleState::Ready);
    assert_eq!(modules.registration.state, QccDirectModuleState::Ready);
    assert_eq!(
        modules.risk_overview.state,
        QccDirectModuleState::Unavailable
    );
    assert_eq!(modules.actual_controller.state, QccDirectModuleState::Empty);
    assert_eq!(modules.peer_analysis.state, QccDirectModuleState::Ready);

    let forged = TestPort::new(direct_responses(direct_value("控制企业")));
    assert_eq!(
        QccWorkflow::new(Arc::new(forged))
            .read_direct_modules(&company_identity())
            .await
            .unwrap_err(),
        WorkflowError::InvalidBrowserResponse
    );

    let oversized = TestPort::new(direct_responses(direct_value(&"模".repeat(81))));
    assert_eq!(
        QccWorkflow::new(Arc::new(oversized))
            .read_direct_modules(&company_identity())
            .await
            .unwrap_err(),
        WorkflowError::InvalidBrowserResponse
    );
}

#[tokio::test]
async fn direct_module_states_must_match_required_gates_and_field_presence() {
    let mut required_empty = direct_value("企业概况");
    required_empty["overview"]["state"] = json!("empty");
    required_empty["overview"]["fields"] = json!([]);

    let mut ready_without_fields = direct_value("企业概况");
    ready_without_fields["riskOverview"]["state"] = json!("ready");

    let mut empty_with_fields = direct_value("企业概况");
    empty_with_fields["actualController"]["fields"] =
        json!([direct_field("controller", "实际控制人", "李四")]);

    let mut failed_without_title_field = direct_value("企业概况");
    failed_without_title_field["riskOverview"]["state"] = json!("failed");
    failed_without_title_field["riskOverview"]
        .as_object_mut()
        .unwrap()
        .remove("moduleTitle");

    for invalid in [
        required_empty,
        ready_without_fields,
        empty_with_fields,
        failed_without_title_field,
    ] {
        assert_eq!(
            QccWorkflow::new(Arc::new(TestPort::new(direct_responses(invalid))))
                .read_direct_modules(&company_identity())
                .await
                .unwrap_err(),
            WorkflowError::InvalidBrowserResponse
        );
    }

    let mut optional_failed = direct_value("企业概况");
    optional_failed["riskOverview"] = json!({
        "moduleTitle": null,
        "state": "failed",
        "fields": []
    });
    let modules = QccWorkflow::new(Arc::new(TestPort::new(direct_responses(optional_failed))))
        .read_direct_modules(&company_identity())
        .await
        .unwrap();
    assert_eq!(modules.risk_overview.state, QccDirectModuleState::Failed);
    assert_eq!(modules.risk_overview.module_title, None);
}

#[tokio::test]
async fn table_page_rejects_malformed_page_markers() {
    let port = TestPort::new(read_table_responses("page-one"));
    assert_eq!(
        QccWorkflow::new(Arc::new(port))
            .read_table_page(&company_identity(), CompanyModule::Shareholders)
            .await
            .unwrap_err(),
        WorkflowError::PageIdentityMismatch
    );
}

#[tokio::test]
async fn table_page_exposes_only_a_tagged_permission_state_as_unavailable() {
    let mut responses = read_table_responses("1/1");
    responses[4] = Ok(browser_result(wrapped(
        "https://www.qcc.com",
        "/firm/key.html",
        json!({
            "state": "unavailable",
            "module": "shareholders",
            "moduleTitle": "股东信息"
        }),
    )));
    assert_eq!(
        QccWorkflow::new(Arc::new(TestPort::new(responses)))
            .read_table_page(&company_identity(), CompanyModule::Shareholders)
            .await
            .unwrap_err(),
        WorkflowError::ModuleUnavailable
    );

    for (value, expected) in [
        (
            json!({
                "state": "unavailable",
                "module": "shareholders",
                "moduleTitle": "股东信息",
                "rows": []
            }),
            WorkflowError::InvalidBrowserResponse,
        ),
        (
            json!({
                "state": "unavailable",
                "module": "shareholders",
                "moduleTitle": "控制企业"
            }),
            WorkflowError::PageIdentityMismatch,
        ),
    ] {
        let mut responses = read_table_responses("1/1");
        responses[4] = Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            value,
        )));
        assert_eq!(
            QccWorkflow::new(Arc::new(TestPort::new(responses)))
                .read_table_page(&company_identity(), CompanyModule::Shareholders)
                .await
                .unwrap_err(),
            expected
        );
    }
}

#[tokio::test]
async fn fatal_table_command_errors_return_without_a_followup_login_command() {
    for (browser_error, expected) in [
        (
            BrowserCommandError::BrowserFailure,
            WorkflowError::BrowserExecutionFailed,
        ),
        (
            BrowserCommandError::Transport,
            WorkflowError::BrowserCommandFailed,
        ),
        (
            BrowserCommandError::Timeout,
            WorkflowError::BrowserCommandFailed,
        ),
        (
            BrowserCommandError::Rejected,
            WorkflowError::BrowserCommandFailed,
        ),
        (
            BrowserCommandError::ResponseTooLarge,
            WorkflowError::BrowserCommandFailed,
        ),
        (
            BrowserCommandError::InvalidResponse,
            WorkflowError::BrowserCommandFailed,
        ),
    ] {
        let mut responses = read_table_responses("1/1");
        responses[4] = Err(browser_error);
        let port = TestPort::new(responses);
        assert_eq!(
            QccWorkflow::new(Arc::new(port.clone()))
                .read_table_page(&company_identity(), CompanyModule::Shareholders)
                .await
                .unwrap_err(),
            expected
        );
        let expected_commands = if browser_error == BrowserCommandError::BrowserFailure {
            6
        } else {
            5
        };
        assert_eq!(port.commands().len(), expected_commands);
    }

    let mut responses = read_table_responses("1/1");
    let mut bad_protocol = browser_result(wrapped(
        "https://www.qcc.com",
        "/firm/key.html",
        table_value("1/1"),
    ));
    bad_protocol.session = "wrong-session".to_owned();
    responses[4] = Ok(bad_protocol);
    let port = TestPort::new(responses);
    assert_eq!(
        QccWorkflow::new(Arc::new(port.clone()))
            .read_table_page(&company_identity(), CompanyModule::Shareholders)
            .await
            .unwrap_err(),
        WorkflowError::BrowserProtocolFailed
    );
    assert_eq!(port.commands().len(), 5);
}

fn advance_responses(
    secondary_status: &str,
    secondary_page_marker: &str,
) -> Vec<Result<BrowserCommandResult, BrowserCommandError>> {
    vec![
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            identity_value("key", "91310000MA1K123456"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            prepared_value("shareholders"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            table_value("1/2"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Err(BrowserCommandError::BrowserFailure),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            identity_value("key", "91310000MA1K123456"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value(secondary_status),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            prepared_value("shareholders"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            table_value(secondary_page_marker),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
    ]
}

fn open_company_responses(
    identity: Value,
) -> Vec<Result<BrowserCommandResult, BrowserCommandError>> {
    vec![
        Ok(browser_result(navigation_value(
            "https://www.qcc.com/firm/key.html",
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            identity,
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
    ]
}

fn search_responses(value: Value) -> Vec<Result<BrowserCommandResult, BrowserCommandError>> {
    vec![
        Ok(browser_result(navigation_value(
            "https://www.qcc.com/web/search?key=%E6%B5%8B%E8%AF%95",
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/web/search",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/web/search",
            value,
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/web/search",
            login_value("logged_in"),
        ))),
    ]
}

fn direct_responses(value: Value) -> Vec<Result<BrowserCommandResult, BrowserCommandError>> {
    vec![
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            identity_value("key", "91310000MA1K123456"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            prepared_value("direct"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            value,
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
    ]
}

fn read_table_responses(marker: &str) -> Vec<Result<BrowserCommandResult, BrowserCommandError>> {
    vec![
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            identity_value("key", "91310000MA1K123456"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            prepared_value("shareholders"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            table_value(marker),
        ))),
        Ok(browser_result(wrapped(
            "https://www.qcc.com",
            "/firm/key.html",
            login_value("logged_in"),
        ))),
    ]
}

fn click_count(commands: &[BrowserCommand]) -> usize {
    commands
        .iter()
        .filter(|command| {
            matches!(&command.action, BrowserCommandAction::Exec { code } if code.contains("next.click()"))
        })
        .count()
}

fn exec_code(command: &BrowserCommand) -> &str {
    match &command.action {
        BrowserCommandAction::Exec { code } => code,
        _ => panic!("expected exec command"),
    }
}

fn company_identity() -> QccCompanyIdentity {
    QccCompanyIdentity {
        origin: "https://www.qcc.com".to_owned(),
        company_name: "测试公司".to_owned(),
        unified_social_credit_code: "91310000MA1K123456".to_owned(),
        qcc_key_no: "key".to_owned(),
        module_titles: vec!["股东信息".to_owned()],
    }
}

fn search_candidate(url: &str) -> QccSearchCandidate {
    QccSearchCandidate {
        name: "测试公司".to_owned(),
        unified_social_credit_code: Some("91310000677833266F".to_owned()),
        status: "存续".to_owned(),
        legal_representative: "张三".to_owned(),
        registered_capital: "1000万元人民币".to_owned(),
        established_on: "2020-01-02".to_owned(),
        region: "上海市".to_owned(),
        qcc_url: url.to_owned(),
    }
}

fn login_value(state: &str) -> Value {
    json!({"origin": "https://www.qcc.com", "state": state})
}

fn prepared_value(module: &str) -> Value {
    json!({"module": module, "clicked": 0})
}

fn identity_value(key_no: &str, credit_code: &str) -> Value {
    json!({
        "origin": "https://www.qcc.com",
        "companyName": "测试公司",
        "unifiedSocialCreditCode": credit_code,
        "qccKeyNo": key_no,
        "moduleTitles": ["股东信息"]
    })
}

fn identity_value_with(name: &str, credit_code: &str, module_titles: &[&str]) -> Value {
    json!({
        "origin": "https://www.qcc.com",
        "companyName": name,
        "unifiedSocialCreditCode": credit_code,
        "qccKeyNo": "key",
        "moduleTitles": module_titles
    })
}

fn search_candidate_value(name: &str) -> Value {
    json!({
        "name": name,
        "unifiedSocialCreditCode": "91310000677833266F",
        "status": "存续",
        "legalRepresentative": "张三",
        "registeredCapital": "1000万元人民币",
        "establishedOn": "2020-01-02",
        "region": "上海市",
        "qccUrl": "https://www.qcc.com/firm/key.html"
    })
}

fn direct_value(overview_title: &str) -> Value {
    json!({
        "overview": {
            "moduleTitle": overview_title,
            "state": "ready",
            "fields": [direct_field("status", "经营状态", "存续")]
        },
        "registration": {
            "moduleTitle": "工商信息",
            "state": "ready",
            "fields": [direct_field("legalRepresentative", "法定代表人", "张三")]
        },
        "riskOverview": {"moduleTitle": "风险概览", "state": "unavailable", "fields": []},
        "actualController": {"moduleTitle": "实际控制人", "state": "empty", "fields": []},
        "peerAnalysis": {
            "moduleTitle": "同业分析",
            "state": "ready",
            "fields": [direct_field("industry", "行业", "软件业")]
        }
    })
}

fn direct_field(key: &str, label: &str, value: &str) -> Value {
    json!({"key": key, "label": label, "value": value})
}

fn table_value(page_marker: &str) -> Value {
    json!({
        "state": "ready",
        "module": "shareholders",
        "moduleTitle": "股东信息",
        "headers": ["股东名称"],
        "rows": [["甲公司"]],
        "publicTotal": 2,
        "pageMarker": page_marker,
        "hasNext": true,
        "nextDisabled": false
    })
}

fn wrapped(origin: &str, path: &str, value: Value) -> Value {
    json!({"origin": origin, "path": path, "value": value})
}

fn navigation_value(url: &str) -> Value {
    json!({"title": "测试公司", "url": url, "timedOut": false})
}

fn home_navigation_result() -> Result<BrowserCommandResult, BrowserCommandError> {
    Ok(browser_result(navigation_value("https://www.qcc.com/")))
}

fn browser_result(data: Value) -> BrowserCommandResult {
    BrowserCommandResult {
        id: String::new(),
        page: Some("page-1".to_owned()),
        session: QCC_BROWSER_SESSION.to_owned(),
        surface: QCC_BROWSER_SURFACE.to_owned(),
        window_mode: Some(QCC_BROWSER_WINDOW_MODE.to_owned()),
        data,
    }
}

#[derive(Clone)]
struct TestPort {
    inner: Arc<TestPortInner>,
}

struct TestPortInner {
    commands: Mutex<Vec<BrowserCommand>>,
    responses: Mutex<VecDeque<Result<BrowserCommandResult, BrowserCommandError>>>,
}

impl TestPort {
    fn new(
        responses: impl IntoIterator<Item = Result<BrowserCommandResult, BrowserCommandError>>,
    ) -> Self {
        Self {
            inner: Arc::new(TestPortInner {
                commands: Mutex::new(Vec::new()),
                responses: Mutex::new(responses.into_iter().collect()),
            }),
        }
    }

    fn commands(&self) -> Vec<BrowserCommand> {
        self.inner.commands.lock().unwrap().clone()
    }
}

impl BrowserCommandPort for TestPort {
    fn execute(&self, command: BrowserCommand) -> BrowserFuture<BrowserCommandResult> {
        self.inner.commands.lock().unwrap().push(command.clone());
        let response = self
            .inner
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Err(BrowserCommandError::InvalidResponse));
        Box::pin(async move {
            response.map(|mut result| {
                result.id.clone_from(&command.id);
                result
            })
        })
    }
}
