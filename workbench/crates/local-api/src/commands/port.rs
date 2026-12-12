//! Execution and account mutation lease ports used by Local API routes.

use futures_util::future::BoxFuture;

use crate::AccountAuthoritySource;

use super::{AccountAuthorityInvariant, ApiCommand, ApiCommandError, ApiCommandResult};

pub type ApiCommandFuture<'a> = BoxFuture<'a, Result<ApiCommandResult, ApiCommandError>>;
pub type ApiCommandBatchFuture<'a> = BoxFuture<'a, Result<Vec<ApiCommandResult>, ApiCommandError>>;
pub type ApiCommandCorrelationFuture<'a> = BoxFuture<'a, Result<String, ApiCommandError>>;
pub type ApiCommandAuthorityValidationFuture<'a> = BoxFuture<'a, bool>;

pub trait AccountMutationLease: Send {}

impl<T: Send> AccountMutationLease for T {}

pub type AccountMutationLeaseFuture<'a> = BoxFuture<'a, Option<Box<dyn AccountMutationLease>>>;

pub trait AccountMutationLeasePort: Send + Sync {
    fn acquire_account_mutation_lease(
        &self,
        expected: ExpectedAccountAuthority,
    ) -> AccountMutationLeaseFuture<'_>;
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExpectedAccountAuthority {
    account_id: String,
    account_epoch: u64,
    authority_source: AccountAuthoritySource,
}

impl ExpectedAccountAuthority {
    pub fn new(
        account_id: impl Into<String>,
        account_epoch: u64,
        authority_source: AccountAuthoritySource,
    ) -> Option<Self> {
        let account_id = account_id.into();
        (!account_id.is_empty() && account_id.len() <= 512 && !account_id.contains('\0')).then_some(
            Self {
                account_id,
                account_epoch,
                authority_source,
            },
        )
    }

    pub fn account_id(&self) -> &str {
        &self.account_id
    }

    pub fn account_epoch(&self) -> u64 {
        self.account_epoch
    }

    pub fn authority_source(&self) -> AccountAuthoritySource {
        self.authority_source
    }
}

pub trait ApiCommandPort: Send + Sync {
    /// Actual Runtime handshake support; older command ports fail closed.
    fn supports_completed_artifact_capture(&self) -> bool {
        false
    }

    fn supports_inline_evidence_links(&self) -> bool {
        false
    }

    /// Multi-input calculation capture is separate from ordinary source links.
    fn supports_calculation_evidence(&self) -> bool {
        false
    }

    /// Read-only host tools must verify native Thread ownership without loading its history.
    fn authorize_thread_read(
        &self,
        _thread_id: String,
        _expected: ExpectedAccountAuthority,
    ) -> ApiCommandAuthorityValidationFuture<'_> {
        Box::pin(async { false })
    }

    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_>;

    fn validate_account_authority_invariant(
        &self,
        _expected: AccountAuthorityInvariant,
    ) -> ApiCommandAuthorityValidationFuture<'_> {
        Box::pin(async { false })
    }

    fn runtime_correlation_id_for_account_authority(
        &self,
        external_client_request_id: String,
        _expected: ExpectedAccountAuthority,
    ) -> ApiCommandCorrelationFuture<'_> {
        Box::pin(async move { Ok(external_client_request_id) })
    }

    fn execute_for_account_authority(
        &self,
        command: ApiCommand,
        _expected: ExpectedAccountAuthority,
    ) -> ApiCommandFuture<'_> {
        self.execute(command)
    }

    fn execute_batch_for_account_authority(
        &self,
        commands: Vec<ApiCommand>,
        expected: ExpectedAccountAuthority,
    ) -> ApiCommandBatchFuture<'_> {
        Box::pin(async move {
            let mut results = Vec::with_capacity(commands.len());
            for command in commands {
                results.push(
                    self.execute_for_account_authority(command, expected.clone())
                        .await?,
                );
            }
            Ok(results)
        })
    }
}
