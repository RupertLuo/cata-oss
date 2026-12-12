//! Private Skill session lifecycle: boot initialization, on-demand arming,
//! account-driven disarming, and serialized cleanup with retry.
//!
//! The session manager owns readiness, cooldown and cleanup state. Bootstrap
//! constructs it; host adapters call it without depending on assembly helpers.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::time::Duration;
use std::time::Instant;

use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_protocol::AccessState;
use catalyst_private_skills::PrivateSkillCacheClearReason;
use catalyst_private_skills::PrivateSkillProvider;

use crate::private_skills::PrivateSkillReadiness;

/// Compatibility entry point for debug diagnostics, routed through the host's
/// tracing subscriber and retention policy instead of a separate temporary file.
#[cfg(debug_assertions)]
pub fn private_skill_arm_debug(line: &str) {
    let detail = crate::redaction::sanitize_external_diagnostic_text(line)
        .chars()
        .take(600)
        .collect::<String>();
    tracing::debug!(detail, "private skill session diagnostic");
}

#[cfg(not(debug_assertions))]
pub fn private_skill_arm_debug(_line: &str) {}

/// Convenience wrapper: arms the Private Skill session via the session manager.
/// Used by RPC handlers that hold a reference to the manager.
pub async fn ensure_private_skill_session(session_manager: &PrivateSkillSessionManager) {
    session_manager.ensure_armed().await;
}

/// Default cooldown after an arm failure before retrying.
const ARM_RETRY_COOLDOWN: Duration = Duration::from_secs(10);

/// Manages the entire Private Skill session lifecycle:
/// boot-time initialization, on-demand arming, account-driven arm/disarm,
/// and cleanup latching with retry.
pub struct PrivateSkillSessionManager {
    auth_client: Arc<CatalystAuthClient>,
    provider: Arc<PrivateSkillProvider>,
    /// Bundle-loading readiness determined at construction time.
    bundle_readiness: PrivateSkillReadiness,
    /// Serializes concurrent arm attempts (only one account status request in flight at a time).
    arm_guard: tokio::sync::Mutex<()>,
    /// Timestamp of last arm failure; cleared on success.
    last_arm_failure: StdMutex<Option<Instant>>,
    /// Pending cleanup latch: if Some, a cleanup was started but may not have completed.
    pending_cleanup: StdMutex<Option<PrivateSkillCacheClearReason>>,
    /// Serializes cleanup operations so retry + new cleanup don't interleave.
    cleanup_guard: tokio::sync::Mutex<()>,
}

impl std::fmt::Debug for PrivateSkillSessionManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PrivateSkillSessionManager")
            .field("armed", &self.is_armed())
            .field("pending_cleanup", &self.pending_reason())
            .finish_non_exhaustive()
    }
}

impl PrivateSkillSessionManager {
    pub fn new(
        auth_client: Arc<CatalystAuthClient>,
        provider: Arc<PrivateSkillProvider>,
        bundle_readiness: PrivateSkillReadiness,
    ) -> Self {
        Self {
            auth_client,
            provider,
            bundle_readiness,
            arm_guard: tokio::sync::Mutex::new(()),
            last_arm_failure: StdMutex::new(None),
            pending_cleanup: StdMutex::new(None),
            cleanup_guard: tokio::sync::Mutex::new(()),
        }
    }

    // ─── Arm operations ───────────────────────────────────────────────

    /// Boot-time initialization: read verified account status and arm entitlements.
    /// The host owns this one-shot future and its cancellation; no result is latched.
    /// RPC recovery uses `ensure_armed`, which serializes attempts and applies cooldown.
    /// An already armed account epoch remains authoritative if this call fails.
    pub async fn initialize_at_boot(&self) -> crate::error::CatalystResult<()> {
        private_skill_arm_debug("boot: reading account status");
        let session = self.auth_client.account_status().await.map_err(|error| {
            tracing::warn!(
                code = ?error.code(),
                "private skill boot authorization failed: account status unavailable"
            );
            authorization_unavailable_error()
        })?;
        if session.access != AccessState::Active {
            private_skill_arm_debug(&format!("boot: access not active: {:?}", session.access));
            return Err(crate::error::CatalystError::new(
                crate::error::PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE,
                "Private Skill authorization requires active product access.",
                Some("Complete product access and restart Catalyst Workbench.".into()),
            ));
        }
        private_skill_arm_debug(&format!(
            "boot: verified, {} capabilities",
            session.capabilities.len()
        ));
        self.provider
            .initialize_entitlements(session.capabilities)
            .map_err(|_| {
                private_skill_arm_debug("boot: initialize failed: already initialized");
                crate::error::CatalystError::new(
                    crate::error::PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE,
                    "Private Skill entitlements were already initialized for this App Server session.",
                    Some("Restart Catalyst Workbench.".into()),
                )
            })
    }

