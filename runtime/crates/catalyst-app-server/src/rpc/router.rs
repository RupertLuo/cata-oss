use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fmt::Debug;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use codex_app_server::AppServerRpcContext;
use codex_app_server_protocol::JSONRPCErrorError;

use super::support::method_not_found;

pub type CatalystRpcFuture<'a> =
    Pin<Box<dyn Future<Output = Result<serde_json::Value, JSONRPCErrorError>> + Send + 'a>>;

pub trait CatalystRpcHandler: Debug + Send + Sync {
    fn methods(&self) -> &'static [&'static str];

    fn handle<'a>(
        &'a self,
        context: &'a AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a>;
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CatalystRpcRouterError {
    DuplicateMethod(&'static str),
    InvalidMethod(&'static str),
    ManifestMismatch {
        expected: Vec<&'static str>,
        registered: Vec<&'static str>,
    },
}

impl std::fmt::Display for CatalystRpcRouterError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::DuplicateMethod(method) => write!(formatter, "duplicate RPC method: {method}"),
            Self::InvalidMethod(method) => {
                write!(formatter, "invalid Catalyst RPC method: {method}")
            }
            Self::ManifestMismatch {
                expected,
                registered,
            } => write!(
                formatter,
                "Catalyst RPC manifest mismatch: expected {expected:?}, registered {registered:?}"
            ),
        }
    }
}

impl std::error::Error for CatalystRpcRouterError {}

#[derive(Debug)]
pub struct CatalystRpcRouter {
    handlers: BTreeMap<&'static str, Arc<dyn CatalystRpcHandler>>,
}

impl CatalystRpcRouter {
    pub fn new(
        handlers: Vec<Arc<dyn CatalystRpcHandler>>,
        expected_methods: &'static [&'static str],
    ) -> Result<Self, CatalystRpcRouterError> {
        let mut registered = BTreeMap::new();
        for handler in handlers {
            for &method in handler.methods() {
                if !is_catalyst_method(method) {
                    return Err(CatalystRpcRouterError::InvalidMethod(method));
                }
                if registered.insert(method, Arc::clone(&handler)).is_some() {
                    return Err(CatalystRpcRouterError::DuplicateMethod(method));
                }
            }
        }

        let expected = expected_methods.iter().copied().collect::<BTreeSet<_>>();
        let actual = registered.keys().copied().collect::<BTreeSet<_>>();
        if expected != actual || expected.len() != expected_methods.len() {
            return Err(CatalystRpcRouterError::ManifestMismatch {
                expected: expected.into_iter().collect(),
                registered: actual.into_iter().collect(),
            });
        }

        Ok(Self {
            handlers: registered,
        })
    }

    pub async fn handle(
        &self,
        context: &AppServerRpcContext,
        method: &str,
        params: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, JSONRPCErrorError> {
        let Some(handler) = self.handlers.get(method) else {
            return Err(method_not_found());
        };
        handler.handle(context, method, params).await
    }
}

fn is_catalyst_method(method: &str) -> bool {
    method
        .strip_prefix("catalyst/")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.contains('/'))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};

    use super::{CatalystRpcFuture, CatalystRpcHandler, CatalystRpcRouter};

    #[derive(Debug)]
    struct ContextAwareHandler;

    impl CatalystRpcHandler for ContextAwareHandler {
        fn methods(&self) -> &'static [&'static str] {
            &["catalyst/test/context"]
        }

        fn handle<'a>(
            &'a self,
            context: &'a AppServerRpcContext,
            _method: &'a str,
            _params: Option<serde_json::Value>,
        ) -> CatalystRpcFuture<'a> {
            Box::pin(async move {
                Ok(serde_json::json!({"transport": format!("{:?}", context.transport)}))
            })
        }
    }

    #[tokio::test]
    async fn router_passes_the_rpc_context_to_the_selected_handler() {
        let router = CatalystRpcRouter::new(
            vec![Arc::new(ContextAwareHandler)],
            &["catalyst/test/context"],
        )
        .unwrap();
        let context = AppServerRpcContext::new(AppServerRpcTransportContext::Stdio);

        let value = router
            .handle(&context, "catalyst/test/context", None)
            .await
            .unwrap();

        assert_eq!(value["transport"], "Stdio");
    }
}
