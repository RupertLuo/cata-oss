use crate::application::skills::ports::*;
use catalyst_private_skills::{PrivateSkillProvider, ReleaseIdentity};
use catalyst_runtime::private_skill_session::{
    PrivateSkillSessionManager, ensure_private_skill_session,
};
use std::sync::Arc;

pub(crate) struct PrivateSkillReleaseGateway {
    provider: Arc<PrivateSkillProvider>,
    session: Option<Arc<PrivateSkillSessionManager>>,
}
impl PrivateSkillReleaseGateway {
    pub(crate) fn new(
        provider: Arc<PrivateSkillProvider>,
        session: Option<Arc<PrivateSkillSessionManager>>,
    ) -> Self {
        Self { provider, session }
    }
}
impl SkillReleaseAccess for PrivateSkillReleaseGateway {
    fn ensure_session(&self) -> SkillFuture<'_, ()> {
        Box::pin(async {
            if let Some(session) = &self.session {
                ensure_private_skill_session(session).await;
            }
        })
    }
    fn releases(&self) -> Vec<PublicSkillRelease> {
        self.provider
            .release_catalog()
            .into_iter()
            .map(|release| PublicSkillRelease {
                identity: SkillReleaseIdentity {
                    skill_id: release.identity.skill_id,
                    version: release.identity.version,
                    ciphertext_sha256: release.identity.ciphertext_sha256,
                },
                name: release.public.name,
                description: release.public.description,
                short_description: release.public.short_description,
            })
            .collect()
    }
    fn prewarm<'a>(
        &'a self,
        identities: &'a [SkillReleaseIdentity],
    ) -> SkillFuture<'a, Result<(), ()>> {
        Box::pin(async move {
            let identities = identities
                .iter()
                .map(|identity| ReleaseIdentity {
                    skill_id: identity.skill_id.clone(),
                    version: identity.version.clone(),
                    ciphertext_sha256: identity.ciphertext_sha256.clone(),
                })
                .collect::<Vec<_>>();
            self.provider
                .prewarm_releases(&identities)
                .await
                .map(|_| ())
                .map_err(|_| ())
        })
    }
}
