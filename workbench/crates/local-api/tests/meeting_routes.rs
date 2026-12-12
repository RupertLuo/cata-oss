use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard};

use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountAuthoritySource, AccountSnapshot, AccountUserResource, ApiState, BootstrapSnapshot,
    CapabilityToken, EventJournal, MeetingAccountScope, MeetingAllowedActionResource, MeetingApi,
    MeetingCommand, MeetingDetailResource, MeetingFileKindResource, MeetingFileResource,
    MeetingKindResource, MeetingLifecycleResource, MeetingListQuery, MeetingListResource,
    MeetingLiveTranscriptPageResource, MeetingLiveTranscriptQuery,
    MeetingLiveTranscriptSegmentResource, MeetingPort, MeetingPortError, MeetingPortFuture,
    MeetingPrimaryStatusResource, MeetingSummaryResource, MeetingWorkflowResource, ProductSnapshot,
    RequestAuthenticator, RuntimeSnapshot, build_router,
};
use http::{Method, Request, StatusCode};
use tower::ServiceExt;

const MEETING_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const JOB_ID: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const VERSION_ID: &str = "cccccccccccccccccccccccccccccccc";
const INTERACTION_ID: &str = "dddddddddddddddddddddddddddddddd";
const SOURCE_ID: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

fn absolute_test_path(name: &str) -> String {
    std::env::temp_dir()
        .join(name)
        .to_string_lossy()
        .into_owned()
}

#[derive(Default)]
struct MemoryMeetingPort {
    calls: Mutex<Vec<String>>,
    commands: Mutex<Vec<MeetingCommand>>,
    failure: Mutex<Option<MeetingPortError>>,
}

impl MemoryMeetingPort {
    fn calls(&self) -> Vec<String> {
        lock(&self.calls).clone()
    }

    fn commands(&self) -> Vec<MeetingCommand> {
        lock(&self.commands).clone()
    }

    fn fail_next(&self, error: MeetingPortError) {
        *lock(&self.failure) = Some(error);
    }

    fn result<T>(&self, value: T) -> MeetingPortFuture<T>
    where
        T: Send + 'static,
    {
        let failure = lock(&self.failure).take();
        Box::pin(async move {
            if let Some(error) = failure {
                Err(error)
            } else {
                Ok(value)
            }
        })
    }
}

impl MeetingPort for MemoryMeetingPort {
    fn list(
        &self,
        account_id: String,
        query: MeetingListQuery,
    ) -> MeetingPortFuture<MeetingListResource> {
        lock(&self.calls).push(format!("list:{account_id}:{}:{}", query.query, query.trash));
        self.result(MeetingListResource {
            data: vec![summary()],
        })
    }

    fn detail(
        &self,
        account_id: String,
        meeting_id: String,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        lock(&self.calls).push(format!("detail:{account_id}:{meeting_id}"));
        self.result(detail())
    }

    fn live_transcript(
        &self,
        scope: MeetingAccountScope,
        meeting_id: String,
        query: MeetingLiveTranscriptQuery,
    ) -> MeetingPortFuture<MeetingLiveTranscriptPageResource> {
        lock(&self.calls).push(format!(
            "live-transcript:{}:{}:{}:{meeting_id}:{}:{}",
            scope.service_instance_id(),
            scope.account_id(),
            scope.account_epoch(),
            query.cursor.as_deref().unwrap_or("<first>"),
            query.limit.unwrap_or_default(),
        ));
        self.result(MeetingLiveTranscriptPageResource {
            session_id: "session-history".to_owned(),
            state: catalyst_local_api::MeetingDraftTranscriptStateResource::Completed,
            data: vec![MeetingLiveTranscriptSegmentResource {
                sequence: 2,
                start_ms: 1_000,
                end_ms: 2_000,
                speaker: Some("SPK0".to_owned()),
                text: "分页逐字稿".to_owned(),
            }],
            next_cursor: Some("next-page".to_owned()),
        })
    }

