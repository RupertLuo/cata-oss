// Boundary: Product Account status, usage, and session mutation command execution.

use super::*;

impl LocalBackendCommandPort {
    pub(super) async fn execute_account_command(
        &self,
        command: ApiCommand,
        authority_gate_held: bool,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        match command {
            ApiCommand::AccountStatus => {
                self.run_account_transition(self.runtime.account_status())
                    .await
            }
            ApiCommand::AccountUsageRead => {
                self.require_active()?;
                let usage = self
                    .runtime
                    .read_account_usage()
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::AccountUsage(usage))
            }
            ApiCommand::AccountLogin(request) => {
                let (email, password) = request.into_parts();
                self.run_account_transition(
                    self.runtime
                        .account_login(AccountLoginParams::new(email, password)),
                )
                .await
            }
            ApiCommand::AccountRegister(request) => {
                let (name, email, password, invite_code) = request.into_parts();
                self.run_account_transition(self.runtime.account_register(
                    AccountRegisterParams::new(name, email, password, invite_code),
                ))
                .await
            }
            ApiCommand::AccountRedeem(request) => {
                self.run_account_transition(
                    self.runtime
                        .account_redeem(AccountRedeemParams::new(request.into_invite_code())),
                )
                .await
            }
            ApiCommand::AccountRegisterStart(request) => {
                let (name, email, password) = request.into_parts();
                self.run_account_no_content(
                    self.runtime
                        .account_register_start(AccountRegisterStartParams::new(
                            name, email, password,
                        )),
                    authority_gate_held,
                )
                .await
            }
            ApiCommand::AccountRegisterVerify(request) => {
                let (email, otp) = request.into_parts();
                self.run_account_no_content(
                    self.runtime
                        .account_register_verify(AccountRegisterVerifyParams::new(email, otp)),
                    authority_gate_held,
                )
                .await
            }
            ApiCommand::AccountPasswordResetStart(request) => {
                self.run_account_no_content(
                    self.runtime.account_password_reset_start(
                        AccountPasswordResetStartParams::new(request.into_email()),
                    ),
                    authority_gate_held,
                )
                .await
            }
            ApiCommand::AccountPasswordResetComplete(request) => {
                let (email, otp, password) = request.into_parts();
                self.run_account_no_content(
                    self.runtime.account_password_reset_complete(
                        AccountPasswordResetCompleteParams::new(email, otp, password),
                    ),
                    authority_gate_held,
                )
                .await
            }
            ApiCommand::AccountLoginV2(request) => {
                let (email, password) = request.into_parts();
                self.run_account_transition(async {
                    self.runtime
                        .account_login_v2(AccountLoginV2Params::new(email, password))
                        .await?;
                    self.runtime.account_status().await
                })
                .await
            }
            ApiCommand::AccountLogout => {
                self.run_account_transition(self.runtime.account_logout())
                    .await
            }
            ApiCommand::ProviderList => {
                self.require_active()?;
                let access = self.require_owner_access()?;
                let mut providers = self
                    .runtime
                    .list_providers()
                    .await
                    .map_err(map_runtime_error)?;
                self.filter_provider_catalog_for_owner(&mut providers, access.as_ref())?;
                Ok(ApiCommandResult::Providers(map_provider_catalog(providers)))
            }
            ApiCommand::CredentialList => {
                self.require_active()?;
                let access = self.require_owner_access()?;
                let mut credentials = self
                    .runtime
                    .list_credentials()
                    .await
                    .map_err(map_runtime_error)?;
                self.filter_credential_list_for_owner(&mut credentials, access.as_ref())?;
                Ok(ApiCommandResult::Credentials(map_credential_list(
                    credentials,
                )))
            }
            ApiCommand::CredentialStore {
                provider_id,
                request,
            } => {
                self.require_active()?;
                let access = self.require_mutable_credential(&provider_id, true).await?;
                let (value, base_url) = request.into_parts();
                let result = self
                    .runtime
                    .store_credential(
                        CredentialStoreParams::new(provider_id.clone(), value)
                            .with_base_url(base_url),
                    )
                    .await
                    .map_err(map_runtime_error)?;
                self.bind_provider_credential_owner(&provider_id, access.as_ref())?;
                Ok(ApiCommandResult::CredentialMutation(
                    map_credential_mutation(result),
                ))
            }
            ApiCommand::CredentialRevalidate { provider_id } => {
                self.require_active()?;
                self.require_mutable_credential(&provider_id, false).await?;
                let result = self
                    .runtime
                    .revalidate_credential(CredentialProviderParams::new(provider_id))
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::CredentialMutation(
                    map_credential_mutation(result),
                ))
            }
            ApiCommand::CredentialDelete { provider_id } => {
                self.require_active()?;
                self.require_mutable_credential(&provider_id, false).await?;
                let result = self
                    .runtime
                    .delete_credential(CredentialProviderParams::new(provider_id))
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::CredentialDeleted(
                    CredentialDeleteResource {
                        deleted: result.deleted,
                    },
                ))
            }
            _ => unreachable!("non-account command routed to account command executor"),
        }
    }

    async fn run_account_transition<F>(
        &self,
        remote_account_command: F,
    ) -> Result<ApiCommandResult, ApiCommandError>
    where
        F: Future<Output = Result<AccountStatusResponse, RuntimeError>>,
    {
        let _gate = self.authority_transition_gate.lock().await;
        let _transition = AccountTransitionGuard::begin(&self.account_transition_in_progress);
        // Invalidate before the remote transition so an in-flight audience-token exchange cannot
        // publish a stale response after the Product Account authority changes.
        self.account_session_lifecycle.invalidate_all();
        let _usage = self.runtime.usage_session_barrier().write_owned().await;
        let status = remote_account_command.await.map_err(map_runtime_error)?;
        self.reject_account_outage(&status)?;
        self.complete_account_transition_under_usage_barrier(status)
            .await
    }

    async fn run_account_no_content<F>(
        &self,
        remote_account_command: F,
        authority_gate_held: bool,
    ) -> Result<ApiCommandResult, ApiCommandError>
    where
        F: Future<Output = Result<(), RuntimeError>>,
    {
        let _gate = if authority_gate_held {
            None
        } else {
            Some(self.authority_transition_gate.lock().await)
        };
        let captured = AccountAuthorityInvariant::from_account(
            &self.map_live_account_resource(&read_lock(&self.account)),
        );
        remote_account_command.await.map_err(map_runtime_error)?;
        let current = AccountAuthorityInvariant::from_account(
            &self.map_live_account_resource(&read_lock(&self.account)),
        );
        if current != captured {
            return Err(account_changed());
        }
        Ok(ApiCommandResult::AccountNoContent(captured))
    }
}
