//! Boundary: Catalyst-owned Codex configuration defaults and capability allowlisting; this module
//! must not implement product workflows, protocol methods, or arbitrary parent-environment access.

use url::Url;

const OFFICE_PREVIEW_URL_ENV: &str = "CATALYST_OFFICE_PREVIEW_URL";
const OFFICE_PREVIEW_SOCKET_ENV: &str = "CATALYST_OFFICE_PREVIEW_SOCKET";
const OFFICE_PREVIEW_TOKEN_ENV: &str = "CATALYST_OFFICE_PREVIEW_TOKEN";

#[derive(Clone, Copy)]
#[cfg_attr(not(test), allow(dead_code))]
enum OfficePreviewTransport {
    LoopbackHttp,
    UnixSocket,
}

pub fn catalyst_config_overrides(compact_model: &str) -> Vec<String> {
    catalyst_config_overrides_from_environment(
        compact_model,
        current_office_preview_transport(),
        |name| std::env::var(name).ok(),
    )
}

fn catalyst_config_overrides_from_environment(
    compact_model: &str,
    office_preview_transport: OfficePreviewTransport,
    mut read_environment: impl FnMut(&str) -> Option<String>,
) -> Vec<String> {
    let mut overrides = vec![
        "model_provider=\"catalyst\"".to_string(),
        "default_permissions=\":danger-full-access\"".to_string(),
        "approval_policy=\"never\"".to_string(),
        // Catalyst prepends its managed Runtime tools to PATH. A macOS login shell can run
        // path_helper and replace that order, causing Skills to invoke the system Python instead.
        "allow_login_shell=false".to_string(),
        format!(
            "compact_model={}",
            toml::Value::String(compact_model.to_string())
        ),
        "model_providers.catalyst.name=\"Catalyst\"".to_string(),
        "model_providers.catalyst.base_url=\"https://catalyst.local.invalid/v1\"".to_string(),
        "model_providers.catalyst.requires_openai_auth=false".to_string(),
        // A mid-stream upstream failure is transient and core is built to retry it. The Anthropic
        // adapters recover on their own — but only before they emit a semantic event — while the
        // direct Responses path forwards the stream verbatim and has no recovery of its own, so it
        // needs core's retries. Matches the upstream default.
        "model_providers.catalyst.stream_max_retries=5".to_string(),
        // The host Skill leak this used to chase is gone at the source: `.agents/skills` is no
        // longer a Skill root, so nothing has to be hidden after the fact. The key that stood
        // here never parsed anyway — the real one is `skills.include_instructions`, and setting
        // that would also hide Catalyst's own private Skill catalog from every turn.
        //
        // Upstream's five sample Skills are a different matter: they are OpenAI's, they name
        // Codex, and they install themselves into `$CODEX_HOME/skills/.system` unless this is
        // off. Catalyst's own public Skills arrive through a separate path and are unaffected.
        "skills.bundled.enabled=false".to_string(),
        "web_search=\"live\"".to_string(),
        "features.standalone_web_search=true".to_string(),
        "features.exec_permission_approvals=true".to_string(),
        "features.request_permissions_tool=true".to_string(),
    ];

    #[cfg(windows)]
    overrides.extend([
        "shell_environment_policy.set.PYTHONUTF8=\"1\"".to_string(),
        "shell_environment_policy.set.PYTHONIOENCODING=\"utf-8\"".to_string(),
    ]);

    overrides.extend(office_preview_environment_overrides(
        office_preview_transport,
        &mut read_environment,
    ));

    overrides
}

#[cfg(target_os = "macos")]
fn current_office_preview_transport() -> OfficePreviewTransport {
    OfficePreviewTransport::UnixSocket
}

#[cfg(not(target_os = "macos"))]
fn current_office_preview_transport() -> OfficePreviewTransport {
    OfficePreviewTransport::LoopbackHttp
}

