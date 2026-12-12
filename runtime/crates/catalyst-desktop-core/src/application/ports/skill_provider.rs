use std::future::Future;
use std::pin::Pin;

use crate::domain::skills::AtomicSkillRef;

pub type SkillAuthorizationFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Vec<AtomicSkillRef>, SkillProviderError>> + Send + 'a>>;

pub trait SkillProvider: std::fmt::Debug + Send + Sync {
    fn authorize<'a>(&'a self, requested: &'a [AtomicSkillRef]) -> SkillAuthorizationFuture<'a>;
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum SkillProviderError {
    #[error("skill provider is unavailable")]
    Unavailable,
}
