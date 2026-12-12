use std::future::Future;
use std::pin::Pin;

use crate::PrivateSkillError;
use crate::ReleaseIdentity;
use crate::SkillDataKey;

pub type SkillKeyFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, PrivateSkillError>> + Send + 'a>>;

pub trait SkillKeyAccess: Send + Sync {
    fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey>;
}