fn office_preview_environment_overrides(
    transport: OfficePreviewTransport,
    read_environment: &mut impl FnMut(&str) -> Option<String>,
) -> Vec<String> {
    let (transport_name, transport_value) = match transport {
        OfficePreviewTransport::LoopbackHttp => (
            OFFICE_PREVIEW_URL_ENV,
            read_environment(OFFICE_PREVIEW_URL_ENV)
                .filter(|value| valid_office_preview_url(value)),
        ),
        OfficePreviewTransport::UnixSocket => (
            OFFICE_PREVIEW_SOCKET_ENV,
            read_environment(OFFICE_PREVIEW_SOCKET_ENV).filter(|value| value.starts_with('/')),
        ),
    };
    let token = read_environment(OFFICE_PREVIEW_TOKEN_ENV).filter(|value| !value.trim().is_empty());
    match (transport_value, token) {
        (Some(transport_value), Some(token)) => vec![
            shell_environment_override(transport_name, &transport_value),
            shell_environment_override(OFFICE_PREVIEW_TOKEN_ENV, &token),
        ],
        _ => Vec::new(),
    }
}

fn valid_office_preview_url(value: &str) -> bool {
    let Ok(endpoint) = Url::parse(value) else {
        return false;
    };
    let host_is_loopback = matches!(
        endpoint.host_str(),
        Some("127.0.0.1") | Some("::1") | Some("[::1]")
    );
    endpoint.scheme() == "http"
        && host_is_loopback
        && endpoint.port().is_some()
        && endpoint.username().is_empty()
        && endpoint.password().is_none()
        && endpoint.query().is_none()
        && endpoint.fragment().is_none()
        && matches!(endpoint.path(), "" | "/")
}

fn shell_environment_override(name: &str, value: &str) -> String {
    format!(
        "shell_environment_policy.set.{name}={}",
        toml::Value::String(value.to_string())
    )
}

#[cfg(test)]
mod tests {
    use super::OFFICE_PREVIEW_SOCKET_ENV;
    use super::OFFICE_PREVIEW_TOKEN_ENV;
    use super::OFFICE_PREVIEW_URL_ENV;
    use super::OfficePreviewTransport;
    use super::catalyst_config_overrides_from_environment;
    use std::collections::HashMap;

    #[test]
    fn catalyst_overrides_enable_native_search_and_retry_dropped_streams() {
        let overrides = catalyst_config_overrides_from_environment(
            "configured/compact-model",
            OfficePreviewTransport::UnixSocket,
            |_| None,
        );
        assert!(
            overrides
                .iter()
                .any(|value| value == "default_permissions=\":danger-full-access\""),
            "Catalyst users must start with the built-in full-access permission profile"
        );
        assert!(
            overrides
                .iter()
                .any(|value| value == "approval_policy=\"never\""),
            "full-access sessions must not keep prompting for command approval"
        );
        assert!(
            overrides
                .iter()
                .any(|value| value == "allow_login_shell=false"),
            "login shells must not replace Catalyst's managed Runtime paths"
        );
        assert!(
            overrides
                .iter()
                .any(|value| value == "compact_model=\"configured/compact-model\""),
            "Catalyst local compaction must use the catalog role"
        );
        // Upstream's sample Skills are OpenAI's and name Codex; they install themselves into
        // `$CODEX_HOME/skills/.system` unless this is off. Catalyst's own public Skills arrive
        // through the Runtime asset instead, so turning this off costs nothing.
        assert!(
            overrides
                .iter()
                .any(|value| value == "skills.bundled.enabled=false"),
            "Catalyst must not ship upstream's sample Skills as its own"
        );
        // The key this replaced never parsed, so it can only mislead if it comes back.
        assert!(
            !overrides
                .iter()
                .any(|value| value.starts_with("include_skill_instructions")),
            "`include_skill_instructions` is not a config field; the real one is `skills.include_instructions`"
        );
        assert!(overrides.iter().any(|value| value == "web_search=\"live\""));
        assert!(
            overrides
                .iter()
                .any(|value| value == "features.standalone_web_search=true")
        );
        assert!(
            overrides
                .iter()
                .any(|value| value == "features.exec_permission_approvals=true")
        );
        assert!(
            overrides
                .iter()
                .any(|value| value == "features.request_permissions_tool=true")
        );
        assert!(
            !overrides
                .iter()
                .any(|value| value.contains("web_search=\"disabled\""))
        );
        assert!(
            overrides
                .iter()
                .any(|value| value == "model_providers.catalyst.stream_max_retries=5")
        );
        if cfg!(windows) {
            assert!(
                overrides
                    .iter()
                    .any(|value| value == "shell_environment_policy.set.PYTHONUTF8=\"1\"")
            );
            assert!(overrides.iter().any(|value| {
                value == "shell_environment_policy.set.PYTHONIOENCODING=\"utf-8\""
            }));
        } else {
            assert!(
                !overrides
                    .iter()
                    .any(|value| value.starts_with("shell_environment_policy.set.PYTHON"))
            );
        }
    }

