use std::sync::{Arc, Mutex, MutexGuard};

use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountSnapshot, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal,
    MeetingTranscriptionPort, MeetingTranscriptionPortError, MeetingTranscriptionPortFuture,
    MeetingTranscriptionProgressResource, MeetingTranscriptionResource, MeetingTranscriptionSource,
    MeetingTranscriptionStage, MeetingTranscriptionStartRequest, MeetingTranscriptionState,
    ProductSnapshot, ProductState, RequestAuthenticator, RuntimeSnapshot, build_router,
};
use http::{Method, Request, StatusCode};
use tower::ServiceExt;

#[derive(Default)]
struct MemoryMeetingPort {
    starts: Mutex<Vec<MeetingTranscriptionStartRequest>>,
    failure: Mutex<Option<MeetingTranscriptionPortError>>,
    abort_failure: Mutex<Option<MeetingTranscriptionPortError>>,
    controls: Mutex<Vec<&'static str>>,
}

impl MemoryMeetingPort {
    fn starts(&self) -> Vec<MeetingTranscriptionStartRequest> {
        lock(&self.starts).clone()
    }

    fn fail_with(error: MeetingTranscriptionPortError) -> Self {
        Self {
            starts: Mutex::new(Vec::new()),
            failure: Mutex::new(Some(error)),
            abort_failure: Mutex::new(None),
            controls: Mutex::new(Vec::new()),
        }
    }

    fn fail_abort_with(error: MeetingTranscriptionPortError) -> Self {
        Self {
            abort_failure: Mutex::new(Some(error)),
            ..Self::default()
        }
    }
}

impl MeetingTranscriptionPort for MemoryMeetingPort {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(MeetingTranscriptionResource::idle()) })
    }

    fn start(
        &self,
        request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            if let Some(error) = *lock(&self.failure) {
                return Err(error);
            }
            lock(&self.starts).push(request.clone());
            Ok(MeetingTranscriptionResource::starting(
                "session-1",
                request.source,
            ))
        })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(MeetingTranscriptionResource::idle()) })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }

    fn abort(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            match *lock(&self.abort_failure) {
                Some(error) => Err(error),
                None => Ok(MeetingTranscriptionResource::idle()),
            }
        })
    }

    fn pause(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("pause");
            let mut resource = MeetingTranscriptionResource::starting(
                "session-1",
                MeetingTranscriptionSource::OfflineLive,
            );
            resource.state = MeetingTranscriptionState::Paused;
            Ok(resource)
        })
    }

    fn resume(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("resume");
            let mut resource = MeetingTranscriptionResource::starting(
                "session-1",
                MeetingTranscriptionSource::OfflineLive,
            );
            resource.state = MeetingTranscriptionState::Recording;
            Ok(resource)
        })
    }
}

#[tokio::test]
async fn pauses_and_resumes_a_live_recording() {
    let port = Arc::new(MemoryMeetingPort::default());
    let (state, secret) = state(port.clone());
    for (path, expected) in [
        ("/v1/meeting-transcription/pause", "paused"),
        ("/v1/meeting-transcription/resume", "recording"),
    ] {
        let response = build_router(state.clone())
            .oneshot(request(
                Method::POST,
                path,
                Some(&secret),
                Some("meeting-control-1"),
                "",
            ))
            .await
            .unwrap();
        let (status, body) = response_json(response).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["state"], expected);
    }
    assert_eq!(&*lock(&port.controls), &["pause", "resume"]);
}

fn state(port: Arc<MemoryMeetingPort>) -> (ApiState, String) {
    let token = CapabilityToken::generate().expect("token");
    let secret = token.bootstrap_secret();
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-1", 32),
    )
    .with_meeting_transcription_port(port);
    (state, secret)
}

fn request(
    method: Method,
    uri: &str,
    secret: Option<&str>,
    request_id: Option<&str>,
    body: &str,
) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(http::header::ORIGIN, "http://tauri.localhost");
    if let Some(secret) = secret {
        builder = builder.header(http::header::AUTHORIZATION, format!("Bearer {secret}"));
    }
    if let Some(request_id) = request_id {
        builder = builder.header("x-catalyst-request-id", request_id);
    }
    if !body.is_empty() {
        builder = builder.header(http::header::CONTENT_TYPE, "application/json");
    }
    builder.body(Body::from(body.to_owned())).expect("request")
}

