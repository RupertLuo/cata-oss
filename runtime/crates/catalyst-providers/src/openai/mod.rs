pub mod policy;
pub mod validator;

pub const POLICY_ID: &str = "openai-responses";

/// Optional explicit proxy override for this provider. Normal system routing applies unless this
/// contains a supported proxy URL.
pub const PROXY_ENV: &str = "CATALYST_OPENAI_PROXY";

/// The proxy this provider should use, if any.
pub fn proxy_url() -> Option<String> {
    crate::http_client::proxy_from_env(PROXY_ENV)
}

/// Build a normally routed HTTP client with an optional provider-specific proxy override.
pub fn build_http_client() -> reqwest::Client {
    crate::http_client::build_client(PROXY_ENV, "model")
}
