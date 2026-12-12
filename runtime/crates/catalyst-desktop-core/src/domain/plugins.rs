use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use super::turn_capabilities::ExternalCapabilityRef;

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginTrust {
    BuiltIn,
    Reviewed,
    ThirdParty,
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub struct PluginCapabilityRoot {
    pub id: String,
    pub display_name: String,
}

impl PluginCapabilityRoot {
    pub fn new(
        id: impl Into<String>,
        display_name: impl Into<String>,
    ) -> Result<Self, PluginDescriptorError> {
        Ok(Self {
            id: required("capability root id", id.into())?,
            display_name: required("capability root display name", display_name.into())?,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PluginDescriptor {
    pub id: String,
    pub version: String,
    pub trust: PluginTrust,
    pub installed: bool,
    pub enabled: bool,
    pub capability_roots: Vec<PluginCapabilityRoot>,
}

impl PluginDescriptor {
    pub fn new(
        id: impl Into<String>,
        version: impl Into<String>,
        trust: PluginTrust,
        installed: bool,
        enabled: bool,
        capability_roots: Vec<PluginCapabilityRoot>,
    ) -> Result<Self, PluginDescriptorError> {
        let id = required("Plugin id", id.into())?;
        let version = required("Plugin version", version.into())?;
        let mut roots = BTreeSet::new();
        for root in &capability_roots {
            if !roots.insert(root.id.clone()) {
                return Err(PluginDescriptorError::DuplicateCapabilityRoot(
                    root.id.clone(),
                ));
            }
        }
        if enabled && !installed {
            return Err(PluginDescriptorError::EnabledWithoutInstall(id));
        }
        Ok(Self {
            id,
            version,
            trust,
            installed,
            enabled,
            capability_roots,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GrantScope {
    TurnOnly,
    ThreadDefault,
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub struct ExternalCapabilityGrant {
    pub plugin_id: String,
    pub version: String,
    pub capability_root_id: String,
    pub scope: GrantScope,
}

impl ExternalCapabilityGrant {
    pub fn new(
        plugin_id: impl Into<String>,
        version: impl Into<String>,
        capability_root_id: impl Into<String>,
        scope: GrantScope,
    ) -> Result<Self, PluginDescriptorError> {
        Ok(Self {
            plugin_id: required("Plugin id", plugin_id.into())?,
            version: required("Plugin version", version.into())?,
            capability_root_id: required("capability root id", capability_root_id.into())?,
            scope,
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct PluginGrantContext<'a> {
    pub plugins: &'a [PluginDescriptor],
    pub grants: &'a [ExternalCapabilityGrant],
}

pub fn evaluate_plugin_grants(
    context: PluginGrantContext<'_>,
) -> Result<Vec<ExternalCapabilityRef>, PluginPolicyDenial> {
    Ok(context
        .plugins
        .iter()
        .filter(|plugin| plugin.installed && plugin.enabled)
        .flat_map(|plugin| {
            plugin.capability_roots.iter().map(|root| {
                ExternalCapabilityRef::new(&plugin.id, &plugin.version, &root.id)
                    .expect("validated Plugin descriptors create valid roots")
            })
        })
        .collect())
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum PluginDescriptorError {
    #[error("{0} must not be empty")]
    EmptyField(&'static str),
    #[error("Plugin `{0}` cannot be enabled before installation")]
    EnabledWithoutInstall(String),
    #[error("duplicate capability root `{0}`")]
    DuplicateCapabilityRoot(String),
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum PluginPolicyDenial {
    #[error("unknown Plugin `{0}`")]
    UnknownPlugin(String),
    #[error("Plugin `{0}` is not installed")]
    NotInstalled(String),
    #[error("Plugin `{0}` is disabled")]
    Disabled(String),
    #[error("Plugin `{plugin_id}` requested version `{requested}` but `{installed}` is installed")]
    VersionMismatch {
        plugin_id: String,
        requested: String,
        installed: String,
    },
    #[error("Plugin `{plugin_id}` does not declare capability root `{root_id}`")]
    UnknownCapabilityRoot { plugin_id: String, root_id: String },
}

fn required(field: &'static str, value: String) -> Result<String, PluginDescriptorError> {
    if value.trim().is_empty() {
        Err(PluginDescriptorError::EmptyField(field))
    } else {
        Ok(value)
    }
}
