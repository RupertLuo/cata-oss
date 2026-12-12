use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use catalyst_selected_channel::followed_companies::{
    BrowserCommand, BrowserCommandError, BrowserCommandPort, BrowserCommandResult, BrowserFuture,
    CompanyModule, QCC_BROWSER_SESSION, QCC_BROWSER_SURFACE, QCC_BROWSER_WINDOW_MODE,
    QccCompanyIdentity, QccWorkflow, WorkflowError,
};
use serde_json::{Value, json};

#[tokio::test]
async fn verification_that_appears_during_module_preparation_is_reported() {
    let port = TestPort::new([
        Ok(browser_result(wrapped(identity_value()))),
        Ok(browser_result(wrapped(login_value("logged_in")))),
        Err(BrowserCommandError::BrowserFailure),
        Ok(browser_result(wrapped(login_value("captcha")))),
    ]);

    assert_eq!(
        QccWorkflow::new(Arc::new(port.clone()))
            .read_direct_modules(&company_identity())
            .await
            .unwrap_err(),
        WorkflowError::HumanVerificationRequired
    );
    assert_eq!(port.commands().len(), 4);
}

#[tokio::test]
async fn page_advance_prepares_each_page_and_accepts_only_the_adjacent_page() {
    let normal = TestPort::new(successful_advance_responses("1/4", "2/4"));
    assert_eq!(
        QccWorkflow::new(Arc::new(normal))
            .advance_table_page(&company_identity(), CompanyModule::Shareholders, "1/4")
            .await
            .unwrap()
            .page_marker,
        "2/4"
    );

    for (before, after) in [("1/4", "3/4"), ("2/4", "1/4")] {
        assert_eq!(
            QccWorkflow::new(Arc::new(TestPort::new(successful_advance_responses(
                before, after,
            ))))
            .advance_table_page(&company_identity(), CompanyModule::Shareholders, before)
            .await
            .unwrap_err(),
            WorkflowError::PageIdentityMismatch
        );
    }
}

fn successful_advance_responses(
    before: &str,
    after: &str,
) -> Vec<Result<BrowserCommandResult, BrowserCommandError>> {
    [
        identity_value(),
        login_value("logged_in"),
        prepared_value(),
        login_value("logged_in"),
        table_value(before),
        login_value("logged_in"),
        json!({
            "clicked": true,
            "module": "shareholders",
            "pageMarkerBefore": before,
            "nextDisabled": false
        }),
        identity_value(),
        login_value("logged_in"),
        prepared_value(),
        login_value("logged_in"),
        table_value(after),
        login_value("logged_in"),
    ]
    .into_iter()
    .map(|value| Ok(browser_result(wrapped(value))))
    .collect()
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

fn identity_value() -> Value {
    json!({
        "origin": "https://www.qcc.com",
        "companyName": "测试公司",
        "unifiedSocialCreditCode": "91310000MA1K123456",
        "qccKeyNo": "key",
        "moduleTitles": ["股东信息"]
    })
}

fn login_value(state: &str) -> Value {
    json!({"origin": "https://www.qcc.com", "state": state})
}

fn prepared_value() -> Value {
    json!({"module": "shareholders", "clicked": 0})
}

fn table_value(page_marker: &str) -> Value {
    json!({
        "state": "ready",
        "module": "shareholders",
        "moduleTitle": "股东信息",
        "headers": ["股东名称"],
        "rows": [["甲公司"]],
        "publicTotal": 4,
        "pageMarker": page_marker,
        "hasNext": true,
        "nextDisabled": false
    })
}

fn wrapped(value: Value) -> Value {
    json!({"origin": "https://www.qcc.com", "path": "/firm/key.html", "value": value})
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
    commands: Arc<Mutex<Vec<BrowserCommand>>>,
    responses: Arc<Mutex<VecDeque<Result<BrowserCommandResult, BrowserCommandError>>>>,
}

impl TestPort {
    fn new(
        responses: impl IntoIterator<Item = Result<BrowserCommandResult, BrowserCommandError>>,
    ) -> Self {
        Self {
            commands: Arc::new(Mutex::new(Vec::new())),
            responses: Arc::new(Mutex::new(responses.into_iter().collect())),
        }
    }

    fn commands(&self) -> Vec<BrowserCommand> {
        self.commands.lock().unwrap().clone()
    }
}

impl BrowserCommandPort for TestPort {
    fn execute(&self, command: BrowserCommand) -> BrowserFuture<BrowserCommandResult> {
        self.commands.lock().unwrap().push(command.clone());
        let response = self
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
