use std::future::Future;
use std::pin::Pin;
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct SkillReference {
    pub id: String,
    pub version: String,
}
#[derive(Clone, Debug)]
pub(crate) struct SkillReleaseIdentity {
    pub skill_id: String,
    pub version: String,
    pub ciphertext_sha256: String,
}
#[derive(Clone, Debug)]
pub(crate) struct PublicSkillRelease {
    pub identity: SkillReleaseIdentity,
    pub name: String,
    pub description: String,
    pub short_description: Option<String>,
}
pub(crate) type SkillFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub(crate) trait SkillReleaseAccess: Send + Sync {
    fn ensure_session(&self) -> SkillFuture<'_, ()>;
    fn releases(&self) -> Vec<PublicSkillRelease>;
    fn prewarm<'a>(
        &'a self,
        identities: &'a [SkillReleaseIdentity],
    ) -> SkillFuture<'a, Result<(), ()>>;
}
