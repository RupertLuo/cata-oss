use std::sync::Arc;

use catalyst_app_server::CatalystRpcFuture;
use catalyst_app_server::CatalystRpcHandler;
use catalyst_app_server::CatalystRpcRouter;
use catalyst_app_server::CatalystRpcRouterError;
use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};
use codex_app_server_protocol::JSONRPCErrorError;

const RUNTIME_METHODS: &[&str] = &["catalyst/runtime/read"];
const DUPLICATE_METHODS: &[&str] = &["catalyst/runtime/read"];
const INVALID_METHODS: &[&str] = &["runtime/read"];
const EXPECTED_METHODS: &[&str] = &["catalyst/runtime/read"];
const TWO_EXPECTED_METHODS: &[&str] = &["catalyst/runtime/read", "catalyst/account/status"];

#[derive(Debug)]
struct StubHandler {
    methods: &'static [&'static str],
    result: Result<serde_json::Value, JSONRPCErrorError>,
}

impl CatalystRpcHandler for StubHandler {
    fn methods(&self) -> &'static [&'static str] {
        self.methods
    }

    fn handle<'a>(
        &'a self,
        _context: &'a AppServerRpcContext,
        _method: &'a str,
        _params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async { self.result.clone() })
    }
}

fn handler(methods: &'static [&'static str]) -> Arc<dyn CatalystRpcHandler> {
    Arc::new(StubHandler {
        methods,
        result: Ok(serde_json::json!({"ok": true})),
    })
}

#[test]
fn router_rejects_duplicate_methods() {
    let error = CatalystRpcRouter::new(
        vec![handler(RUNTIME_METHODS), handler(DUPLICATE_METHODS)],
        EXPECTED_METHODS,
    )
    .unwrap_err();

    assert_eq!(
        error,
        CatalystRpcRouterError::DuplicateMethod("catalyst/runtime/read")
    );
}

#[test]
fn router_rejects_methods_outside_the_catalyst_namespace() {
    let error =
        CatalystRpcRouter::new(vec![handler(INVALID_METHODS)], INVALID_METHODS).unwrap_err();

    assert_eq!(error, CatalystRpcRouterError::InvalidMethod("runtime/read"));
}

#[test]
fn router_rejects_a_manifest_that_does_not_match_registered_handlers() {
    let error =
        CatalystRpcRouter::new(vec![handler(RUNTIME_METHODS)], TWO_EXPECTED_METHODS).unwrap_err();

    assert!(matches!(
        error,
        CatalystRpcRouterError::ManifestMismatch { .. }
    ));
}

#[tokio::test]
async fn router_preserves_handler_errors_and_unknown_method_errors() {
    let context = AppServerRpcContext::new(AppServerRpcTransportContext::Stdio);
    let expected = JSONRPCErrorError {
        code: -32042,
        message: "domain failure".to_string(),
        data: Some(serde_json::json!({"code": "domain_failure"})),
    };
    let router = CatalystRpcRouter::new(
        vec![Arc::new(StubHandler {
            methods: RUNTIME_METHODS,
            result: Err(expected.clone()),
        })],
        EXPECTED_METHODS,
    )
    .unwrap();

    assert_eq!(
        router
            .handle(&context, "catalyst/runtime/read", None)
            .await
            .unwrap_err(),
        expected
    );
    let unknown = router
        .handle(&context, "catalyst/missing", None)
        .await
        .unwrap_err();
    assert_eq!(unknown.code, -32601);
    assert_eq!(unknown.message, "Method not found.");
}