    /// Best-effort arming before operations that need entitlements
    /// (turn start, skill defaults, profiles). Uses double-checked locking
    /// with a cooldown to avoid hammering the auth service when signed out.
    pub async fn ensure_armed(&self) {
        if self.is_armed() {
            return;
        }
        let _guard = self.arm_guard.lock().await;
        // Double-check after acquiring the lock.
        if self.is_armed() {
            return;
        }
        // Cooldown check.
        {
            let last_failure = self
                .last_arm_failure
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(at) = *last_failure
                && at.elapsed() < ARM_RETRY_COOLDOWN
            {
                return;
            }
        }
        private_skill_arm_debug("ensure: snapshot missing, reading account status");
        let armed = match self.auth_client.account_status().await {
            Ok(session) if session.access == AccessState::Active => {
                let capability_count = session.capabilities.len();
                match self.provider.initialize_entitlements(session.capabilities) {
                    Ok(()) => {
                        tracing::warn!("private skill session armed on demand");
                        private_skill_arm_debug(&format!(
                            "ensure: armed with {capability_count} capabilities"
                        ));
                        true
                    }
                    Err(error) => {
                        tracing::warn!(
                            error = %error.message,
                            "private skill session could not be armed on demand"
                        );
                        private_skill_arm_debug(&format!(
                            "ensure: initialize failed: {}",
                            error.message
                        ));
                        false
                    }
                }
            }
            Ok(session) => {
                tracing::warn!(
                    access = ?session.access,
                    "private skill session not armed: product access is not active"
                );
                private_skill_arm_debug(&format!(
                    "ensure: access not active: {:?}",
                    session.access
                ));
                false
            }
            Err(error) => {
                tracing::warn!(
                    error = %error.message(),
                    "private skill session not armed: account status failed"
                );
                private_skill_arm_debug(&format!(
                    "ensure: account status failed: {}",
                    error.message()
                ));
                false
            }
        };
        *self
            .last_arm_failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            if armed { None } else { Some(Instant::now()) };
    }

    /// Direct arm from a verified login/register/redeem session.
    /// Called by account RPC handlers after successful authentication.
    pub fn arm_from_session(&self, capabilities: &BTreeSet<String>) {
        match self
            .provider
            .initialize_entitlements(capabilities.iter().cloned().collect())
        {
            Ok(()) => private_skill_arm_debug(&format!(
                "sign-in: armed with {} capabilities",
                capabilities.len()
            )),
            Err(error) => {
                tracing::warn!(error = %error.message, "private skill entitlements not armed at sign-in");
                private_skill_arm_debug(&format!("sign-in: initialize failed: {}", error.message));
            }
        }
    }

    // ─── Readiness queries ────────────────────────────────────────────

    /// Whether entitlements are armed (provider has a snapshot).
    pub fn is_armed(&self) -> bool {
        self.provider.entitlement_snapshot().is_some()
    }

    /// Composite readiness for the `catalyst/runtime/read` RPC:
    /// returns the bundle readiness only if the session is also armed.
    pub fn session_readiness(&self) -> PrivateSkillReadiness {
        if self.is_armed() {
            self.bundle_readiness.clone()
        } else {
            PrivateSkillReadiness::AuthorizationUnavailable
        }
    }

    // ─── Cleanup operations (account epoch) ──────────────────────────

    /// Clear the account epoch: retry any pending cleanup, then start a new one.
    /// Called on login/register/redeem (AccountChange) and logout (Logout).
    pub async fn clear_epoch(
        &self,
        reason: PrivateSkillCacheClearReason,
    ) -> Result<(), SkillCleanupError> {
        let _guard = self.cleanup_guard.lock().await;
        if self.retry_pending_cleanup_inner().await? == Some(reason) {
            return Ok(());
        }
        self.start_cleanup(reason).await
    }

    /// Retry any latched cleanup that wasn't completed previously.
    /// Called at the start of verify/status to recover from partial cleanup.
    pub async fn retry_latched_cleanup(&self) -> Result<(), SkillCleanupError> {
        let _guard = self.cleanup_guard.lock().await;
        self.retry_pending_cleanup_inner().await.map(|_| ())
    }

    // ─── Internal cleanup helpers ─────────────────────────────────────

    async fn start_cleanup(
        &self,
        reason: PrivateSkillCacheClearReason,
    ) -> Result<(), SkillCleanupError> {
        // Latch the pending reason before executing, so if we crash mid-way it
        // can be retried on the next operation.
        self.set_pending(Some(reason));
        self.execute_clear(reason).await?;
        self.set_pending(None);
        Ok(())
    }

