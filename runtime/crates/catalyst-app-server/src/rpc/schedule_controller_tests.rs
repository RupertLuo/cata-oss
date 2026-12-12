//! Controller contracts; parser routing, limits and usage remain in Runtime model_tasks tests.
use super::*;
use crate::application::account::ports::{
    AccountFuture, AccountRegistration, AccountStatusApi, AccountStatusFuture,
};
use crate::application::account::test_support::unsupported_better_auth_operations;
use catalyst_auth_client::{ClientError, VerifiedSession};
use catalyst_auth_protocol::AuthErrorCode;
use catalyst_runtime::model_tasks::background_usage::{
    BackgroundUsageDraft, BackgroundUsageRecordError, BackgroundUsageRecorder,
};
use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};
use codex_client::{HttpTransportHandle, RequestBody, Response};
use http::{HeaderMap, StatusCode};
use secrecy::SecretString;
use serde_json::{Value, json};
use std::sync::Mutex;

const SECRET: &str = "schedule-test-secret-sentinel";

struct RecordingAccount {
    events: Arc<Mutex<Vec<&'static str>>>,
    result: Result<(), ClientError>,
}

impl AccountStatusApi for RecordingAccount {
    fn verify(&self) -> AccountStatusFuture<'_> {
        panic!("schedule uses managed credential readiness, not account verification")
    }
}

impl AccountApi for RecordingAccount {
    fn ensure_managed_credentials(&self) -> AccountFuture<'_, ()> {
        Box::pin(async {
            self.events.lock().unwrap().push("account");
            self.result.clone()
        })
    }

    fn login(
        &self,
        _email: String,
        _password: SecretString,
        _device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        unreachable!()
    }

    fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        unreachable!()
    }

    fn redeem(&self, _invite_code: SecretString) -> AccountFuture<'_, VerifiedSession> {
        unreachable!()
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        unreachable!()
    }

    unsupported_better_auth_operations!();
}

#[derive(Debug)]
struct NoUsage;

impl BackgroundUsageRecorder for NoUsage {
    fn record(&self, _draft: BackgroundUsageDraft) -> Result<(), BackgroundUsageRecordError> {
        panic!("these responses do not contain usage")
    }
}

// Each test owns its in-memory event/request log. No socket, account or filesystem is used.
struct Fixture {
    handler: ScheduleController,
    events: Arc<Mutex<Vec<&'static str>>>,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Fixture {
    fn new(status: StatusCode, response: Value, account_result: Result<(), ClientError>) -> Self {
        let events = Arc::new(Mutex::new(Vec::new()));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let model_events = events.clone();
        let model_requests = requests.clone();
        let transport = HttpTransportHandle::new(
            move |request| {
                model_events.lock().unwrap().push("model");
                let body = match request.body.as_ref().expect("model request body") {
                    RequestBody::Json(value) => value.clone(),
                    RequestBody::EncodedJson(value) => {
                        serde_json::from_slice(value.as_bytes()).unwrap()
                    }
                    RequestBody::Raw(_) => panic!("expected a JSON model request"),
                };
                model_requests.lock().unwrap().push(body);
                let body = response.to_string();
                async move {
                    Ok(Response {
                        status,
                        headers: HeaderMap::new(),
                        body: body.into(),
                    })
                }
            },
            |_| async { panic!("schedule requests must be non-streaming") },
        );
        let parser = CatalystScheduleParser::with_usage_recorder(
            transport,
            "text/model",
            "vision/model",
            Arc::new(NoUsage),
        );
        Self {
            handler: ScheduleController::new(
                parser,
                Arc::new(RecordingAccount {
                    events: events.clone(),
                    result: account_result,
                }),
            ),
            events,
            requests,
        }
    }

    async fn call(&self, params: Value) -> Result<Value, JSONRPCErrorError> {
        self.handler
            .handle(
                &AppServerRpcContext::new(AppServerRpcTransportContext::Stdio),
                SCHEDULE_PARSE_METHOD,
                Some(params),
            )
            .await
    }
}

fn params() -> Value {
    json!({
        "text": "明天开会",
        "imageDataUrl": null,
        "now": "2026-09-09T10:00:00+08:00",
        "timezone": "Asia/Shanghai"
    })
}