async fn response_json(response: axum::response::Response) -> (StatusCode, serde_json::Value) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("body");
    (status, serde_json::from_slice(&bytes).expect("json"))
}

#[tokio::test]
async fn starts_an_online_live_transcription() {
    let port = Arc::new(MemoryMeetingPort::default());
    let (state, secret) = state(port.clone());
    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/meeting-transcription/start",
            Some(&secret),
            Some("meeting-start-1"),
            r#"{"source":"onlineLive"}"#,
        ))
        .await
        .expect("response");

    let (status, body) = response_json(response).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["state"], "starting");
    assert_eq!(body["source"], "onlineLive");
    assert_eq!(
        port.starts(),
        vec![MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OnlineLive,
            input_path: None,
        }]
    );
}

#[test]
fn serializes_truthful_file_transcription_progress() {
    let resource = MeetingTranscriptionResource {
        session_id: Some("meeting-1".into()),
        source: Some(MeetingTranscriptionSource::AudioUpload),
        state: MeetingTranscriptionState::Transcribing,
        elapsed_ms: 120_000,
        input_name: Some("新录音.m4a".into()),
        progress: Some(MeetingTranscriptionProgressResource {
            stage: MeetingTranscriptionStage::Transcribing,
            processed_ms: 120_000,
            total_ms: Some(300_000),
            completed_segments: 8,
            total_segments: Some(20),
            estimated_remaining_ms: Some(180_000),
        }),
        segments: vec![],
        transcript_path: None,
        recording_paths: vec![],
        recording_available: false,
        error_code: None,
        failure: None,
    };

    assert_eq!(
        serde_json::to_value(resource).unwrap(),
        serde_json::json!({
            "sessionId": "meeting-1",
            "source": "audioUpload",
            "state": "transcribing",
            "elapsedMs": 120000,
            "inputName": "新录音.m4a",
            "progress": {
                "stage": "transcribing",
                "processedMs": 120000,
                "totalMs": 300000,
                "completedSegments": 8,
                "totalSegments": 20,
                "estimatedRemainingMs": 180000
            },
            "segments": [],
            "transcriptPath": null,
            "recordingPaths": [],
            "recordingAvailable": false,
            "errorCode": null,
            "failure": null
        })
    );
}

#[tokio::test]
async fn maps_an_active_session_to_a_stable_conflict() {
    let port = Arc::new(MemoryMeetingPort::fail_with(
        MeetingTranscriptionPortError::active(),
    ));
    let (state, secret) = state(port);
    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/meeting-transcription/start",
            Some(&secret),
            Some("meeting-start-2"),
            r#"{"source":"offlineLive"}"#,
        ))
        .await
        .expect("response");
    let (status, body) = response_json(response).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "meeting_transcription_active");
}

#[tokio::test]
async fn maps_abort_failure_to_a_stable_server_error() {
    let port = Arc::new(MemoryMeetingPort::fail_abort_with(
        MeetingTranscriptionPortError::failed(),
    ));
    let (state, secret) = state(port);
    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/meeting-transcription/abort",
            Some(&secret),
            Some("meeting-abort-1"),
            "",
        ))
        .await
        .expect("response");
    let (status, body) = response_json(response).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(body["code"], "meeting_transcription_failed");
}

#[tokio::test]
async fn rejects_invalid_audio_and_missing_authentication() {
    let port = Arc::new(MemoryMeetingPort::default());
    let (state, secret) = state(port.clone());
    let router = build_router(state);

    let unauthorized = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/meeting-transcription",
            None,
            None,
            "",
        ))
        .await
        .expect("response");
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

    let invalid = router
        .oneshot(request(
            Method::POST,
            "/v1/meeting-transcription/start",
            Some(&secret),
            Some("meeting-start-3"),
            r#"{"source":"audioUpload"}"#,
        ))
        .await
        .expect("response");
    let (status, body) = response_json(invalid).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["code"], "meeting_transcription_request_invalid");
    assert!(port.starts().is_empty());
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}