    async fn retry_pending_cleanup_inner(
        &self,
    ) -> Result<Option<PrivateSkillCacheClearReason>, SkillCleanupError> {
        let reason = self.pending_reason();
        let Some(reason) = reason else {
            return Ok(None);
        };
        self.execute_retry().await?;
        self.set_pending(None);
        Ok(Some(reason))
    }

    async fn execute_clear(
        &self,
        reason: PrivateSkillCacheClearReason,
    ) -> Result<(), SkillCleanupError> {
        let provider = self.provider.clone();
        private_skill_arm_debug(&format!("clear: reason {reason:?}"));
        let result = tokio::task::spawn_blocking(move || provider.clear_memory_cache(reason))
            .await
            .map_err(|_| SkillCleanupError::Unavailable)?;
        private_skill_arm_debug(&format!("clear: finished ok={}", result.is_ok()));
        result.map_err(|_| SkillCleanupError::Failed)
    }

    async fn execute_retry(&self) -> Result<(), SkillCleanupError> {
        let provider = self.provider.clone();
        let result = tokio::task::spawn_blocking(move || provider.retry_cleanup())
            .await
            .map_err(|_| SkillCleanupError::Unavailable)?;
        result.map_err(|_| SkillCleanupError::Failed)
    }

    fn pending_reason(&self) -> Option<PrivateSkillCacheClearReason> {
        *self
            .pending_cleanup
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn set_pending(&self, reason: Option<PrivateSkillCacheClearReason>) {
        *self
            .pending_cleanup
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = reason;
    }

    // ─── Accessors ────────────────────────────────────────────────────

    pub fn auth_client(&self) -> &Arc<CatalystAuthClient> {
        &self.auth_client
    }

    pub fn provider(&self) -> &Arc<PrivateSkillProvider> {
        &self.provider
    }
}

/// Error from Private Skill cleanup operations.
#[derive(Debug, Clone, Copy)]
pub enum SkillCleanupError {
    /// The cleanup task could not be spawned or joined.
    Unavailable,
    /// The cleanup itself reported a failure.
    Failed,
}

impl std::fmt::Display for SkillCleanupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable => write!(f, "Private Skill session cleanup is unavailable."),
            Self::Failed => write!(f, "Private Skill plaintext cleanup failed."),
        }
    }
}

impl std::error::Error for SkillCleanupError {}

fn authorization_unavailable_error() -> crate::error::CatalystError {
    crate::error::CatalystError::new(
        crate::error::PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE,
        "Private Skill authorization is unavailable for this App Server session.",
        Some("Sign in and restart Catalyst Workbench.".into()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    // The manager delegates to PrivateSkillProvider which requires a real bundle.
    // Unit tests here verify the guard/cooldown/latch logic via timing and state.

    #[test]
    fn cooldown_prevents_immediate_retry() {
        let last_failure = StdMutex::new(Some(Instant::now()));
        let locked = last_failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(
            locked
                .map(|at| at.elapsed() < ARM_RETRY_COOLDOWN)
                .unwrap_or(false)
        );
    }

    #[test]
    fn expired_cooldown_allows_retry() {
        let past = Instant::now() - ARM_RETRY_COOLDOWN - Duration::from_secs(1);
        let last_failure = StdMutex::new(Some(past));
        let locked = last_failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(
            !locked
                .map(|at| at.elapsed() < ARM_RETRY_COOLDOWN)
                .unwrap_or(false)
        );
    }

    #[test]
    fn pending_cleanup_latch_round_trip() {
        let pending: StdMutex<Option<PrivateSkillCacheClearReason>> = StdMutex::new(None);
        assert!(pending.lock().unwrap().is_none());

        *pending.lock().unwrap() = Some(PrivateSkillCacheClearReason::Logout);
        assert_eq!(
            *pending.lock().unwrap(),
            Some(PrivateSkillCacheClearReason::Logout)
        );

        *pending.lock().unwrap() = None;
        assert!(pending.lock().unwrap().is_none());
    }

    /// Verifies that `session_readiness()` returns AuthorizationUnavailable
    /// when entitlements have not been armed (the "not armed" invariant).
    /// This catches wiring regressions where readiness is accidentally
    /// returned without an active entitlement snapshot.
    #[test]
    fn readiness_is_unavailable_when_not_armed() {
        // Build a session manager using the test runtime's provider (which
        // starts with no entitlement snapshot).
        let rt = crate::test_support::test_product_runtime();
        let manager = &rt.runtime.session_manager;
        assert!(!manager.is_armed());
        assert_eq!(
            manager.session_readiness(),
            PrivateSkillReadiness::AuthorizationUnavailable
        );
    }
}
