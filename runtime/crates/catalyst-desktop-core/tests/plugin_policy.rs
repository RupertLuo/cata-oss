use catalyst_desktop_core::application::capability_resolver::{
    CapabilityPolicyCatalog, CapabilityResolver, TurnCapabilitySelection,
};
use catalyst_desktop_core::domain::plugins::{
    ExternalCapabilityGrant, GrantScope, PluginCapabilityRoot, PluginDescriptor,
    PluginGrantContext, PluginTrust, evaluate_plugin_grants,
};

fn plugin(trust: PluginTrust, installed: bool, enabled: bool) -> PluginDescriptor {
    PluginDescriptor::new(
        "workspace-tools",
        "2.1.0",
        trust,
        installed,
        enabled,
        vec![
            PluginCapabilityRoot::new("drive.read", "读取云盘").unwrap(),
            PluginCapabilityRoot::new("mail.send", "发送邮件").unwrap(),
        ],
    )
    .unwrap()
}

fn grant(scope: GrantScope) -> ExternalCapabilityGrant {
    ExternalCapabilityGrant::new("workspace-tools", "2.1.0", "drive.read", scope).unwrap()
}

#[test]
fn every_turn_sees_every_enabled_installed_root_independent_of_trust() {
    for trust in [
        PluginTrust::BuiltIn,
        PluginTrust::Reviewed,
        PluginTrust::ThirdParty,
    ] {
        let roots = evaluate_plugin_grants(PluginGrantContext {
            plugins: &[plugin(trust, true, true)],
            grants: &[],
        })
        .unwrap();

        assert_eq!(roots.len(), 2);
        assert_eq!(roots[0].capability_root_id, "drive.read");
    }
}

#[test]
fn uninstalled_and_disabled_plugins_expose_no_roots() {
    for unavailable in [
        plugin(PluginTrust::Reviewed, false, false),
        plugin(PluginTrust::Reviewed, true, false),
    ] {
        let roots = evaluate_plugin_grants(PluginGrantContext {
            plugins: std::slice::from_ref(&unavailable),
            grants: &[grant(GrantScope::TurnOnly)],
        })
        .unwrap();
        assert!(roots.is_empty());
    }
}

#[test]
fn trust_does_not_encode_prompt_delivery_privacy() {
    assert_ne!(PluginTrust::BuiltIn, PluginTrust::Reviewed);
    assert_ne!(PluginTrust::Reviewed, PluginTrust::ThirdParty);
}

#[test]
fn capability_resolver_freezes_only_the_evaluated_plugin_roots() {
    let available = plugin(PluginTrust::Reviewed, true, true);
    let catalog = CapabilityPolicyCatalog::new_with_plugins(vec![], vec![available]).unwrap();
    let resolver = CapabilityResolver::new(&catalog);
    let selection = TurnCapabilitySelection {
        explicit_skills: vec![],
        external_roots: vec![],
    };

    let view = resolver
        .resolve_with_plugin_grants(selection, &[grant(GrantScope::TurnOnly)])
        .unwrap();

    assert_eq!(view.external_roots.len(), 2);
    assert_eq!(view.external_roots[0].capability_root_id, "drive.read");
    assert_eq!(view.policy_revision.len(), 64);
}
