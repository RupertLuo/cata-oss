use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountSnapshot, ApiCommand, ApiCommandFuture, ApiCommandPort, ApiState, BootstrapSnapshot,
    CapabilityToken, DESKTOP_HOST_REQUEST_HEADER, EventJournal, ProductSnapshot, ProductState,
    RequestAuthenticator, RuntimeSnapshot, build_router,
};
use http::{Request, StatusCode};
use std::sync::Arc;
use tower::ServiceExt;

struct LegacyPort;
impl ApiCommandPort for LegacyPort {
    fn execute(&self, _: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async { panic!("Negotiating support must not execute a business command") })
    }
}
struct SupportedPort {
    completed_capture: bool,
    inline_links: bool,
    calculation_evidence: bool,
}
impl ApiCommandPort for SupportedPort {
    fn supports_inline_evidence_links(&self) -> bool {
        self.inline_links
    }
    fn supports_completed_artifact_capture(&self) -> bool {
        self.completed_capture
    }
    fn supports_calculation_evidence(&self) -> bool {
        self.calculation_evidence
    }
    fn execute(&self, _: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async { panic!("Negotiating support must not execute a business command") })
    }
}

#[tokio::test]
async fn artifact_capture_negotiation_requires_host_proof_and_fails_closed_for_legacy_ports() {
    // Exercise the default legacy port and every independently advertised flag
    // combination: a new flag alone must not bypass either prerequisite.
    for flags in std::iter::once(None)
        .chain((0..8).map(|mask| Some((mask & 1 != 0, mask & 2 != 0, mask & 4 != 0))))
    {
        let (supported, inline_links, calculation_evidence) =
            flags.unwrap_or((false, false, false));
        let token = CapabilityToken::generate().unwrap();
        let secret = token.bootstrap_secret();
        let host = CapabilityToken::generate().unwrap();
        let host_secret = host.bootstrap_secret();
        let port: Arc<dyn ApiCommandPort> = if flags.is_some() {
            Arc::new(SupportedPort {
                completed_capture: supported,
                inline_links,
                calculation_evidence,
            })
        } else {
            Arc::new(LegacyPort)
        };
        let state = ApiState::new(
            RequestAuthenticator::new(token, ["http://tauri.localhost"]),
            BootstrapSnapshot::new("fixture", ProductState::Ready, 36),
            ProductSnapshot::new(
                1,
                ProductState::Ready,
                AccountSnapshot::active(),
                RuntimeSnapshot::ready(36),
            ),
            EventJournal::new("fixture", 32),
        )
        .with_command_port(port)
        .with_desktop_host_authenticator(RequestAuthenticator::new(
            host,
            std::iter::empty::<String>(),
        ));
        let router = build_router(state);
        for with_host in [false, true] {
            let mut builder = Request::builder()
                .uri("/v1/desktop/artifacts/capability")
                .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
                .header(http::header::ORIGIN, "http://tauri.localhost");
            if with_host {
                builder = builder.header(DESKTOP_HOST_REQUEST_HEADER, &host_secret);
            }
            let response = router
                .clone()
                .oneshot(builder.body(Body::empty()).unwrap())
                .await
                .unwrap();
            if !with_host {
                assert_eq!(response.status(), StatusCode::FORBIDDEN);
                continue;
            }
            assert_eq!(response.status(), StatusCode::OK);
            let body: serde_json::Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap())
                    .unwrap();
            assert_eq!(
                body,
                serde_json::json!({
                    "completedArtifactCaptureV1": supported,
                    "inlineEvidenceLinksV1": supported && inline_links,
                    "calculationEvidenceV1": supported && inline_links && calculation_evidence,
                })
            );
        }
    }
}