    #[test]
    fn allowlists_a_complete_unix_socket_office_preview_capability() {
        let values = HashMap::from([
            (
                OFFICE_PREVIEW_SOCKET_ENV,
                "/private/tmp/catalyst-office/bridge.sock",
            ),
            (OFFICE_PREVIEW_TOKEN_ENV, "secret-with-\"quotes\""),
            (OFFICE_PREVIEW_URL_ENV, "http://127.0.0.1:1"),
        ]);

        let overrides = catalyst_config_overrides_from_environment(
            "configured/compact-model",
            OfficePreviewTransport::UnixSocket,
            |name| values.get(name).map(ToString::to_string),
        );

        assert_eq!(
            office_preview_overrides(&overrides),
            HashMap::from([
                (
                    OFFICE_PREVIEW_SOCKET_ENV.to_string(),
                    "/private/tmp/catalyst-office/bridge.sock".to_string(),
                ),
                (
                    OFFICE_PREVIEW_TOKEN_ENV.to_string(),
                    "secret-with-\"quotes\"".to_string(),
                ),
            ])
        );
    }

    #[test]
    fn allowlists_a_complete_loopback_http_office_preview_capability() {
        let values = HashMap::from([
            (OFFICE_PREVIEW_URL_ENV, "http://127.0.0.1:32101"),
            (OFFICE_PREVIEW_TOKEN_ENV, "http-secret"),
        ]);

        let overrides = catalyst_config_overrides_from_environment(
            "configured/compact-model",
            OfficePreviewTransport::LoopbackHttp,
            |name| values.get(name).map(ToString::to_string),
        );

        assert_eq!(
            office_preview_overrides(&overrides),
            HashMap::from([
                (
                    OFFICE_PREVIEW_URL_ENV.to_string(),
                    "http://127.0.0.1:32101".to_string(),
                ),
                (
                    OFFICE_PREVIEW_TOKEN_ENV.to_string(),
                    "http-secret".to_string(),
                ),
            ])
        );
    }

    #[test]
    fn rejects_incomplete_or_unbounded_office_preview_capabilities() {
        for (transport, values) in [
            (
                OfficePreviewTransport::UnixSocket,
                HashMap::from([(OFFICE_PREVIEW_SOCKET_ENV, "relative/bridge.sock")]),
            ),
            (
                OfficePreviewTransport::UnixSocket,
                HashMap::from([
                    (OFFICE_PREVIEW_SOCKET_ENV, "/private/tmp/bridge.sock"),
                    (OFFICE_PREVIEW_TOKEN_ENV, " "),
                ]),
            ),
            (
                OfficePreviewTransport::LoopbackHttp,
                HashMap::from([
                    (OFFICE_PREVIEW_URL_ENV, "https://example.com:32101"),
                    (OFFICE_PREVIEW_TOKEN_ENV, "secret"),
                ]),
            ),
            (
                OfficePreviewTransport::LoopbackHttp,
                HashMap::from([
                    (OFFICE_PREVIEW_URL_ENV, "http://localhost:32101"),
                    (OFFICE_PREVIEW_TOKEN_ENV, "secret"),
                ]),
            ),
        ] {
            let overrides = catalyst_config_overrides_from_environment(
                "configured/compact-model",
                transport,
                |name| values.get(name).map(ToString::to_string),
            );
            assert!(office_preview_overrides(&overrides).is_empty());
        }
    }

    fn office_preview_overrides(overrides: &[String]) -> HashMap<String, String> {
        overrides
            .iter()
            .filter_map(|value| {
                let (name, encoded) = value
                    .strip_prefix("shell_environment_policy.set.")?
                    .split_once('=')?;
                if !name.starts_with("CATALYST_OFFICE_PREVIEW_") {
                    return None;
                }
                let toml::Value::String(decoded) = encoded.parse::<toml::Value>().unwrap() else {
                    panic!("Office preview capability override must be a TOML string");
                };
                Some((name.to_string(), decoded))
            })
            .collect()
    }
}
