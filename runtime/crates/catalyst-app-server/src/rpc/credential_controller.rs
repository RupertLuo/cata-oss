use super::account_operation::AccountOperationLock;
use std::sync::Arc;

use catalyst_app_server_protocol::CREDENTIAL_DELETE_METHOD;
use catalyst_app_server_protocol::CREDENTIAL_LIST_METHOD;
use catalyst_app_server_protocol::CREDENTIAL_REVALIDATE_METHOD;
use catalyst_app_server_protocol::CREDENTIAL_STORE_METHOD;
use catalyst_app_server_protocol::CredentialDeleteResponse;
use catalyst_app_server_protocol::CredentialEntry;
use catalyst_app_server_protocol::CredentialGroup;
use catalyst_app_server_protocol::CredentialListResponse;
use catalyst_app_server_protocol::CredentialProviderParams;
use catalyst_app_server_protocol::CredentialStoreParams;
use catalyst_runtime::control::CatalystControlService;
use catalyst_runtime::provider_registry::ProviderKind;
use codex_utils_sensitive_string::SensitiveString;

use super::router::CatalystRpcFuture;
use super::router::CatalystRpcHandler;
use super::support::credential_status;
use super::support::domain_error;
use super::support::ensure_no_params;
use super::support::mutation_response;
use super::support::parse_params;
use super::support::serialize;
use crate::application::account::ports::AccountApi;

const METHODS: &[&str] = &[
    CREDENTIAL_LIST_METHOD,
    CREDENTIAL_STORE_METHOD,
    CREDENTIAL_REVALIDATE_METHOD,
    CREDENTIAL_DELETE_METHOD,
];

pub(crate) struct CredentialController {
    control: Arc<CatalystControlService>,
    _account: Arc<dyn AccountApi>,
    operation_lock: Arc<AccountOperationLock>,
}

impl std::fmt::Debug for CredentialController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CredentialController")
            .finish_non_exhaustive()
    }
}

impl CredentialController {
    pub(crate) fn new_with_authority(
        control: Arc<CatalystControlService>,
        account: Arc<dyn AccountApi>,
        operation_lock: Arc<AccountOperationLock>,
    ) -> Self {
        Self {
            control,
            _account: account,
            operation_lock,
        }
    }
}

