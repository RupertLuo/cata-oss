mod accumulator;
mod catalog;
mod event;

pub use accumulator::ModelUsageAccumulator;
pub use catalog::CanonicalModelCatalog;
pub use event::{
    ModelUsageAccountingStats, ModelUsageEventDraft, ModelUsageIdentity, TokenUsageCounters,
    TokenUsageObservation, TurnShape, UsageClientPlatform, generate_installation_id,
};

pub(crate) fn current_process_accumulator() -> ModelUsageAccumulator {
    match generate_installation_id() {
        Ok(installation_id) => current_process_accumulator_with_installation(installation_id),
        Err(_) => ModelUsageAccumulator::disabled(),
    }
}

pub(crate) fn current_process_accumulator_with_installation(
    installation_id: String,
) -> ModelUsageAccumulator {
    match current_platform() {
        Some(client_platform) => ModelUsageAccumulator::new(ModelUsageIdentity {
            installation_id,
            client_platform,
            desktop_version: reported_desktop_version(),
        }),
        None => ModelUsageAccumulator::disabled(),
    }
}

fn reported_desktop_version() -> String {
    resolve_desktop_version(std::env::var("CATALYST_DESKTOP_VERSION").ok())
}

fn resolve_desktop_version(configured: Option<String>) -> String {
    configured
        .map(|value| value.trim().to_owned())
        .filter(|value| semver::Version::parse(value).is_ok())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string())
}

fn current_platform() -> Option<UsageClientPlatform> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return Some(UsageClientPlatform::WindowsX64);
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return Some(UsageClientPlatform::MacosArm64);
    #[allow(unreachable_code)]
    None
}

#[cfg(test)]
mod reported_version_tests {
    use super::resolve_desktop_version;

    const CRATE_VERSION: &str = env!("CARGO_PKG_VERSION");

    #[test]
    fn reports_the_desktop_version_the_app_supplies() {
        assert_eq!(resolve_desktop_version(Some("0.1.26".to_owned())), "0.1.26");
        assert_ne!(
            resolve_desktop_version(Some("0.1.26".to_owned())),
            CRATE_VERSION
        );
    }

    #[test]
    fn trims_surrounding_space() {
        assert_eq!(
            resolve_desktop_version(Some("  0.1.27  ".to_owned())),
            "0.1.27"
        );
    }

    #[test]
    fn falls_back_when_the_supplied_version_is_unusable() {
        assert_eq!(
            resolve_desktop_version(Some("not-a-version".to_owned())),
            CRATE_VERSION
        );
        assert_eq!(resolve_desktop_version(Some(String::new())), CRATE_VERSION);
        assert_eq!(resolve_desktop_version(None), CRATE_VERSION);
    }
}
