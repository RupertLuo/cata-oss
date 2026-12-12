//! HTTP clients with optional Catalyst-specific proxy overrides.
//!
//! `reqwest` owns the default route selection, including environment and Windows system-proxy
//! discovery. A supported Catalyst-specific proxy URL overrides that ambient configuration for the
//! one client that requested it.

const PROXY_SCHEMES: &[&str] = &["http://", "https://", "socks5://", "socks5h://"];

/// The proxy `variable` asks for, if it names one.
pub fn proxy_from_env(variable: &str) -> Option<String> {
    std::env::var(variable)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| PROXY_SCHEMES.iter().any(|scheme| value.starts_with(scheme)))
}

/// Build a normally routed client with an optional dedicated proxy override.
pub fn build_client(proxy_variable: &str, service: &str) -> reqwest::Client {
    let mut builder =
        reqwest::Client::builder().default_headers(codex_login::default_client::default_headers());
    if let Some(proxy) =
        proxy_from_env(proxy_variable).and_then(|url| reqwest::Proxy::all(url).ok())
    {
        builder = builder.proxy(proxy);
    }
    codex_client::build_reqwest_client_with_custom_ca(builder).unwrap_or_else(|error| {
        tracing::warn!(error = %error, service, "falling back to a default client");
        codex_login::default_client::build_reqwest_client()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::Mutex;

    const TEST_PROXY_ENV: &str = "CATALYST_HTTP_CLIENT_TEST_PROXY";
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    struct EnvVarRestore {
        variable: &'static str,
        previous: Option<OsString>,
    }

    impl Drop for EnvVarRestore {
        fn drop(&mut self) {
            // Environment mutation is process-global and therefore serialized by `ENV_LOCK`.
            unsafe {
                match &self.previous {
                    Some(value) => std::env::set_var(self.variable, value),
                    None => std::env::remove_var(self.variable),
                }
            }
        }
    }

    fn with_proxy_env(value: Option<&str>, test: impl FnOnce()) {
        let _lock = ENV_LOCK.lock().unwrap();
        let _restore = EnvVarRestore {
            variable: TEST_PROXY_ENV,
            previous: std::env::var_os(TEST_PROXY_ENV),
        };
        unsafe {
            match value {
                Some(value) => std::env::set_var(TEST_PROXY_ENV, value),
                None => std::env::remove_var(TEST_PROXY_ENV),
            }
        }
        test();
    }

    #[test]
    fn proxy_from_env_returns_a_supported_proxy_url() {
        with_proxy_env(Some("  socks5h://127.0.0.1:7897  "), || {
            assert_eq!(
                proxy_from_env(TEST_PROXY_ENV),
                Some("socks5h://127.0.0.1:7897".to_string())
            );
        });
    }

    #[test]
    fn proxy_from_env_ignores_an_invalid_proxy_value() {
        with_proxy_env(Some("system"), || {
            assert_eq!(proxy_from_env(TEST_PROXY_ENV), None);
        });
    }

    #[test]
    fn proxy_from_env_ignores_an_unset_variable() {
        with_proxy_env(None, || {
            assert_eq!(proxy_from_env(TEST_PROXY_ENV), None);
        });
    }
}