impl CatalystRpcHandler for CredentialController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            let _operation = if matches!(
                method,
                CREDENTIAL_STORE_METHOD | CREDENTIAL_REVALIDATE_METHOD | CREDENTIAL_DELETE_METHOD
            ) {
                Some(self.operation_lock.lock().await)
            } else {
                None
            };
            match method {
                CREDENTIAL_LIST_METHOD => {
                    ensure_no_params(params)?;
                    let credentials = self.control.credential_snapshot().map_err(domain_error)?;
                    serialize(CredentialListResponse {
                        credentials: credentials
                            .into_iter()
                            .map(|credential| CredentialEntry {
                                provider_id: credential.provider_id,
                                display_name: credential.display_name,
                                group: match credential.group {
                                    ProviderKind::ModelProvider => CredentialGroup::ModelProviders,
                                    ProviderKind::SearchService => CredentialGroup::SearchServices,
                                },
                                environment_variable: credential.environment_variable,
                                status: credential_status(credential.status),
                                base_url: credential.base_url,
                                default_base_url: credential.default_base_url,
                            })
                            .collect(),
                    })
                }
                CREDENTIAL_STORE_METHOD => {
                    let params: CredentialStoreParams = parse_params(params)?;
                    let result = self
                        .control
                        .store_credential_with_base_url(
                            &params.provider_id,
                            SensitiveString::new(params.value),
                            params.base_url,
                        )
                        .await
                        .map_err(domain_error)?;
                    serialize(mutation_response(result))
                }
                CREDENTIAL_REVALIDATE_METHOD => {
                    let params: CredentialProviderParams = parse_params(params)?;
                    let result = self
                        .control
                        .revalidate_credential(&params.provider_id)
                        .await
                        .map_err(domain_error)?;
                    serialize(mutation_response(result))
                }
                CREDENTIAL_DELETE_METHOD => {
                    let params: CredentialProviderParams = parse_params(params)?;
                    self.control
                        .delete_credential(&params.provider_id)
                        .await
                        .map_err(domain_error)?;
                    serialize(CredentialDeleteResponse { deleted: true })
                }
                _ => unreachable!("router dispatched an unregistered credential method"),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use catalyst_app_server_protocol::{ACCOUNT_LOGOUT_METHOD, CREDENTIAL_STORE_METHOD};
    use catalyst_auth_client::{ClientError, VerifiedAccountStatus, VerifiedSession};
    use catalyst_auth_protocol::{AccessState, AccountRole, AuthErrorCode, UserSummary};
    use catalyst_runtime::test_support::test_control_service;
    use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};
    use secrecy::SecretString;
    use tokio::sync::Notify;

    use super::*;
    use crate::application::account::ports::{
        AccountApi, AccountFuture, AccountRegistration, AccountSnapshotFuture, AccountStatusApi,
        AccountStatusFuture,
    };

    fn local_context() -> AppServerRpcContext {
        AppServerRpcContext::new(AppServerRpcTransportContext::Stdio)
    }

    fn active_session() -> VerifiedSession {
        VerifiedSession {
            user: UserSummary {
                id: "user-1".to_string(),
                email: "user@example.com".to_string(),
                name: "User".to_string(),
                role: AccountRole::User,
                status: "active".to_string(),
            },
            device_id: "device-1".to_string(),
            access: AccessState::Active,
            capabilities: BTreeSet::from(["catalyst.access".to_string()]),
        }
    }

    fn active_account_status() -> VerifiedAccountStatus {
        let session = active_session();
        VerifiedAccountStatus {
            user: session.user,
            device_id: None,
            access: session.access,
            capabilities: session.capabilities,
        }
    }

    struct FixedAccount(Result<VerifiedAccountStatus, ClientError>);

    use crate::application::account::test_support::unsupported_better_auth_operations;

    impl AccountStatusApi for FixedAccount {
        fn verify(&self) -> AccountStatusFuture<'_> {
            panic!("credential mutations must use the authority-aware account status")
        }

        fn account_status(&self) -> AccountSnapshotFuture<'_> {
            let result = self.0.clone();
            Box::pin(async move { result })
        }
    }

    impl AccountApi for FixedAccount {
        fn login(
            &self,
            _email: String,
            _password: SecretString,
            _device_label: String,
        ) -> AccountFuture<'_, VerifiedSession> {
            Box::pin(async { unreachable!() })
        }

        fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
            Box::pin(async { unreachable!() })
        }

        fn redeem(&self, _invite_code: SecretString) -> AccountFuture<'_, VerifiedSession> {
            Box::pin(async { unreachable!() })
        }

        fn logout(&self) -> AccountFuture<'_, ()> {
            Box::pin(async { Ok(()) })
        }

        unsupported_better_auth_operations!();
    }

    #[tokio::test]
    async fn credential_mutation_accepts_better_auth_account_status() {
        let handler = CredentialController::new_with_authority(
            test_control_service(),
            Arc::new(FixedAccount(Ok(active_account_status()))),
            Arc::new(AccountOperationLock::default()),
        );

        let response = handler
            .handle(
                &local_context(),
                CREDENTIAL_STORE_METHOD,
                Some(serde_json::json!({
                    "providerId": "deepseek",
                    "value": "credential-sentinel"
                })),
            )
            .await
            .unwrap();

        assert_eq!(response["status"], "verified");
    }

    #[tokio::test]
    async fn credential_mutation_requires_an_online_active_account() {
        let account: Arc<dyn AccountApi> = Arc::new(FixedAccount(Err(ClientError::new(
            AuthErrorCode::AuthRequired,
            "signed out",
        ))));
        let handler = CredentialController::new_with_authority(
            test_control_service(),
            account,
            Arc::new(AccountOperationLock::default()),
        );

        let error = handler
            .handle(
                &local_context(),
                CREDENTIAL_STORE_METHOD,
                Some(serde_json::json!({
                    "providerId": "deepseek",
                    "value": "credential-sentinel"
                })),
            )
            .await
            .unwrap_err();

        assert_eq!(error.data.unwrap()["code"], "AUTH_REQUIRED");
        assert_eq!(
            handler.control.status("deepseek").unwrap(),
            catalyst_runtime::credential_resolver::PrivateCredentialStatus::Missing
        );
    }

    struct BlockingAccount {
        verify_started: Notify,
        release_verify: Notify,
        logout_calls: AtomicUsize,
    }

    impl AccountStatusApi for BlockingAccount {
        fn verify(&self) -> AccountStatusFuture<'_> {
            Box::pin(async move {
                self.verify_started.notify_one();
                self.release_verify.notified().await;
                Ok(active_session())
            })
        }
    }

    impl AccountApi for BlockingAccount {
        fn login(
            &self,
            _email: String,
            _password: SecretString,
            _device_label: String,
        ) -> AccountFuture<'_, VerifiedSession> {
            Box::pin(async { unreachable!() })
        }

        fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
            Box::pin(async { unreachable!() })
        }

        fn redeem(&self, _invite_code: SecretString) -> AccountFuture<'_, VerifiedSession> {
            Box::pin(async { unreachable!() })
        }

        fn logout(&self) -> AccountFuture<'_, ()> {
            Box::pin(async move {
                self.logout_calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        }

        unsupported_better_auth_operations!();
    }

    #[tokio::test]
    async fn logout_waits_for_an_authorized_credential_mutation() {
        let account = Arc::new(BlockingAccount {
            verify_started: Notify::new(),
            release_verify: Notify::new(),
            logout_calls: AtomicUsize::new(0),
        });
        let operation_lock = Arc::new(AccountOperationLock::default());
        let account_api: Arc<dyn AccountApi> = account.clone();
        let credential_handler = Arc::new(CredentialController::new_with_authority(
            test_control_service(),
            account_api.clone(),
            Arc::clone(&operation_lock),
        ));
        let account_handler = Arc::new(
            crate::rpc::account_controller::AccountController::new_with_operation_lock(
                account_api,
                operation_lock,
            ),
        );

        let credential = tokio::spawn({
            let handler = Arc::clone(&credential_handler);
            async move {
                handler
                    .handle(
                        &local_context(),
                        CREDENTIAL_STORE_METHOD,
                        Some(serde_json::json!({
                            "providerId": "deepseek",
                            "value": "credential-sentinel"
                        })),
                    )
                    .await
            }
        });
        account.verify_started.notified().await;
        let logout = tokio::spawn({
            let handler = Arc::clone(&account_handler);
            async move {
                handler
                    .handle(&local_context(), ACCOUNT_LOGOUT_METHOD, None)
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(account.logout_calls.load(Ordering::SeqCst), 0);
        account.release_verify.notify_one();

        assert_eq!(credential.await.unwrap().unwrap()["status"], "verified");
        assert_eq!(logout.await.unwrap().unwrap()["authenticated"], false);
        assert_eq!(account.logout_calls.load(Ordering::SeqCst), 1);
    }
}