fn response(text: &str) -> Value {
    json!({"output":[{"type":"message","content":[{"type":"output_text","text":text}]}]})
}

#[tokio::test]
async fn request_reaches_parser_after_account_readiness_and_preserves_public_result() {
    let expected = json!({"items":[{
        "title":"会议", "notes":"材料", "startAt":"2026-09-10T10:00:00+08:00",
        "endAt":null, "dueAt":null, "allDay":false, "priority":"high"
    }]});
    let fixture = Fixture::new(StatusCode::OK, response(&expected.to_string()), Ok(()));

    assert_eq!(fixture.handler.methods(), &[SCHEDULE_PARSE_METHOD]);
    assert_eq!(fixture.call(params()).await.unwrap(), expected);
    assert_eq!(*fixture.events.lock().unwrap(), ["account", "model"]);
    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0]["input"][0]["content"][0]["text"],
        "当前时间：2026-09-09T10:00:00+08:00\n时区：Asia/Shanghai\n用户需求：明天开会"
    );
}

#[tokio::test]
async fn update_request_returns_the_desktop_id_of_the_item_the_model_numbered() {
    let model = json!({"items":[{
        "title":"产品评审", "notes":null, "startAt":"2026-09-10T09:00:00+08:00",
        "endAt":null, "dueAt":null, "allDay":false, "priority":"high", "targetIndex":1
    }]});
    let fixture = Fixture::new(StatusCode::OK, response(&model.to_string()), Ok(()));
    let mut input = params();
    input["existingItems"] = json!([{
        "id":"todo-a", "title":"产品评审", "startAt":null, "endAt":null, "dueAt":null,
        "allDay":false, "priority":"high"
    }]);

    let result = fixture.call(input).await.unwrap();
    assert_eq!(result["items"][0]["targetId"], "todo-a");
    assert!(result["items"][0].get("targetIndex").is_none());
}

#[tokio::test]
async fn invalid_params_and_account_errors_stop_before_model_execution() {
    let account_error = Err(ClientError::new(AuthErrorCode::AuthRequired, SECRET));
    let mut malformed = params();
    malformed["unexpected"] = json!(SECRET);
    let mut invalid_input = params();
    invalid_input["now"] = json!(SECRET);

    for (input, account_result, expected_code, expected_events) in [
        (malformed, account_error.clone(), -32602, vec![]),
        (invalid_input, Ok(()), -32602, vec!["account"]),
        (params(), account_error, -32000, vec!["account"]),
    ] {
        let fixture = Fixture::new(StatusCode::OK, json!({}), account_result);
        let error = fixture.call(input).await.unwrap_err();
        assert_eq!(error.code, expected_code);
        if expected_code == -32602 {
            assert_eq!(error.message, "Invalid Catalyst request params.");
            assert_eq!(error.data, None);
        } else {
            assert_eq!(error.message, "Catalyst account request failed.");
            assert_eq!(
                error.data,
                Some(json!({
                    "code": "AUTH_REQUIRED",
                    "action": "Review the account details and try again."
                }))
            );
        }
        assert!(!serde_json::to_string(&error).unwrap().contains(SECRET));
        assert_eq!(*fixture.events.lock().unwrap(), expected_events);
        assert!(fixture.requests.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn model_failures_have_one_stable_error_without_provider_details() {
    for (status, body) in [
        (StatusCode::SERVICE_UNAVAILABLE, json!({"error": SECRET})),
        (StatusCode::OK, response(SECRET)),
    ] {
        let fixture = Fixture::new(status, body, Ok(()));
        let error = fixture.call(params()).await.unwrap_err();
        assert_eq!(error.code, -32000);
        assert_eq!(error.message, "Catalyst could not parse the schedule.");
        assert_eq!(
            error.data,
            Some(json!({
                "code": "schedule_parse_unavailable",
                "action": "Check the model provider connection and try again."
            }))
        );
        assert!(!serde_json::to_string(&error).unwrap().contains(SECRET));
        assert_eq!(*fixture.events.lock().unwrap(), ["account", "model"]);
        assert_eq!(fixture.requests.lock().unwrap().len(), 1);
    }
}
