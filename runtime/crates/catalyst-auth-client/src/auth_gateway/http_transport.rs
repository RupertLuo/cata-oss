//! HTTP mechanics, fixed error mapping, URL policy and active-authority dispatch.
use super::CatalystAuthClient;
use super::better_auth_wire::{
    BetterAuthErrorCode, BetterAuthErrorResponse, BetterAuthRequestError,
};
use crate::ClientError;
use catalyst_auth_protocol::{AuthAuthority, ErrorResponse};
use reqwest::Method;
use secrecy::{ExposeSecret, SecretString};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::net::IpAddr;
use url::{Host, Url};

// Bound headers and response-body reads even with a caller-supplied default HTTP client.
const AUTH_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

const ACCESS_RUNTIME_PREFIX: &str = "api/catalyst/v1/runtime/";

impl CatalystAuthClient {
    pub(super) async fn send<B, R>(
        &self,
        method: Method,
        path: &str,
        body: &B,
        token: Option<&SecretString>,
    ) -> Result<R, ClientError>
    where
        B: Serialize + ?Sized,
        R: DeserializeOwned,
    {
        let url = self
            .base_url
            .join(path)
            .map_err(|_| ClientError::invalid_base_url())?;
        let mut request = self
            .http
            .request(method, url)
            .timeout(AUTH_REQUEST_TIMEOUT)
            .json(body);
        if let Some(token) = token {
            request = request.bearer_auth(token.expose_secret());
        }
        let response = request
            .send()
            .await
            .map_err(|_| ClientError::unavailable())?;
        if !response.status().is_success() {
            let error = response
                .json::<ErrorResponse>()
                .await
                .map_err(|_| ClientError::invalid_response())?;
            return Err(ClientError::remote(error.code));
        }
        response
            .json()
            .await
            .map_err(|_| ClientError::invalid_response())
    }

    pub(super) async fn send_runtime<B, R>(
        &self,
        method: Method,
        path: &str,
        body: &B,
    ) -> Result<R, ClientError>
    where
        B: Serialize + ?Sized,
        R: DeserializeOwned,
    {
        let session = self.store.load()?.ok_or_else(ClientError::auth_required)?;
        if session.authority() == AuthAuthority::Legacy {
            return self
                .send(method, path, body, Some(session.session_token()))
                .await;
        }
        let native = session
            .better_auth_session()
            .cloned()
            .ok_or_else(ClientError::invalid_session)?;
        let native = if native.access_token_expires_at
            <= chrono::Utc::now() + chrono::Duration::seconds(30)
        {
            self.refresh_v2_access_token().await?
        } else {
            native
        };
        self.send_better_auth(
            method,
            &format!("{ACCESS_RUNTIME_PREFIX}{path}"),
            body,
            Some(&native.access_token),
        )
        .await
    }

    pub(super) async fn send_better_auth<B, R>(
        &self,
        method: Method,
        path: &str,
        body: &B,
        token: Option<&SecretString>,
    ) -> Result<R, ClientError>
    where
        B: Serialize + ?Sized,
        R: DeserializeOwned,
    {
        self.send_better_auth_raw(method, path, body, token)
            .await
            .map_err(BetterAuthRequestError::into_client_error)?
            .json()
            .await
            .map_err(|_| ClientError::invalid_response())
    }

    pub(super) async fn send_better_auth_empty<B>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<(), ClientError>
    where
        B: Serialize + ?Sized,
    {
        let response = self
            .send_better_auth_raw(Method::POST, path, body, None)
            .await
            .map_err(BetterAuthRequestError::into_client_error)?;
        if response.status() == reqwest::StatusCode::NO_CONTENT {
            Ok(())
        } else {
            Err(ClientError::invalid_response())
        }
    }

    pub(super) async fn send_better_auth_raw<B>(
        &self,
        method: Method,
        path: &str,
        body: &B,
        token: Option<&SecretString>,
    ) -> Result<reqwest::Response, BetterAuthRequestError>
    where
        B: Serialize + ?Sized,
    {
        let url = self
            .better_auth_base_url
            .join(path)
            .map_err(|_| BetterAuthRequestError::InvalidResponse)?;
        let carries_json_body =
            method != Method::GET && method != Method::HEAD && method != Method::DELETE;
        let mut request = self
            .http
            .request(method, url)
            .timeout(AUTH_REQUEST_TIMEOUT)
            .header(
                reqwest::header::ORIGIN,
                self.better_auth_base_url.origin().ascii_serialization(),
            );
        if carries_json_body {
            request = request.json(body);
        }
        if let Some(token) = token {
            request = request.bearer_auth(token.expose_secret());
        }
        let response = request
            .send()
            .await
            .map_err(|_| BetterAuthRequestError::Unavailable)?;
        if !response.status().is_success() {
            let status = response.status();
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                return Err(BetterAuthRequestError::Remote(
                    catalyst_auth_protocol::AuthErrorCode::RateLimited,
                ));
            }
            if status.is_server_error() {
                return Err(BetterAuthRequestError::Unavailable);
            }
            let body = response
                .bytes()
                .await
                .map_err(|_| BetterAuthRequestError::InvalidResponse)?;
            if body.is_empty() && status == reqwest::StatusCode::UNAUTHORIZED {
                return Err(BetterAuthRequestError::Unauthorized);
            }
            let error: BetterAuthErrorResponse = serde_json::from_slice(&body)
                .map_err(|_| BetterAuthRequestError::InvalidResponse)?;
            return Err(match error.code {
                BetterAuthErrorCode::AuthRequired => BetterAuthRequestError::Unauthorized,
                code => BetterAuthRequestError::Remote(code.into()),
            });
        }
        Ok(response)
    }
}

pub(super) fn validate_base_url(url: &Url) -> Result<(), ClientError> {
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host().is_none()
    {
        return Err(ClientError::invalid_base_url());
    }
    if url.scheme() == "https" {
        return Ok(());
    }
    if url.scheme() != "http" {
        return Err(ClientError::invalid_base_url());
    }
    match url.host() {
        Some(Host::Ipv4(address)) if IpAddr::V4(address).is_loopback() => Ok(()),
        Some(Host::Ipv6(address)) if IpAddr::V6(address).is_loopback() => Ok(()),
        Some(Host::Domain(domain)) if domain.eq_ignore_ascii_case("localhost") => Ok(()),
        _ => Err(ClientError::invalid_base_url()),
    }
}

#[cfg(test)]
mod tests {
    use super::validate_base_url;
    use url::Url;

    #[test]
    fn base_url_policy_allows_https_and_local_http_only() {
        for value in [
            "https://auth.example.com/",
            "https://auth.example.com/prefix/",
            "http://127.0.0.1:3000/",
            "http://[::1]:3000/",
            "http://localhost:3000/",
        ] {
            assert!(
                validate_base_url(&Url::parse(value).unwrap()).is_ok(),
                "{value}"
            );
        }
        for value in [
            "http://auth.example.com/",
            "http://192.0.2.1/",
            "ftp://auth.example.com/",
            "file:///tmp/auth",
        ] {
            assert!(
                validate_base_url(&Url::parse(value).unwrap()).is_err(),
                "{value}"
            );
        }
    }

    #[test]
    fn base_url_policy_rejects_embedded_credentials_and_request_components() {
        for value in [
            "https://user@auth.example.com/",
            "https://user:password@auth.example.com/",
            "https://auth.example.com/?scope=account",
            "https://auth.example.com/#session",
        ] {
            assert!(validate_base_url(&Url::parse(value).unwrap()).is_err());
        }
    }
}
