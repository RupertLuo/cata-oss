use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::domain::plugins::{
    ExternalCapabilityGrant, PluginDescriptor, PluginGrantContext, PluginPolicyDenial,
    evaluate_plugin_grants,
};
use crate::domain::turn_capabilities::{
    ExternalCapabilityRef, SkillReleaseRef, TurnCapabilityView,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TurnCapabilitySelection {
    pub explicit_skills: Vec<SkillReleaseRef>,
    pub external_roots: Vec<ExternalCapabilityRef>,
}

#[derive(Clone, Debug)]
pub struct CapabilityPolicyCatalog {
    skills: BTreeMap<String, SkillReleaseRef>,
    plugins: Vec<PluginDescriptor>,
}

impl CapabilityPolicyCatalog {
    pub fn new(skills: Vec<SkillReleaseRef>) -> Result<Self, CapabilityResolverError> {
        Self::new_with_plugins(skills, vec![])
    }

    pub fn new_with_plugins(
        skills: Vec<SkillReleaseRef>,
        plugins: Vec<PluginDescriptor>,
    ) -> Result<Self, CapabilityResolverError> {
        let mut skills_by_id = BTreeMap::new();
        for skill in skills {
            let id = skill.id.clone();
            if skills_by_id.insert(id.clone(), skill).is_some() {
                return Err(CapabilityResolverError::DuplicateSkillId(id));
            }
        }

        let mut plugin_ids = BTreeSet::new();
        for plugin in &plugins {
            if !plugin_ids.insert(plugin.id.clone()) {
                return Err(CapabilityResolverError::DuplicatePluginId(
                    plugin.id.clone(),
                ));
            }
        }

        Ok(Self {
            skills: skills_by_id,
            plugins,
        })
    }
}

#[derive(Debug)]
pub struct CapabilityResolver<'a> {
    catalog: &'a CapabilityPolicyCatalog,
}

impl<'a> CapabilityResolver<'a> {
    pub fn new(catalog: &'a CapabilityPolicyCatalog) -> Self {
        Self { catalog }
    }

    pub fn resolve(
        &self,
        selection: TurnCapabilitySelection,
    ) -> Result<TurnCapabilityView, CapabilityResolverError> {
        let allowed_skills = self.catalog.skills.values().cloned().collect::<Vec<_>>();
        let mut explicit_skills = BTreeSet::new();
        for skill in selection.explicit_skills {
            let Some(available) = self.catalog.skills.get(&skill.id) else {
                return Err(CapabilityResolverError::UnknownSkillRelease(skill));
            };
            if available != &skill {
                return Err(CapabilityResolverError::UnknownSkillRelease(skill));
            }
            explicit_skills.insert(skill);
        }

        let external_roots = selection
            .external_roots
            .into_iter()
            .collect::<BTreeSet<_>>();

        let mut view = TurnCapabilityView {
            allowed_skills,
            explicit_skills: explicit_skills.into_iter().collect(),
            external_roots: external_roots.into_iter().collect(),
            policy_revision: String::new(),
        };
        view.policy_revision = policy_revision(&view);
        Ok(view)
    }

    pub fn resolve_with_plugin_grants(
        &self,
        mut selection: TurnCapabilitySelection,
        grants: &[ExternalCapabilityGrant],
    ) -> Result<TurnCapabilityView, CapabilityResolverError> {
        if let Some(root) = selection.external_roots.first() {
            return Err(CapabilityResolverError::ExternalCapabilityGrantRequired(
                root.clone(),
            ));
        }
        let roots = evaluate_plugin_grants(PluginGrantContext {
            plugins: &self.catalog.plugins,
            grants,
        })
        .map_err(CapabilityResolverError::PluginDenied)?;
        selection.external_roots.clear();
        let mut view = self.resolve(selection)?;
        view.external_roots = roots;
        view.policy_revision = policy_revision(&view);
        Ok(view)
    }
}

#[derive(Serialize)]
struct RevisionInput<'a> {
    allowed_skills: &'a [SkillReleaseRef],
    explicit_skills: &'a [SkillReleaseRef],
    external_roots: &'a [ExternalCapabilityRef],
}

fn policy_revision(view: &TurnCapabilityView) -> String {
    let canonical = serde_json::to_vec(&RevisionInput {
        allowed_skills: &view.allowed_skills,
        explicit_skills: &view.explicit_skills,
        external_roots: &view.external_roots,
    })
    .expect("turn capability revision input is serializable");
    Sha256::digest(canonical)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum CapabilityResolverError {
    #[error("duplicate Skill id `{0}`")]
    DuplicateSkillId(String),
    #[error("duplicate Plugin id `{0}`")]
    DuplicatePluginId(String),
    #[error("unknown Skill release `{0:?}`")]
    UnknownSkillRelease(SkillReleaseRef),
    #[error("external capability `{0:?}` requires an approved explicit grant")]
    ExternalCapabilityGrantRequired(ExternalCapabilityRef),
    #[error("Plugin capability denied: {0}")]
    PluginDenied(PluginPolicyDenial),
}
