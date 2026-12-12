use crate::application::account::ports::{
    AccountCleanupError, AccountEpochChange, PrivateSkillSessionOps,
};
use catalyst_private_skills::PrivateSkillCacheClearReason;
use catalyst_runtime::private_skill_session::{PrivateSkillSessionManager, SkillCleanupError};
use std::future::Future;
use std::pin::Pin;

impl PrivateSkillSessionOps for PrivateSkillSessionManager {
    fn arm_from_session(&self, capabilities: &std::collections::BTreeSet<String>) {
        PrivateSkillSessionManager::arm_from_session(self, capabilities);
    }
    fn clear_epoch(
        &self,
        reason: AccountEpochChange,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        let reason = match reason {
            AccountEpochChange::AccountChange => PrivateSkillCacheClearReason::AccountChange,
            AccountEpochChange::Logout => PrivateSkillCacheClearReason::Logout,
        };
        Box::pin(async move {
            PrivateSkillSessionManager::clear_epoch(self, reason)
                .await
                .map_err(cleanup_error)
        })
    }
    fn retry_latched_cleanup(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        Box::pin(async {
            PrivateSkillSessionManager::retry_latched_cleanup(self)
                .await
                .map_err(cleanup_error)
        })
    }
}
fn cleanup_error(error: SkillCleanupError) -> AccountCleanupError {
    match error {
        SkillCleanupError::Unavailable => AccountCleanupError::Unavailable,
        SkillCleanupError::Failed => AccountCleanupError::Failed,
    }
}
