use super::{ExternalCapabilitySelection, TurnSubmissionError};
use catalyst_desktop_core::domain::plugins::{
    ExternalCapabilityGrant, GrantScope, PluginDescriptor, PluginGrantContext,
    evaluate_plugin_grants,
};

pub(super) fn turn_only_plugin_grants(
    roots: &[ExternalCapabilitySelection],
) -> Result<Vec<ExternalCapabilityGrant>, TurnSubmissionError> {
    roots
        .iter()
        .map(|root| {
            ExternalCapabilityGrant::new(
                &root.plugin_id,
                &root.version,
                &root.capability_root_id,
                GrantScope::TurnOnly,
            )
            .map_err(|_| TurnSubmissionError::PluginGrantFreeze)
        })
        .collect()
}

pub(super) fn evaluated_plugin_grants(
    plugins: &[PluginDescriptor],
    grants: &[ExternalCapabilityGrant],
) -> Result<Vec<ExternalCapabilityGrant>, TurnSubmissionError> {
    let roots = evaluate_plugin_grants(PluginGrantContext { plugins, grants })
        .map_err(|_| TurnSubmissionError::PluginGrantFreeze)?;
    roots
        .into_iter()
        .map(|root| {
            grants
                .iter()
                .rev()
                .find(|grant| {
                    grant.plugin_id == root.plugin_id
                        && grant.version == root.version
                        && grant.capability_root_id == root.capability_root_id
                })
                .cloned()
                .map(Ok)
                .unwrap_or_else(|| {
                    ExternalCapabilityGrant::new(
                        root.plugin_id,
                        root.version,
                        root.capability_root_id,
                        GrantScope::TurnOnly,
                    )
                    .map_err(|_| TurnSubmissionError::PluginGrantFreeze)
                })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::turns::ExternalCapabilitySelection as ExternalCapabilitySnapshot;
    use catalyst_desktop_core::domain::plugins::{
        GrantScope, PluginCapabilityRoot, PluginDescriptor, PluginTrust,
    };

    #[test]
    fn accepted_turn_metadata_freezes_exact_plugin_roots_without_bodies() {
        let grants = turn_only_plugin_grants(&[ExternalCapabilitySnapshot {
            plugin_id: "drive".into(),
            version: "1.2.3".into(),
            capability_root_id: "drive.read".into(),
        }])
        .unwrap();

        assert_eq!(grants[0].scope, GrantScope::TurnOnly);
        assert_eq!(grants[0].plugin_id, "drive");
        assert_eq!(grants[0].capability_root_id, "drive.read");
        assert!(!format!("{grants:?}").contains("prompt"));
    }
    #[test]
    fn accepted_run_freezes_installed_plugin_roots() {
        let plugin = PluginDescriptor::new(
            "drive",
            "1.2.3",
            PluginTrust::Reviewed,
            true,
            true,
            vec![PluginCapabilityRoot::new("drive", "Drive").unwrap()],
        )
        .unwrap();

        let default = evaluated_plugin_grants(std::slice::from_ref(&plugin), &[]).unwrap();
        assert_eq!(default.len(), 1);
        assert_eq!(default[0].plugin_id, "drive");
    }
}
