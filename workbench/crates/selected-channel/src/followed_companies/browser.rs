use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

pub const QCC_BROWSER_SESSION: &str = "followed-companies-qcc";
pub const QCC_BROWSER_SURFACE: &str = "user-browser";
pub const QCC_BROWSER_WINDOW_MODE: &str = "background";

pub type BrowserFuture<T> =
    Pin<Box<dyn Future<Output = Result<T, BrowserCommandError>> + Send + 'static>>;

pub trait BrowserCommandPort: Send + Sync {
    fn execute(&self, command: BrowserCommand) -> BrowserFuture<BrowserCommandResult>;
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserCommandScope {
    pub service_instance_id: String,
    pub account_epoch: u64,
    pub owner_namespace_id: String,
}

impl BrowserCommandScope {
    pub fn new(
        service_instance_id: impl Into<String>,
        account_epoch: u64,
        owner_namespace_id: impl Into<String>,
    ) -> Option<Self> {
        let scope = Self {
            service_instance_id: service_instance_id.into(),
            account_epoch,
            owner_namespace_id: owner_namespace_id.into(),
        };
        (!scope.service_instance_id.is_empty()
            && scope.service_instance_id.len() <= 128
            && !scope.service_instance_id.contains('\0')
            && scope.account_epoch > 0
            && !scope.owner_namespace_id.is_empty()
            && scope.owner_namespace_id.len() <= 128
            && scope
                .owner_namespace_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')))
        .then_some(scope)
    }
}

#[derive(Clone, Default)]
pub struct BrowserCommandGuard(Arc<Mutex<bool>>);

impl BrowserCommandGuard {
    pub fn cancel(&self) {
        *self.0.lock().unwrap_or_else(|error| error.into_inner()) = true;
    }

    pub fn cancelled(&self) -> bool {
        *self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn poll_command<T>(
        &self,
        started: &mut bool,
        future: Pin<&mut (dyn Future<Output = T> + Send + 'static)>,
        context: &mut Context<'_>,
    ) -> Poll<Option<T>> {
        if *started {
            return future.poll(context).map(Some);
        }
        let cancelled = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if *cancelled {
            return Poll::Ready(None);
        }
        *started = true;
        future.poll(context).map(Some)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum BrowserCommandAction {
    Navigate { url: String },
    Exec { code: String },
    CloseWindow,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct BrowserCommand {
    pub id: String,
    #[serde(flatten)]
    pub action: BrowserCommandAction,
    session: &'static str,
    surface: &'static str,
    #[serde(rename = "windowMode")]
    window_mode: &'static str,
    #[serde(rename = "browserScope", skip_serializing_if = "Option::is_none")]
    browser_scope: Option<BrowserCommandScope>,
}

impl BrowserCommand {
    pub fn navigate(id: impl Into<String>, url: impl Into<String>) -> Self {
        Self::new(id, BrowserCommandAction::Navigate { url: url.into() })
    }

    pub fn exec(id: impl Into<String>, code: impl Into<String>) -> Self {
        Self::new(id, BrowserCommandAction::Exec { code: code.into() })
    }

    pub fn close_window(id: impl Into<String>) -> Self {
        Self::new(id, BrowserCommandAction::CloseWindow)
    }

    fn new(id: impl Into<String>, action: BrowserCommandAction) -> Self {
        Self {
            id: id.into(),
            action,
            session: QCC_BROWSER_SESSION,
            surface: QCC_BROWSER_SURFACE,
            window_mode: QCC_BROWSER_WINDOW_MODE,
            browser_scope: None,
        }
    }

    pub fn bind_scope(&mut self, scope: BrowserCommandScope) {
        self.browser_scope = Some(scope);
    }

    pub fn browser_scope(&self) -> Option<&BrowserCommandScope> {
        self.browser_scope.as_ref()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct BrowserCommandResult {
    pub id: String,
    pub page: Option<String>,
    pub session: String,
    pub surface: String,
    pub window_mode: Option<String>,
    pub data: Value,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserCommandEnvelope {
    pub id: String,
    pub ok: bool,
    pub error: Option<String>,
    pub page: Option<String>,
    pub session: Option<String>,
    pub surface: Option<String>,
    pub window_mode: Option<String>,
    #[serde(rename = "browserScope")]
    pub browser_scope: Option<BrowserCommandScope>,
    pub data: Option<Value>,
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum BrowserCommandError {
    #[error("browser command input is invalid")]
    InvalidInput,
    #[error("browser command transport failed")]
    Transport,
    #[error("browser command timed out")]
    Timeout,
    #[error("browser command was rejected")]
    Rejected,
    #[error("browser command failed")]
    BrowserFailure,
    #[error("browser command response is invalid")]
    InvalidResponse,
    #[error("browser command response is too large")]
    ResponseTooLarge,
}