    fn import(
        &self,
        account_id: String,
        request: catalyst_local_api::MeetingImportRequest,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        lock(&self.calls).push(format!(
            "import:{account_id}:{}:{}",
            request.title.as_deref().unwrap_or("<default>"),
            request.sources.len()
        ));
        self.result(detail())
    }

    fn command(
        &self,
        account_id: String,
        command: MeetingCommand,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        lock(&self.calls).push(format!("command:{account_id}"));
        lock(&self.commands).push(command);
        self.result(detail())
    }
}

#[tokio::test]
async fn degraded_authority_blocks_account_scoped_meeting_mutation_before_port_dispatch() {
    let port = Arc::new(MemoryMeetingPort::default());
    let (state, secret, _) = state(Some(port.clone()), true);
    let state = state.with_product_authority_degraded(Arc::new(AtomicBool::new(true)));

    let response = send(
        &build_router(state),
        Method::POST,
        &format!("/v1/meetings/{MEETING_ID}/rename"),
        &secret,
        Some("degraded-rename"),
        r#"{"title":"blocked"}"#,
    )
    .await;

    assert_eq!(response.0, StatusCode::UNAUTHORIZED);
    assert_eq!(response.1["code"], "account_required");
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn delegates_the_complete_meeting_route_surface_to_one_account_scoped_port() {
    let port = Arc::new(MemoryMeetingPort::default());
    let (state, secret, journal) = state(Some(port.clone()), true);
    let router = build_router(state);

    let list = send(
        &router,
        Method::GET,
        "/v1/meetings?query=quarter&trash=false",
        &secret,
        None,
        "",
    )
    .await;
    assert_eq!(list.0, StatusCode::OK);
    assert_eq!(list.1["data"][0]["meetingId"], MEETING_ID);
    assert_eq!(
        list.1["data"][0]["workflow"]["primary"],
        "needsSourceConfirmation"
    );

    let read = send(
        &router,
        Method::GET,
        &format!("/v1/meetings/{MEETING_ID}"),
        &secret,
        None,
        "",
    )
    .await;
    assert_eq!(read.0, StatusCode::OK);
    assert_eq!(read.1["meetingId"], MEETING_ID);
    assert_eq!(read.1["workflow"]["primary"], "needsSourceConfirmation");
    assert_eq!(
        read.1["workflow"]["allowedActions"],
        serde_json::json!(["rename", "confirmSources", "trash"])
    );
    assert_eq!(
        read.1["recordings"][0]["previewPath"],
        serde_json::Value::Null
    );
    assert_eq!(
        read.1["recordings"][0]["exportPath"],
        "/private/recording.wav"
    );

    let transcript = send(
        &router,
        Method::GET,
        &format!("/v1/meetings/{MEETING_ID}/live-transcript?cursor=page-one&limit=50"),
        &secret,
        None,
        "",
    )
    .await;
    assert_eq!(transcript.0, StatusCode::OK);
    assert_eq!(transcript.1["data"][0]["sequence"], 2);
    assert_eq!(transcript.1["nextCursor"], "next-page");
    assert!(port.calls().contains(&format!(
        "live-transcript:service-1:account-1:7:{MEETING_ID}:page-one:50"
    )));

    let import_body = serde_json::json!({
        "title": "季度复盘",
        "sources": [
            {"path": absolute_test_path("part-1.wav")},
            {"path": absolute_test_path("part-2.vtt")}
        ]
    })
    .to_string();
    let add_source_body = serde_json::json!({
        "sources": [{"path": absolute_test_path("agenda.pdf"), "originalName": "议程.pdf"}]
    })
    .to_string();
    let mutations = [
        (
            Method::POST,
            "/v1/meetings/import".to_owned(),
            import_body.as_str(),
        ),
        (
            Method::PUT,
            format!("/v1/meetings/{MEETING_ID}/sources"),
            r#"{"sources":[{"sourceId":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","segmentId":"ffffffffffffffffffffffffffffffff","role":"segmentMaterial","mediaType":"audio","sortOrder":0}]}"#,
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/sources"),
            add_source_body.as_str(),
        ),
        (
            Method::DELETE,
            format!("/v1/meetings/{MEETING_ID}/sources/{SOURCE_ID}"),
            "",
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/rename"),
            r#"{"title":"新版名称"}"#,
        ),
        (
            Method::POST,
            "/v1/meetings/live/start".to_owned(),
            r#"{"kind":"offlineLive","title":"现场会议"}"#,
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/live/pause"),
            "",
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/live/resume"),
            "",
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/live/stop"),
            "",
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/live/retry-save"),
            "",
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/generate"),
            r#"{"outputs":["detailed","brief"],"prompt":"突出行动项","modelId":"gpt-5.4","reasoningEffort":"high"}"#,
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/jobs/{JOB_ID}/continue"),
            "",
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/jobs/{JOB_ID}/stop"),
            "",
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/jobs/{JOB_ID}/reply"),
            r#"{"response":"补充负责人和截止日期"}"#,
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/jobs/{JOB_ID}/abandon"),
            "",
        ),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/minutes/{VERSION_ID}/edit"),
            r#"{"prompt":"补充风险","modelId":"gpt-5.4","reasoningEffort":"high"}"#,
        ),
        (Method::POST, format!("/v1/meetings/{MEETING_ID}/trash"), ""),
        (
            Method::POST,
            format!("/v1/meetings/{MEETING_ID}/restore"),
            "",
        ),
        (Method::DELETE, format!("/v1/meetings/{MEETING_ID}"), ""),
    ];
    for (index, (method, path, body)) in mutations.iter().enumerate() {
        let response = send(
            &router,
            method.clone(),
            path,
            &secret,
            Some(&format!("meeting-request-{index}")),
            body,
        )
        .await;
        assert_eq!(
            response.0,
            StatusCode::OK,
            "{method} {path}: {}",
            response.1
        );
        assert_eq!(response.1["meetingId"], MEETING_ID);
    }
    let removed_interaction_route = send(
        &router,
        Method::POST,
        &format!("/v1/meetings/{MEETING_ID}/interactions/{INTERACTION_ID}/respond"),
        &secret,
        Some("removed-interaction-route"),
        r#"{"response":"按录制时间排序"}"#,
    )
    .await;
    assert_eq!(removed_interaction_route.0, StatusCode::NOT_FOUND);
    let removed_live_draft_route = send(
        &router,
        Method::POST,
        &format!("/v1/meetings/{MEETING_ID}/live/retry-draft"),
        &secret,
        Some("removed-live-draft-route"),
        "",
    )
    .await;
    assert_eq!(removed_live_draft_route.0, StatusCode::NOT_FOUND);

    let commands = port.commands();
    assert_eq!(commands.len(), 18);
    assert!(
        serde_json::to_value(&commands)
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .any(|command| command
                == &serde_json::json!({
                    "kind": "replyJob",
                    "meeting_id": MEETING_ID,
                    "job_id": JOB_ID,
                    "request": {"response": "补充负责人和截止日期"}
                }))
    );
    assert!(commands.iter().any(|command| {
        serde_json::to_value(command).unwrap()
            == serde_json::json!({
                "kind": "rename",
                "meeting_id": MEETING_ID,
                "request": {"title": "新版名称"}
            })
    }));
    assert!(commands.iter().any(|command| {
        serde_json::to_value(command).unwrap()
            == serde_json::json!({
                "kind": "liveRetrySave",
                "meeting_id": MEETING_ID,
            })
    }));
    assert_eq!(port.calls()[0], "list:account-1:quarter:false");
    let catalyst_local_api::Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected Meeting events")
    };
    assert_eq!(events.len(), mutations.len());
    assert!(events.iter().all(|event| event.kind() == "meeting.updated"
        && event.payload() == &serde_json::json!({"meetingId": MEETING_ID})));
}

