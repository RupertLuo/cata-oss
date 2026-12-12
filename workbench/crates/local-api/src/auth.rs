use std::collections::BTreeSet;
use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use http::HeaderMap;
use subtle::ConstantTimeEq;
use thiserror::Error;

#[derive(Clone)]
pub struct CapabilityToken([u8; 32]);

impl CapabilityToken {
    pub fn generate() -> Result<Self, getrandom::Error> {
        let mut bytes = [0_u8; 32];
        getrandom::fill(&mut bytes)?;
        Ok(Self(bytes))
    }

    pub fn bootstrap_secret(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.0)
    }

    fn matches(&self, candidate: &str) -> bool {
        let Ok(decoded) = URL_SAFE_NO_PAD.decode(candidate) else {
            return false;
        };
        decoded.len() == self.0.len() && bool::from(self.0.as_slice().ct_eq(decoded.as_slice()))
    }
}

impl fmt::Debug for CapabilityToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("CapabilityToken([REDACTED])")
    }
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum AuthFailure {
    #[error("request capability is invalid")]
    Unauthorized,
    #[error("request origin is not allowed")]
    OriginDenied,
}

#[derive(Clone, Debug)]
pub struct RequestAuthenticator {
    token: CapabilityToken,
    origins: BTreeSet<String>,
}

impl RequestAuthenticator {
    pub fn new<I, S>(token: CapabilityToken, origins: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            token,
            origins: origins.into_iter().map(Into::into).collect(),
        }
    }

    pub fn authorize_http(&self, headers: &HeaderMap) -> Result<(), AuthFailure> {
        self.authorize_origin(headers)?;
        let bearer = headers
            .get(http::header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .ok_or(AuthFailure::Unauthorized)?;
        self.authorize_secret(bearer)
    }

    pub fn authorize_origin_only(&self, headers: &HeaderMap) -> Result<(), AuthFailure> {
        self.authorize_origin(headers)
    }

    pub fn authorize_desktop_host(
        &self,
        headers: &HeaderMap,
        header_name: &str,
    ) -> Result<(), AuthFailure> {
        let secret = headers
            .get(header_name)
            .and_then(|value| value.to_str().ok())
            .ok_or(AuthFailure::Unauthorized)?;
        self.authorize_secret(secret)
    }

    pub fn authorize_websocket(&self, headers: &HeaderMap) -> Result<(), AuthFailure> {
        self.authorize_origin(headers)?;
        if let Some(bearer) = headers
            .get(http::header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
        {
            return self.authorize_secret(bearer);
        }
        let secret = headers
            .get(http::header::SEC_WEBSOCKET_PROTOCOL)
            .and_then(|value| value.to_str().ok())
            .into_iter()
            .flat_map(|value| value.split(','))
            .map(str::trim)
            .find_map(|value| value.strip_prefix("catalyst-auth."))
            .ok_or(AuthFailure::Unauthorized)?;
        self.authorize_secret(secret)
    }

    fn authorize_origin(&self, headers: &HeaderMap) -> Result<(), AuthFailure> {
        let Some(origin) = headers
            .get(http::header::ORIGIN)
            .and_then(|value| value.to_str().ok())
        else {
            // Chromium omits Origin for GET requests issued by a file:// renderer.
            // Treat that as the opaque `null` origin only when the desktop host
            // explicitly opted into it; capability authentication still follows.
            return if self.origins.contains("null") {
                Ok(())
            } else {
                Err(AuthFailure::OriginDenied)
            };
        };
        if origin == "file://" && self.origins.contains("null") {
            return Ok(());
        }
        if !self.origins.contains(origin) {
            return Err(AuthFailure::OriginDenied);
        }
        Ok(())
    }

    fn authorize_secret(&self, secret: &str) -> Result<(), AuthFailure> {
        if self.token.matches(secret) {
            Ok(())
        } else {
            Err(AuthFailure::Unauthorized)
        }
    }
}