#[tokio::test]
async fn import_accepts_an_omitted_title_and_forwards_the_default_intent() {
    let port = Arc::new(MemoryMeetingPort::default());
    let (state, secret, _) = state(Some(port.clone()), true);

    let body = serde_json::json!({
        "sources": [{"path": absolute_test_path("recording.wav")}]
    })
    .to_string();
    let response = send(
        &build_router(state),
        Method::POST,
        "/v1/meetings/import",
        &secret,
        Some("default-import-title"),
        &body,
    )
    .await;

    assert_eq!(response.0, StatusCode::OK);
    assert!(
        port.calls()
            .contains(&"import:account-1:<default>:1".to_owned())
    );
}

#[tokio::test]
async fn mutation_replay_is_exactly_once_and_changed_payload_is_rejected() {
    let port = Arc::new(MemoryMeetingPort::default());
    let (state, secret, journal) = state(Some(port.clone()), true);
    let router = build_router(state);
    let source = absolute_test_path("recording.wav");
    let body = serde_json::json!({
        "title": "季度复盘",
        "sources": [{"path": source}]
    })
    .to_string();

    for _ in 0..2 {
        let response = send(
            &router,
            Method::POST,
            "/v1/meetings/import",
            &secret,
            Some("stable-import"),
            &body,
        )
        .await;
        assert_eq!(response.0, StatusCode::OK);
    }
    assert_eq!(
        port.calls()
            .iter()
            .filter(|call| call.starts_with("import:"))
            .count(),
        1
    );
    let catalyst_local_api::Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected event")
    };
    assert_eq!(events.len(), 1);

    let changed_body = serde_json::json!({
        "title": "另一个会议",
        "sources": [{"path": absolute_test_path("recording.wav")}]
    })
    .to_string();
    let changed = send(
        &router,
        Method::POST,
        "/v1/meetings/import",
        &secret,
        Some("stable-import"),
        &changed_body,
    )
    .await;
    assert_eq!(changed.0, StatusCode::CONFLICT);
    assert_eq!(changed.1["code"], "idempotency_fingerprint_mismatch");

    port.fail_next(MeetingPortError::failed());
    let failed = send(
        &router,
        Method::POST,
        "/v1/meetings/import",
        &secret,
        Some("retry-after-failure"),
        &body,
    )
    .await;
    assert_eq!(failed.0, StatusCode::INTERNAL_SERVER_ERROR);
    let retried = send(
        &router,
        Method::POST,
        "/v1/meetings/import",
        &secret,
        Some("retry-after-failure"),
        &body,
    )
    .await;
    assert_eq!(retried.0, StatusCode::OK);
}

#[tokio::test]
async fn abandon_unconfirmed_preserves_its_operation_error() {
    let port = Arc::new(MemoryMeetingPort::default());
    port.fail_next(MeetingPortError::abandon_unconfirmed());
    let (state, secret, _) = state(Some(port), true);

    let response = send(
        &build_router(state),
        Method::POST,
        &format!("/v1/meetings/{MEETING_ID}/jobs/{JOB_ID}/abandon"),
        &secret,
        Some("abandon-unconfirmed"),
        "",
    )
    .await;

    assert_eq!(response.0, StatusCode::CONFLICT);
    assert_eq!(response.1["code"], "meeting_abandon_unconfirmed");
}

#[tokio::test]
async fn rejects_invalid_inputs_missing_identity_and_unavailable_ports() {
    let port = Arc::new(MemoryMeetingPort::default());
    let (api_state, secret, _) = state(Some(port.clone()), true);
    let router = build_router(api_state);

    for (path, request_id, body, expected_code) in [
        (
            "/v1/meetings/import",
            None,
            r#"{"title":"会议","sources":[{"path":"/tmp/a.wav"}]}"#,
            "request_id_required",
        ),
        (
            "/v1/meetings/import",
            Some("unknown-field"),
            r#"{"title":"会议","sources":[{"path":"/tmp/a.wav"}],"root":"/private"}"#,
            "meeting_request_invalid",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/generate"),
            Some("empty-output"),
            r#"{"outputs":[],"prompt":"","modelId":"gpt-5.4","reasoningEffort":"high"}"#,
            "meeting_request_invalid",
        ),
        (
            "/v1/meetings/not-an-id/trash",
            Some("invalid-id"),
            "",
            "meeting_id_invalid",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/sources"),
            Some("core-owned-role"),
            r#"{"sources":[{"sourceId":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","segmentId":null,"role":"liveDraftTranscript","mediaType":"transcript","sortOrder":0}]}"#,
            "meeting_request_invalid",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/jobs/{JOB_ID}/stop"),
            None,
            "",
            "request_id_required",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/jobs/{JOB_ID}/reply"),
            Some("empty-job-reply"),
            r#"{"response":""}"#,
            "meeting_request_invalid",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/jobs/{JOB_ID}/reply"),
            Some("nul-job-reply"),
            r#"{"response":"继续\u0000工作"}"#,
            "meeting_request_invalid",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/live/retry-save"),
            Some("retry-with-body"),
            r#"{}"#,
            "meeting_request_invalid",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/rename"),
            Some("empty-rename"),
            r#"{"title":""}"#,
            "meeting_request_invalid",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/rename"),
            Some("nul-rename"),
            r#"{"title":"会议\u0000名称"}"#,
            "meeting_request_invalid",
        ),
        (
            &format!("/v1/meetings/{MEETING_ID}/rename"),
            Some("unknown-rename"),
            r#"{"title":"会议名称","unexpected":true}"#,
            "meeting_request_invalid",
        ),
    ] {
        let response = send(&router, Method::POST, path, &secret, request_id, body).await;
        assert!(
            matches!(
                response.0,
                StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
            ),
            "{path}: {}",
            response.1
        );
        assert_eq!(response.1["code"], expected_code);
    }

    let oversized_prompt = serde_json::json!({
        "outputs": ["detailed"],
        "prompt": "x".repeat(65_537),
        "modelId": "gpt-5.4",
        "reasoningEffort": "high"
    })
    .to_string();
    let oversized = send(
        &router,
        Method::POST,
        &format!("/v1/meetings/{MEETING_ID}/generate"),
        &secret,
        Some("oversized-prompt"),
        &oversized_prompt,
    )
    .await;
    assert_eq!(oversized.0, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(oversized.1["code"], "meeting_request_invalid");

    let oversized_title = serde_json::json!({
        "title": "x".repeat(257),
    })
    .to_string();
    let oversized_rename = send(
        &router,
        Method::POST,
        &format!("/v1/meetings/{MEETING_ID}/rename"),
        &secret,
        Some("oversized-title"),
        &oversized_title,
    )
    .await;
    assert_eq!(oversized_rename.0, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(oversized_rename.1["code"], "meeting_request_invalid");

    let missing_id_wins_before_body_validation = send(
        &router,
        Method::POST,
        &format!("/v1/meetings/{MEETING_ID}/generate"),
        &secret,
        None,
        "{broken",
    )
    .await;
    assert_eq!(
        missing_id_wins_before_body_validation.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        missing_id_wins_before_body_validation.1["code"],
        "request_id_required"
    );

    port.fail_next(MeetingPortError::not_found());
    let not_found = send(
        &router,
        Method::GET,
        &format!("/v1/meetings/{MEETING_ID}"),
        &secret,
        None,
        "",
    )
    .await;
    assert_eq!(not_found.0, StatusCode::NOT_FOUND);

    let (unavailable_state, unavailable_secret, _) = state(None, true);
    let unavailable = send(
        &build_router(unavailable_state),
        Method::GET,
        "/v1/meetings",
        &unavailable_secret,
        None,
        "",
    )
    .await;
    assert_eq!(unavailable.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(unavailable.1["code"], "meeting_unavailable");

    let (signed_out_state, signed_out_secret, _) = state(Some(port), false);
    let signed_out = send(
        &build_router(signed_out_state),
        Method::GET,
        "/v1/meetings",
        &signed_out_secret,
        None,
        "",
    )
    .await;
    assert_eq!(signed_out.0, StatusCode::UNAUTHORIZED);
    assert_eq!(signed_out.1["code"], "account_required");
}

#[test]
fn meeting_files_expose_only_explicit_preview_and_export_paths() {
    let resource = MeetingFileResource {
        file_id: "recording-1".to_owned(),
        kind: MeetingFileKindResource::Recording,
        name: "recording.wav".to_owned(),
        mime_type: "audio/wav".to_owned(),
        byte_size: 42,
        created_at_ms: 1_000,
        preview_path: None,
        export_path: None,
    };
    assert_eq!(
        serde_json::to_value(resource).unwrap(),
        serde_json::json!({
            "fileId": "recording-1",
            "kind": "recording",
            "name": "recording.wav",
            "mimeType": "audio/wav",
            "byteSize": 42,
            "createdAtMs": 1000,
            "previewPath": null,
            "exportPath": null
        })
    );
}

fn summary() -> MeetingSummaryResource {
    MeetingSummaryResource {
        meeting_id: MEETING_ID.to_owned(),
        title: "产品例会".to_owned(),
        kind: MeetingKindResource::Imported,
        lifecycle: MeetingLifecycleResource::Active,
        created_at_ms: 1_000,
        updated_at_ms: 2_000,
        ended_at_ms: None,
        source_count: 2,
        recording_count: 1,
        active_job: None,
        workflow: workflow(),
    }
}

fn detail() -> MeetingDetailResource {
    MeetingDetailResource {
        meeting_id: MEETING_ID.to_owned(),
        title: "产品例会".to_owned(),
        kind: MeetingKindResource::Imported,
        lifecycle: MeetingLifecycleResource::Active,
        created_at_ms: 1_000,
        updated_at_ms: 2_000,
        sources_confirmed: false,
        sources_frozen: false,
        sources: Vec::new(),
        segments: Vec::new(),
        transcript: None,
        recordings: vec![MeetingFileResource {
            file_id: "recording-1".to_owned(),
            kind: MeetingFileKindResource::Recording,
            name: "recording.wav".to_owned(),
            mime_type: "audio/wav".to_owned(),
            byte_size: 42,
            created_at_ms: 1_000,
            preview_path: Some("/private/recording.wav".to_owned()),
            export_path: Some("/private/recording.wav".to_owned()),
        }],
        minute_versions: Vec::new(),
        active_job: None,
        live: None,
        workflow: workflow(),
    }
}

fn workflow() -> MeetingWorkflowResource {
    MeetingWorkflowResource {
        primary: MeetingPrimaryStatusResource::NeedsSourceConfirmation,
        error_code: None,
        failure: None,
        allowed_actions: vec![
            MeetingAllowedActionResource::Rename,
            MeetingAllowedActionResource::ConfirmSources,
            MeetingAllowedActionResource::Trash,
        ],
        blocks_new_live: false,
    }
}

fn state(port: Option<Arc<MemoryMeetingPort>>, active: bool) -> (ApiState, String, EventJournal) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let account = if active {
        AccountSnapshot::active_user(
            AccountUserResource {
                id: "account-1".to_owned(),
                email: "owner@example.com".to_owned(),
                name: "Owner".to_owned(),
                role: "owner".to_owned(),
            },
            Vec::new(),
        )
        .with_authority(7, AccountAuthoritySource::Live)
    } else {
        AccountSnapshot::signed_out()
    };
    let journal = EventJournal::new("service-1", 64);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", account.product_state(), 36),
        ProductSnapshot::new(
            1,
            account.product_state(),
            account,
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    )
    .with_meeting(MeetingApi::new(
        port.map(|port| port as Arc<dyn MeetingPort>),
    ));
    (state, secret, journal)
}

async fn send(
    router: &axum::Router,
    method: Method,
    uri: &str,
    secret: &str,
    request_id: Option<&str>,
    body: &str,
) -> (StatusCode, serde_json::Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(http::header::ORIGIN, "http://tauri.localhost")
        .header(http::header::AUTHORIZATION, format!("Bearer {secret}"));
    if let Some(request_id) = request_id {
        builder = builder.header("x-catalyst-request-id", request_id);
    }
    if !body.is_empty() {
        builder = builder.header(http::header::CONTENT_TYPE, "application/json");
    }
    let response = router
        .clone()
        .oneshot(builder.body(Body::from(body.to_owned())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 256 * 1024).await.unwrap();
    let body = if bytes.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, body)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}
