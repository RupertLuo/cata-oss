use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::body::{Body, to_bytes};
use catalyst_codex_runtime_client::{
    CodexRuntimeSession, RpcConnection, SessionConfig, UsageClientPlatform, UsageEvent,
};
use catalyst_core_service::{
    AccountOwnerRegistry, CodexConversationRuntime, ConversationWorkspaceStore,
    LocalBackendCommandPort, OwnerScope, ResourceOwnership, UsageOutbox, map_thread_resource,
};
use catalyst_local_api::ppt_pro::PptProPort;
use catalyst_local_api::{
    AccountAuthorityInvariant, AccountAuthoritySource, AccountLoginRequest, AccountLoginV2Request,
    AccountMutationLeasePort, AccountRegisterStartRequest, AccountSnapshot, ApiCommand,
    ApiCommandAuthorityValidationFuture, ApiCommandFuture, ApiCommandPort, ApiCommandResult,
    ApiState, BootstrapSnapshot, CapabilityKindResource, CapabilityPrewarmRequest, CapabilityToken,
    CredentialMutationResource, CredentialStatusResource, CredentialStoreRequest,
    DesktopBrowserAuthorityPort, EventJournal, ExpectedAccountAuthority,
    InteractionResponseRequest, ItemKindResource, ProductSnapshot, ProductState,
    ReasoningEffortResource, RequestAuthenticator, RuntimeSnapshot, SkillReferenceResource,
    ThreadForkRequest, ThreadMetadataListRequest, ThreadModelRequest, ThreadNameRequest,
    ThreadPinRequest, ThreadReasoningEffortRequest, ThreadRollbackRequest, ThreadStartRequest,
    TurnStartRequest, TurnSteerRequest, WebSearchActionKindResource, build_router,
};
#[cfg(feature = "mock-product-account")]
use catalyst_local_api::{MockProductAccountControlPort, MockProductAccountState};
use catalyst_ppt_pro::{PptOwnerContext, PptProStore};
use catalyst_projections::{
    ItemDetailView, ItemKind, ItemState, ItemView, ThreadView, TurnState, TurnView,
    WebSearchActionKind,
};
use catalyst_protocol::{
    AccountAccessState, AccountRoleSnapshot, AccountStatusResponse, AccountUserSnapshot,
    DesktopArchitecture, DesktopPlatform, ProtocolIdentity,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};
use tower::ServiceExt;

type Lines = tokio::io::Lines<BufReader<tokio::io::ReadHalf<DuplexStream>>>;
type Writer = tokio::io::WriteHalf<DuplexStream>;

struct CountingAuthorityValidationPort {
    inner: LocalBackendCommandPort,
    validation_calls: Arc<AtomicUsize>,
}

impl ApiCommandPort for CountingAuthorityValidationPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        self.inner.execute(command)
    }

    fn validate_account_authority_invariant(
        &self,
        expected: AccountAuthorityInvariant,
    ) -> ApiCommandAuthorityValidationFuture<'_> {
        self.validation_calls.fetch_add(1, Ordering::Relaxed);
        self.inner.validate_account_authority_invariant(expected)
    }
}

#[cfg(feature = "mock-product-account")]
#[tokio::test]
async fn mock_product_account_transitions_reuse_epoch_and_owner_guards_without_runtime_account_rpc()
{
    let (runtime, _writer, mut lines) = initialized_runtime().await;
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let port = LocalBackendCommandPort::new(runtime, account(false, None))
        .with_account_authority(
            Some(catalyst_core_service::AccountAuthorityStore::new(
                directory.path().join("product-account-authority-v1.json"),
            )),
            1,
            false,
        )
        .with_account_owner_registry(registry, None)
        .with_mock_product_account();

    let signed_out_epoch = match port.execute(ApiCommand::AccountStatus).await.unwrap() {
        ApiCommandResult::AccountCommand(outcome) => {
            assert_eq!(
                outcome.account().product_state(),
                catalyst_local_api::ProductState::SignedOut
            );
            outcome.account().account_epoch()
        }
        _ => panic!("expected account snapshot"),
    };

    port.transition(MockProductAccountState::ActiveA)
        .await
        .unwrap();
    let first_epoch = match port.execute(ApiCommand::AccountStatus).await.unwrap() {
        ApiCommandResult::AccountCommand(outcome) => outcome.account().account_epoch(),
        _ => panic!("expected account snapshot"),
    };
    assert!(first_epoch > signed_out_epoch);
    let owner_a = port.qcc_browser_authority().unwrap();
    let interactions = port.execute(ApiCommand::InteractionList).await.unwrap();
    assert!(matches!(
        interactions,
        ApiCommandResult::Interactions(items) if items.is_empty()
    ));
    assert_eq!(
        port.execute(ApiCommand::InteractionRespond {
            interaction_id: "forged-interaction".to_owned(),
            response: InteractionResponseRequest::Approval {
                decision: catalyst_local_api::ApprovalDecisionResource::Decline,
            },
        })
        .await
        .unwrap_err()
        .code,
        "mock_product_account_remote_capability_disabled"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(25), lines.next_line())
            .await
            .is_err()
    );
    port.transition(MockProductAccountState::Switching)
        .await
        .unwrap();
    assert!(port.qcc_browser_authority().is_err());
    let switching_epoch = match port.execute(ApiCommand::AccountStatus).await.unwrap() {
        ApiCommandResult::AccountCommand(outcome) => {
            assert_eq!(
                outcome.account().product_state(),
                catalyst_local_api::ProductState::Switching
            );
            outcome.account().account_epoch()
        }
        _ => panic!("expected account snapshot"),
    };
    assert!(switching_epoch > first_epoch);
    port.transition(MockProductAccountState::ActiveB)
        .await
        .unwrap();
    let owner_b = port.qcc_browser_authority().unwrap();
    assert!(owner_a.owner_namespace_id != owner_b.owner_namespace_id);
    port.transition(MockProductAccountState::ActiveA)
        .await
        .unwrap();
    let restored_a = port.qcc_browser_authority().unwrap();
    assert!(owner_a.owner_namespace_id == restored_a.owner_namespace_id);

    port.transition(MockProductAccountState::Expired)
        .await
        .unwrap();
    let expired_epoch = match port.execute(ApiCommand::AccountStatus).await.unwrap() {
        ApiCommandResult::AccountCommand(outcome) => {
            assert_eq!(
                outcome.account().product_state(),
                catalyst_local_api::ProductState::Expired
            );
            outcome.account().account_epoch()
        }
        _ => panic!("expected account snapshot"),
    };
    assert!(expired_epoch > switching_epoch);
    assert!(port.qcc_browser_authority().is_err());

    port.transition(MockProductAccountState::ActiveA)
        .await
        .unwrap();
    port.transition(MockProductAccountState::Revoked)
        .await
        .unwrap();
    let revoked_epoch = match port.execute(ApiCommand::AccountStatus).await.unwrap() {
        ApiCommandResult::AccountCommand(outcome) => {
            assert_eq!(
                outcome.account().product_state(),
                catalyst_local_api::ProductState::Revoked
            );
            outcome.account().account_epoch()
        }
        _ => panic!("expected account snapshot"),
    };
    assert!(revoked_epoch > expired_epoch);
    assert!(port.qcc_browser_authority().is_err());

    port.transition(MockProductAccountState::ActiveA)
        .await
        .unwrap();
    port.transition(MockProductAccountState::Degraded)
        .await
        .unwrap();
    let degraded = match port.execute(ApiCommand::AccountStatus).await.unwrap() {
        ApiCommandResult::AccountCommand(outcome) => outcome.into_parts().0,
        _ => panic!("expected account snapshot"),
    };
    assert!(degraded.account_epoch() > revoked_epoch);
    assert_eq!(
        degraded.authority_source(),
        AccountAuthoritySource::LastKnownGood
    );
    assert_eq!(
        port.execute(ApiCommand::ProviderList)
            .await
            .unwrap_err()
            .code,
        "mock_product_account_remote_capability_disabled"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(25), lines.next_line())
            .await
            .is_err()
    );

    port.transition(MockProductAccountState::ServiceRecovery)
        .await
        .unwrap();
    let recovered = match port.execute(ApiCommand::AccountStatus).await.unwrap() {
        ApiCommandResult::AccountCommand(outcome) => outcome.into_parts().0,
        _ => panic!("expected account snapshot"),
    };
    assert!(recovered.account_epoch() > degraded.account_epoch());
    assert_eq!(recovered.authority_source(), AccountAuthoritySource::Live);

    port.transition(MockProductAccountState::SignedOut)
        .await
        .unwrap();
    let signed_out = match port.execute(ApiCommand::AccountStatus).await.unwrap() {
        ApiCommandResult::AccountCommand(outcome) => outcome.into_parts().0,
        _ => panic!("expected account snapshot"),
    };
    assert!(signed_out.account_epoch() > recovered.account_epoch());
    assert_eq!(
        signed_out.product_state(),
        catalyst_local_api::ProductState::SignedOut
    );
    assert!(port.qcc_browser_authority().is_err());
}

async fn read(lines: &mut Lines) -> Value {
    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap()
}

#[tokio::test]
async fn provider_and_credential_commands_use_authoritative_catalyst_rpcs_and_safe_resources() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    load_thread(&runtime, &mut writer, "thread-1").await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));

    let providers = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ProviderList).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/provider/list");
    respond(&mut writer, &request["id"], provider_catalog()).await;
    let ApiCommandResult::Providers(providers) = providers.await.unwrap().unwrap() else {
        panic!("expected providers")
    };
    assert_eq!(providers.default_model, "deepseek/deepseek-v4-pro");
    assert_eq!(
        providers.model_providers[0].credential_status,
        CredentialStatusResource::Verified
    );
    assert_eq!(
        providers.model_providers[0].models[0].supported_reasoning_efforts,
        ["high", "max"]
    );
    assert_eq!(
        providers.model_providers[0].models[0]
            .default_reasoning_effort
            .as_deref(),
        Some("high")
    );

    let credentials = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::CredentialList).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/list");
    respond(&mut writer, &request["id"], credential_catalog("missing")).await;
    let ApiCommandResult::Credentials(credentials) = credentials.await.unwrap().unwrap() else {
        panic!("expected credentials")
    };
    assert_eq!(credentials.data[0].provider_id, "deepseek");

    let store_request: CredentialStoreRequest = serde_json::from_value(json!({
        "value": "credential-sentinel"
    }))
    .unwrap();
    assert!(!format!("{store_request:?}").contains("credential-sentinel"));
    let store = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::CredentialStore {
                provider_id: "deepseek".to_string(),
                request: store_request,
            })
            .await
        }
    });
    let guard = read(&mut lines).await;
    assert_eq!(guard["method"], "catalyst/credential/list");
    respond(&mut writer, &guard["id"], credential_catalog("missing")).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/store");
    assert_eq!(request["params"]["providerId"], "deepseek");
    respond(
        &mut writer,
        &request["id"],
        json!({"status": "savedUnverified", "warning": "raw-provider-warning"}),
    )
    .await;
    assert_eq!(
        store.await.unwrap().unwrap(),
        ApiCommandResult::CredentialMutation(CredentialMutationResource::SavedUnverified {
            warning: "Credential was saved but could not be verified.".to_string(),
        })
    );

    let revalidate = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::CredentialRevalidate {
                provider_id: "deepseek".to_string(),
            })
            .await
        }
    });
    let guard = read(&mut lines).await;
    assert_eq!(guard["method"], "catalyst/credential/list");
    respond(&mut writer, &guard["id"], credential_catalog("verified")).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/revalidate");
    respond(&mut writer, &request["id"], json!({"status": "verified"})).await;
    assert_eq!(
        revalidate.await.unwrap().unwrap(),
        ApiCommandResult::CredentialMutation(CredentialMutationResource::Verified)
    );

    let delete = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::CredentialDelete {
                provider_id: "deepseek".to_string(),
            })
            .await
        }
    });
    let guard = read(&mut lines).await;
    assert_eq!(guard["method"], "catalyst/credential/list");
    respond(&mut writer, &guard["id"], credential_catalog("verified")).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/delete");
    respond(&mut writer, &request["id"], json!({"deleted": true})).await;
    assert!(matches!(
        delete.await.unwrap().unwrap(),
        ApiCommandResult::CredentialDeleted(result) if result.deleted
    ));

    let update_model = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadModel {
                thread_id: "thread-1".to_string(),
                request: ThreadModelRequest {
                    model: "deepseek/deepseek-v4-pro".to_string(),
                    reasoning_effort: Some(ReasoningEffortResource::Xhigh),
                },
            })
            .await
        }
    });
    let catalog = read(&mut lines).await;
    assert_eq!(catalog["method"], "catalyst/provider/list");
    respond(&mut writer, &catalog["id"], provider_catalog()).await;
    let update = read(&mut lines).await;
    assert_eq!(update["method"], "thread/settings/update");
    assert_eq!(
        update["params"],
        json!({
            "threadId": "thread-1",
            "model": "deepseek/deepseek-v4-pro",
            "effort": "xhigh"
        })
    );
    respond(&mut writer, &update["id"], json!({})).await;
    let result = tokio::time::timeout(Duration::from_millis(100), update_model)
        .await
        .expect("a committed model update must not wait for an unrelated thread/read")
        .unwrap()
        .unwrap();
    let ApiCommandResult::Thread(resource) = result else {
        panic!("expected authoritative Thread resource")
    };
    assert_eq!(resource.id, "thread-1");
    assert_eq!(resource.model_provider, "catalyst");
    assert_eq!(
        resource.reasoning_effort,
        Some(ReasoningEffortResource::Xhigh)
    );
    assert_eq!(
        serde_json::to_value(resource).unwrap()["model"],
        "deepseek/deepseek-v4-pro"
    );

    let update_effort = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadReasoningEffort {
                thread_id: "thread-1".to_string(),
                request: ThreadReasoningEffortRequest {
                    reasoning_effort: ReasoningEffortResource::High,
                },
            })
            .await
        }
    });
    let update = read(&mut lines).await;
    assert_eq!(update["method"], "thread/settings/update");
    assert_eq!(
        update["params"],
        json!({"threadId": "thread-1", "effort": "high"})
    );
    respond(&mut writer, &update["id"], json!({})).await;
    let ApiCommandResult::Thread(resource) = update_effort.await.unwrap().unwrap() else {
        panic!("expected authoritative Thread resource")
    };
    assert_eq!(
        resource.reasoning_effort,
        Some(ReasoningEffortResource::High)
    );

    let managed_delete = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::CredentialDelete {
                provider_id: "deepseek".to_string(),
            })
            .await
        }
    });
    let guard = read(&mut lines).await;
    assert_eq!(guard["method"], "catalyst/credential/list");
    respond(&mut writer, &guard["id"], credential_catalog("managed")).await;
    let error = managed_delete.await.unwrap().unwrap_err();
    assert_eq!(error.code, "credential_read_only");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn byok_catalog_and_model_gate_follow_account_a_b_a_without_runtime_leaks() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_a = registry.resolve_or_create_owner("user-a", 1).unwrap();
    registry.resolve_or_create_owner("user-b", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "provider_credential",
                "deepseek",
                OwnerScope::account(owner_a.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"))
        .with_account_owner_registry(Arc::clone(&registry), Some(owner_a));

    let providers_a = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ProviderList).await }
    });
    let request = read(&mut lines).await;
    respond(&mut writer, &request["id"], provider_catalog()).await;
    let ApiCommandResult::Providers(providers) = providers_a.await.unwrap().unwrap() else {
        panic!("expected providers")
    };
    assert!(providers.model_providers[0].selectable);
    assert_eq!(
        providers.model_providers[0].credential_status,
        CredentialStatusResource::Verified
    );

    login_as(&port, &mut writer, &mut lines, "user-b", "device-b").await;

    let providers_b = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ProviderList).await }
    });
    let request = read(&mut lines).await;
    respond(&mut writer, &request["id"], provider_catalog()).await;
    let ApiCommandResult::Providers(providers) = providers_b.await.unwrap().unwrap() else {
        panic!("expected providers")
    };
    assert!(!providers.model_providers[0].selectable);
    assert_eq!(
        providers.model_providers[0].credential_status,
        CredentialStatusResource::Missing
    );

    let credentials_b = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::CredentialList).await }
    });
    let request = read(&mut lines).await;
    respond(&mut writer, &request["id"], credential_catalog("verified")).await;
    let ApiCommandResult::Credentials(credentials) = credentials_b.await.unwrap().unwrap() else {
        panic!("expected credentials")
    };
    assert_eq!(
        credentials.data[0].status,
        CredentialStatusResource::Missing
    );

    let start_request: ThreadStartRequest = serde_json::from_value(json!({
        "ephemeral": false,
        "model": "deepseek/deepseek-v4-pro",
        "modelProvider": "catalyst",
        "initialPlacement": {"type": "temporary"},
        "skills": []
    }))
    .unwrap();
    let start_b = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ThreadStart(start_request)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/provider/list");
    respond(&mut writer, &request["id"], provider_catalog()).await;
    assert_eq!(
        start_b.await.unwrap().unwrap_err().code,
        "model_unavailable"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "account B must not reach thread/start with account A's BYOK Credential"
    );

    for command in [
        ApiCommand::CredentialRevalidate {
            provider_id: "deepseek".to_string(),
        },
        ApiCommand::CredentialDelete {
            provider_id: "deepseek".to_string(),
        },
    ] {
        let mutation = tokio::spawn({
            let port = port.clone();
            async move { port.execute(command).await }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "catalyst/credential/list");
        respond(&mut writer, &request["id"], credential_catalog("verified")).await;
        assert_eq!(
            mutation.await.unwrap().unwrap_err().code,
            "credential_not_found"
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(100), lines.next_line())
                .await
                .is_err(),
            "a foreign revalidate/delete must not reach Runtime"
        );
    }
    let store_request: CredentialStoreRequest =
        serde_json::from_value(json!({"value": "account-b-secret"})).unwrap();
    let store_b = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::CredentialStore {
                provider_id: "deepseek".to_string(),
                request: store_request,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/list");
    respond(&mut writer, &request["id"], credential_catalog("verified")).await;
    assert_eq!(
        store_b.await.unwrap().unwrap_err().code,
        "credential_not_found"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "account B must not overwrite account A's Runtime Credential"
    );

    login_as(&port, &mut writer, &mut lines, "user-a", "device-a").await;
    let providers_a_again = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ProviderList).await }
    });
    let request = read(&mut lines).await;
    respond(&mut writer, &request["id"], provider_catalog()).await;
    let ApiCommandResult::Providers(providers) = providers_a_again.await.unwrap().unwrap() else {
        panic!("expected providers")
    };
    assert!(providers.model_providers[0].selectable);
    assert_eq!(
        providers.model_providers[0].credential_status,
        CredentialStatusResource::Verified
    );
}

#[tokio::test]
async fn managed_credential_remains_machine_available_for_a_foreign_account() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_a = registry.resolve_or_create_owner("user-a", 1).unwrap();
    let owner_b = registry.resolve_or_create_owner("user-b", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "provider_credential",
                "deepseek",
                OwnerScope::account(owner_a),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    let workspace_parent = tempfile::tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new_with_workspace_store(
        runtime,
        identified_account("user-b", "device-b"),
        ConversationWorkspaceStore::new(workspace_parent.path().join("conversation-workspaces-v1")),
    )
    .with_account_owner_registry(Arc::clone(&registry), Some(owner_b));

    let start_request: ThreadStartRequest = serde_json::from_value(json!({
        "ephemeral": false,
        "model": "deepseek/deepseek-v4-pro",
        "modelProvider": "catalyst",
        "initialPlacement": {"type": "temporary"},
        "skills": []
    }))
    .unwrap();
    let start = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ThreadStart(start_request)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/provider/list");
    respond(
        &mut writer,
        &request["id"],
        provider_catalog_with_status("managed"),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/start");
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model("thread-managed-b", "deepseek/deepseek-v4-pro"),
    )
    .await;
    assert!(matches!(
        start.await.unwrap().unwrap(),
        ApiCommandResult::Thread(thread) if thread.id == "thread-managed-b"
    ));
}

#[tokio::test]
async fn credential_owner_bind_failure_survives_a_successful_account_transition() {
    let directory = tempfile::tempdir().unwrap();
    let registry_path = directory.path().join("owners.sqlite3");
    let owner_a = {
        let registry = AccountOwnerRegistry::open(&registry_path).unwrap();
        registry.resolve_or_create_owner("user-a", 1).unwrap()
    };
    let registry = Arc::new(AccountOwnerRegistry::open_read_only(&registry_path).unwrap());
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"))
        .with_account_owner_registry(registry, Some(owner_a));
    let store_request: CredentialStoreRequest =
        serde_json::from_value(json!({"value": "credential-sentinel"})).unwrap();
    let store = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::CredentialStore {
                provider_id: "deepseek".to_string(),
                request: store_request,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/list");
    respond(&mut writer, &request["id"], credential_catalog("missing")).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/store");
    respond(&mut writer, &request["id"], json!({"status": "verified"})).await;
    assert_eq!(
        store.await.unwrap().unwrap_err().code,
        "provider_credential_owner_unavailable"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "a failed owner bind must not compensate by deleting the stored Credential"
    );

    let blocked = port.execute(ApiCommand::ProviderList).await.unwrap_err();
    assert_eq!(blocked.code, "provider_credential_owner_unavailable");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "the bind failure must latch business access closed"
    );

    let login: AccountLoginRequest = serde_json::from_value(json!({
        "email": "user-a@example.invalid", "password": "invalid"
    }))
    .unwrap();
    let login = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogin(login)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"id": request["id"], "error": {"code": -32000, "message": "invalid credentials"}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert!(login.await.unwrap().is_err());
    assert_eq!(
        port.execute(ApiCommand::ProviderList)
            .await
            .unwrap_err()
            .code,
        "provider_credential_owner_unavailable"
    );

    let logout = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogout).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/logout");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": false,
            "user": null,
            "deviceId": null,
            "access": null,
            "capabilities": []
        }),
    )
    .await;
    assert!(matches!(
        logout.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));
    assert_eq!(
        port.execute(ApiCommand::ProviderList)
            .await
            .unwrap_err()
            .code,
        "provider_credential_owner_unavailable"
    );
}

#[tokio::test]
async fn thread_management_commands_use_native_rpcs_and_authoritative_resources() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));

    let list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(25),
                archived: Some(true),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    assert_eq!(request["params"]["archived"], true);
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [{
                "id": "listed-thread",
                "preview": "persisted",
                "ephemeral": false,
                "modelProvider": "catalyst",
                "cwd": "D:\\workspace",
                "updatedAt": 1_754_000_020,
                "recencyAt": 1_754_000_010,
                "turns": []
            }],
            "nextCursor": null
        }),
    )
    .await;
    let ApiCommandResult::Threads(listed) = list.await.unwrap().unwrap() else {
        panic!("expected threads")
    };
    assert_eq!(listed.data[0].updated_at, Some(1_754_000_020));
    assert_eq!(listed.data[0].recency_at, Some(1_754_000_010));

    let metadata = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadMetadataList(ThreadMetadataListRequest {
                thread_ids: vec!["thread-1".to_string()],
            }))
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/thread-metadata/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"threads": [{"threadId": "thread-1", "pinned": false}]}),
    )
    .await;
    assert!(matches!(
        metadata.await.unwrap().unwrap(),
        ApiCommandResult::ThreadMetadataList(_)
    ));

    let commands = [
        ApiCommand::ThreadName {
            thread_id: "thread-1".to_string(),
            request: ThreadNameRequest {
                name: "Research".to_string(),
            },
        },
        ApiCommand::ThreadPin {
            thread_id: "thread-1".to_string(),
            request: ThreadPinRequest { pinned: true },
        },
        ApiCommand::ThreadArchive {
            thread_id: "thread-1".to_string(),
        },
        ApiCommand::ThreadUnarchive {
            thread_id: "thread-1".to_string(),
        },
        ApiCommand::ThreadFork {
            thread_id: "thread-1".to_string(),
            request: ThreadForkRequest {
                last_turn_id: Some("turn-1".to_string()),
            },
        },
        ApiCommand::ThreadRollback {
            thread_id: "thread-1".to_string(),
            request: ThreadRollbackRequest { num_turns: 1 },
        },
    ];
    let expected_methods = [
        "thread/name/set",
        "catalyst/thread-metadata/pin/update",
        "thread/archive",
        "thread/unarchive",
        "thread/fork",
        "thread/rollback",
    ];

    for (command, method) in commands.into_iter().zip(expected_methods) {
        let call = tokio::spawn({
            let port = port.clone();
            async move { port.execute(command).await }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], method);
        let result = match method {
            "catalyst/thread-metadata/pin/update" => {
                json!({"thread": {"threadId": "thread-1", "pinned": true}})
            }
            "thread/unarchive" | "thread/rollback" => json!({"thread": thread("thread-1")}),
            "thread/fork" => thread_with_runtime_model("thread-fork", "deepseek/deepseek-v4-flash"),
            _ => json!({}),
        };
        respond(&mut writer, &request["id"], result).await;
        let result = call.await.unwrap().unwrap();
        match method {
            "thread/name/set" | "thread/archive" => {
                assert_eq!(result, ApiCommandResult::NoContent)
            }
            "catalyst/thread-metadata/pin/update" => {
                assert!(matches!(result, ApiCommandResult::ThreadMetadata(_)))
            }
            _ => assert!(matches!(result, ApiCommandResult::Thread(_))),
        }
    }
}

#[tokio::test]
async fn thread_summary_list_uses_metadata_only_and_preserves_loaded_projection_turns() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(
        runtime.clone(),
        account(true, Some(AccountAccessState::Active)),
    );
    writer
        .write_all(
            format!(
                "{}\n",
                json!({
                    "method": "thread/started",
                    "params": {
                        "thread": {
                            "id": "thread-1",
                            "preview": "loaded",
                            "ephemeral": false,
                            "modelProvider": "catalyst",
                            "cwd": "D:\\workspace",
                            "turns": [{
                                "id": "turn-loaded",
                                "status": "completed",
                                "items": []
                            }]
                        }
                    }
                })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while runtime
            .snapshot("thread-1")
            .map(|thread| thread.turns.is_empty())
            .unwrap_or(true)
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadSummaryList {
                cursor: None,
                limit: Some(25),
                archived: Some(false),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [
                {
                    "id": "thread-1",
                    "preview": "updated summary",
                    "ephemeral": false,
                    "modelProvider": "catalyst",
                    "cwd": "D:\\workspace",
                    "turns": []
                },
                {
                    "id": "internal-thread",
                    "preview": "internal",
                    "ephemeral": false,
                    "modelProvider": "catalyst",
                    "cwd": "D:\\workspace",
                    "threadSource": "catalyst:internal:automation",
                    "turns": []
                }
            ],
            "nextCursor": null
        }),
    )
    .await;

    let ApiCommandResult::ThreadSummaries(threads) = list.await.unwrap().unwrap() else {
        panic!("expected thread summaries")
    };
    assert_eq!(threads.data.len(), 1);
    assert_eq!(threads.data[0].preview, "updated summary");
    let serialized = serde_json::to_value(&threads).unwrap();
    assert_eq!(serialized["representation"], "summary.v1");
    assert!(serialized["data"][0].get("turns").is_none());
    assert_eq!(
        runtime.snapshot("thread-1").unwrap().turns[0].id,
        "turn-loaded"
    );
}

#[tokio::test]
async fn thread_history_uses_local_retryable_cursors_and_rollback_invalidates_them() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(
        runtime.clone(),
        account(true, Some(AccountAccessState::Active)),
    );
    let list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadSummaryList {
                cursor: None,
                limit: Some(50),
                archived: Some(false),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("thread-1")], "nextCursor": null}),
    )
    .await;
    assert!(list.await.unwrap().is_ok());

    let first = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadHistoryRead {
                thread_id: "thread-1".to_owned(),
                cursor: None,
                limit: 50,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    // Reading a first page never resumes the thread in the Agent Runtime.
    assert_eq!(request["method"], "thread/turns/list");
    assert!(request["params"]["cursor"].is_null());
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [{"id": "turn-2", "status": "completed", "items": []}],
            "nextCursor": "upstream-older",
            "backwardsCursor": null
        }),
    )
    .await;
    let inputs = read(&mut lines).await;
    assert_eq!(inputs["method"], "catalyst/turn-inputs/list");
    respond(&mut writer, &inputs["id"], json!({"inputs": []})).await;
    let ApiCommandResult::ThreadHistory(first) = first.await.unwrap().unwrap() else {
        panic!("expected first history page")
    };
    let handle = first.next_cursor.expect("local successor");
    assert_ne!(handle, "upstream-older");
    assert!(handle.is_ascii());
    assert_eq!(first.thread.turns[0].id, "turn-2");

    let transient = tokio::spawn({
        let port = port.clone();
        let handle = handle.clone();
        async move {
            port.execute(ApiCommand::ThreadHistoryRead {
                thread_id: "thread-1".to_owned(),
                cursor: Some(handle),
                limit: 50,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/turns/list");
    assert_eq!(request["params"]["cursor"], "upstream-older");
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"id": request["id"], "error": {"code": -32000, "message": "temporary"}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert!(transient.await.unwrap().is_err());

    let retry = tokio::spawn({
        let port = port.clone();
        let handle = handle.clone();
        async move {
            port.execute(ApiCommand::ThreadHistoryRead {
                thread_id: "thread-1".to_owned(),
                cursor: Some(handle),
                limit: 50,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["params"]["cursor"], "upstream-older");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [{"id": "turn-1", "status": "completed", "items": []}],
            "nextCursor": "upstream-oldest",
            "backwardsCursor": null
        }),
    )
    .await;
    let inputs = read(&mut lines).await;
    respond(&mut writer, &inputs["id"], json!({"inputs": []})).await;
    let ApiCommandResult::ThreadHistory(older) = retry.await.unwrap().unwrap() else {
        panic!("expected older history page")
    };
    let successor = older.next_cursor.expect("second local successor");
    assert_eq!(older.thread.turns[0].id, "turn-1");
    assert_eq!(port.runtime().snapshot("thread-1").unwrap().turns.len(), 1);

    runtime.advance_account_epoch().await;
    let error = port
        .execute(ApiCommand::ThreadHistoryRead {
            thread_id: "thread-1".to_owned(),
            cursor: Some(successor),
            limit: 50,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "thread_history_cursor_invalid");

    let after_epoch = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadHistoryRead {
                thread_id: "thread-1".to_owned(),
                cursor: None,
                limit: 50,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/turns/list");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [{"id": "turn-2", "status": "completed", "items": []}],
            "nextCursor": "upstream-after-epoch",
            "backwardsCursor": null
        }),
    )
    .await;
    let inputs = read(&mut lines).await;
    respond(&mut writer, &inputs["id"], json!({"inputs": []})).await;
    let ApiCommandResult::ThreadHistory(after_epoch) = after_epoch.await.unwrap().unwrap() else {
        panic!("expected post-epoch history page")
    };
    let successor = after_epoch.next_cursor.expect("post-epoch local successor");

    let rollback = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadRollback {
                thread_id: "thread-1".to_owned(),
                request: ThreadRollbackRequest { num_turns: 1 },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/rollback");
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": thread("thread-1")}),
    )
    .await;
    assert!(rollback.await.unwrap().is_ok());

    let error = port
        .execute(ApiCommand::ThreadHistoryRead {
            thread_id: "thread-1".to_owned(),
            cursor: Some(successor),
            limit: 50,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "thread_history_cursor_invalid");
}

#[tokio::test]
async fn first_history_page_reads_metadata_instead_of_resuming_an_unprojected_thread() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
    let first = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadHistoryRead {
                thread_id: "thread-1".to_owned(),
                cursor: None,
                limit: 50,
            })
            .await
        }
    });

    let turns = read(&mut lines).await;
    assert_eq!(turns["method"], "thread/turns/list");
    respond(
        &mut writer,
        &turns["id"],
        json!({
            "data": [{"id": "turn-1", "status": "completed", "items": []}],
            "nextCursor": null,
            "backwardsCursor": null
        }),
    )
    .await;
    let inputs = read(&mut lines).await;
    assert_eq!(inputs["method"], "catalyst/turn-inputs/list");
    respond(&mut writer, &inputs["id"], json!({"inputs": []})).await;

    // Without a projected thread the page still needs metadata, and the lightweight read
    // supplies it without loading the thread or replaying its history.
    let metadata = read(&mut lines).await;
    assert_eq!(metadata["method"], "thread/read");
    assert_eq!(
        metadata["params"],
        json!({"threadId": "thread-1", "includeTurns": false})
    );
    respond(
        &mut writer,
        &metadata["id"],
        json!({"thread": thread("thread-1")}),
    )
    .await;

    let ApiCommandResult::ThreadHistory(page) = first.await.unwrap().unwrap() else {
        panic!("expected first history page")
    };
    assert_eq!(page.thread.id, "thread-1");
    assert_eq!(page.thread.turns[0].id, "turn-1");
}

#[tokio::test]
async fn first_history_pages_for_different_threads_do_not_queue_behind_each_other() {
    tokio::time::timeout(Duration::from_secs(5), async {
        let (runtime, mut writer, mut lines) = initialized_runtime().await;
        let port =
            LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
        let read_history = |thread_id: &'static str| {
            let port = port.clone();
            tokio::spawn(async move {
                port.execute(ApiCommand::ThreadHistoryRead {
                    thread_id: thread_id.to_owned(),
                    cursor: None,
                    limit: 50,
                })
                .await
            })
        };
        let first = read_history("thread-1");
        let second = read_history("thread-2");

        // Both reads must reach the Agent Runtime before either is answered: thread work is
        // serialized per thread, so one slow conversation cannot block opening another.
        let mut pending = Vec::new();
        for _ in 0..2 {
            let request = read(&mut lines).await;
            assert_eq!(request["method"], "thread/turns/list");
            pending.push(request);
        }
        let observed = pending
            .iter()
            .map(|request| request["params"]["threadId"].as_str().unwrap().to_owned())
            .collect::<BTreeSet<_>>();
        assert_eq!(
            observed,
            BTreeSet::from(["thread-1".to_owned(), "thread-2".to_owned()])
        );

        for request in pending {
            let thread_id = request["params"]["threadId"].as_str().unwrap().to_owned();
            respond(
                &mut writer,
                &request["id"],
                json!({"data": [], "nextCursor": null, "backwardsCursor": null}),
            )
            .await;
            let metadata = read(&mut lines).await;
            assert_eq!(metadata["method"], "thread/read");
            respond(
                &mut writer,
                &metadata["id"],
                json!({"thread": thread(&thread_id)}),
            )
            .await;
        }
        assert!(first.await.unwrap().is_ok());
        assert!(second.await.unwrap().is_ok());
    })
    .await
    .expect("concurrent first pages must not serialize");
}

// A fork copies its source's turn ids, and `catalyst/turn-inputs/list` recovers their inputs from
// the ancestor snapshot that stores them, so the answer names the source Thread. The read path
// (turns/list + turn-inputs/list, never `thread/resume`) must keep those inputs instead of
// rejecting the page as corrupt.
#[tokio::test]
async fn thread_history_keeps_turn_inputs_recovered_from_the_source_thread() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
    let history = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadHistoryRead {
                thread_id: "thread-fork".to_owned(),
                cursor: None,
                limit: 50,
            })
            .await
        }
    });

    let turns = read(&mut lines).await;
    assert_eq!(turns["method"], "thread/turns/list");
    respond(
        &mut writer,
        &turns["id"],
        json!({
            "data": [{"id": "turn-1", "status": "completed", "items": []}],
            "nextCursor": null,
            "backwardsCursor": null
        }),
    )
    .await;

    let inputs = read(&mut lines).await;
    assert_eq!(inputs["method"], "catalyst/turn-inputs/list");
    assert_eq!(inputs["params"]["threadId"], "thread-fork");
    // turn-inputs/list answers from the ancestor snapshot, so `threadId` names the source thread;
    // only the turn ids are ours to police.
    respond(
        &mut writer,
        &inputs["id"],
        json!({"inputs": [{
            "clientRequestId": "request-a",
            "threadId": "thread-source",
            "turnId": "turn-1",
            "attachments": []
        }]}),
    )
    .await;

    let metadata = read(&mut lines).await;
    assert_eq!(metadata["method"], "thread/read");
    respond(
        &mut writer,
        &metadata["id"],
        json!({"thread": thread("thread-fork")}),
    )
    .await;

    let ApiCommandResult::ThreadHistory(page) = history.await.unwrap().unwrap() else {
        panic!("expected a history page")
    };
    assert_eq!(
        page.thread.turns[0]
            .input
            .as_ref()
            .map(|input| input.client_request_id.as_str()),
        Some("request-a")
    );
}

async fn initialized_history_port() -> (LocalBackendCommandPort, String, Writer, Lines) {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
    let list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadSummaryList {
                cursor: None,
                limit: Some(50),
                archived: Some(false),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("thread-1")], "nextCursor": null}),
    )
    .await;
    list.await.unwrap().unwrap();

    let first = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadHistoryRead {
                thread_id: "thread-1".to_owned(),
                cursor: None,
                limit: 50,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/turns/list");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [{"id": "turn-2", "status": "completed", "items": []}],
            "nextCursor": "upstream-older",
            "backwardsCursor": null
        }),
    )
    .await;
    let inputs = read(&mut lines).await;
    assert_eq!(inputs["method"], "catalyst/turn-inputs/list");
    respond(&mut writer, &inputs["id"], json!({"inputs": []})).await;
    let ApiCommandResult::ThreadHistory(first) = first.await.unwrap().unwrap() else {
        panic!("expected first history page")
    };
    let handle = first.next_cursor.expect("local history cursor");
    (port, handle, writer, lines)
}

#[tokio::test]
async fn thread_history_invalid_upstream_cursor_is_rejected_locally_on_retry() {
    tokio::time::timeout(Duration::from_secs(2), async {
        let (port, handle, mut writer, mut lines) = initialized_history_port().await;
        let before = port.runtime().snapshot("thread-1");
        let older = tokio::spawn({
            let port = port.clone();
            let handle = handle.clone();
            async move {
                port.execute(ApiCommand::ThreadHistoryRead {
                    thread_id: "thread-1".to_owned(),
                    cursor: Some(handle),
                    limit: 50,
                })
                .await
            }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "thread/turns/list");
        assert_eq!(request["params"]["cursor"], "upstream-older");
        writer
            .write_all(
                format!(
                    "{}\n",
                    json!({"id": request["id"], "error": {"code": -32602, "message": "invalid cursor"}})
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        assert_eq!(
            older.await.unwrap().unwrap_err().code,
            "thread_history_cursor_invalid"
        );

        let error = port
            .execute(ApiCommand::ThreadHistoryRead {
                thread_id: "thread-1".to_owned(),
                cursor: Some(handle),
                limit: 50,
            })
            .await
            .unwrap_err();
        assert_eq!(error.code, "thread_history_cursor_invalid");
        assert_eq!(port.runtime().snapshot("thread-1"), before);
        assert!(
            tokio::time::timeout(Duration::from_millis(25), lines.next_line())
                .await
                .is_err(),
            "an invalidated local cursor must not reach Runtime again"
        );
        port.runtime().prepare_shutdown().await;
    })
    .await
    .expect("invalid history cursor must fail without waiting for another RPC");
}

#[tokio::test]
async fn thread_history_invalid_inputs_preserve_projection_and_retryable_cursor() {
    tokio::time::timeout(Duration::from_secs(2), async {
        let (port, handle, mut writer, mut lines) = initialized_history_port().await;
        let before = port.runtime().snapshot("thread-1");
        let input = json!({
            "clientRequestId": "request-1", "threadId": "thread-1", "turnId": "turn-1",
            "attachments": []
        });
        // A copied turn's input legitimately names the source Thread, so only the turn ids are
        // policed: one the page never asked for, and one answered twice.
        let mut unrequested_turn = input.clone();
        unrequested_turn["turnId"] = json!("turn-unrequested");
        for inputs in [json!([unrequested_turn]), json!([input.clone(), input])] {
            let older = tokio::spawn({
                let port = port.clone();
                let handle = handle.clone();
                async move {
                    port.execute(ApiCommand::ThreadHistoryRead {
                        thread_id: "thread-1".to_owned(),
                        cursor: Some(handle),
                        limit: 50,
                    })
                    .await
                }
            });
            let request = read(&mut lines).await;
            assert_eq!(request["method"], "thread/turns/list");
            assert_eq!(request["params"]["cursor"], "upstream-older");
            respond(
                &mut writer,
                &request["id"],
                json!({
                    "data": [{"id": "turn-1", "status": "completed", "items": []}],
                    "nextCursor": null, "backwardsCursor": null
                }),
            )
            .await;
            let request = read(&mut lines).await;
            assert_eq!(request["method"], "catalyst/turn-inputs/list");
            respond(&mut writer, &request["id"], json!({"inputs": inputs})).await;
            assert_eq!(
                older.await.unwrap().unwrap_err().code,
                "runtime_response_invalid"
            );
            assert_eq!(port.runtime().snapshot("thread-1"), before);
        }

        let retry = tokio::spawn({
            let port = port.clone();
            async move {
                port.execute(ApiCommand::ThreadHistoryRead {
                    thread_id: "thread-1".to_owned(),
                    cursor: Some(handle),
                    limit: 50,
                })
                .await
            }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "thread/turns/list");
        assert_eq!(request["params"]["cursor"], "upstream-older");
        respond(
            &mut writer,
            &request["id"],
            json!({
                "data": [{"id": "turn-1", "status": "completed", "items": []}],
                "nextCursor": null, "backwardsCursor": null
            }),
        )
        .await;
        let inputs = read(&mut lines).await;
        assert_eq!(inputs["method"], "catalyst/turn-inputs/list");
        respond(&mut writer, &inputs["id"], json!({"inputs": []})).await;
        let ApiCommandResult::ThreadHistory(older) = retry.await.unwrap().unwrap() else {
            panic!("expected retried history page")
        };
        assert_eq!(older.thread.turns[0].id, "turn-1");
        assert!(older.next_cursor.is_none());
        assert_eq!(port.runtime().snapshot("thread-1"), before);
        port.runtime().prepare_shutdown().await;
    })
    .await
    .expect("rejected history inputs must preserve a usable retry cursor");
}

#[tokio::test]
async fn legacy_thread_resume_keeps_the_complete_history_shape() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
    let resume = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadResume {
                thread_id: "thread-1".to_owned(),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/resume");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    let mut response = thread_with_runtime_model("thread-1", "deepseek/deepseek-v4-pro");
    response["thread"]["turns"] = json!([
        {"id": "turn-old", "status": "completed", "items": []},
        {"id": "turn-latest", "status": "completed", "items": []}
    ]);
    respond(&mut writer, &request["id"], response).await;
    let inputs = read(&mut lines).await;
    assert_eq!(inputs["method"], "catalyst/turn-inputs/list");
    respond(&mut writer, &inputs["id"], json!({"inputs": []})).await;
    let ApiCommandResult::Thread(thread) = resume.await.unwrap().unwrap() else {
        panic!("expected full legacy thread")
    };
    assert_eq!(thread.id, "thread-1");
    assert_eq!(thread.turns.len(), 2);
}

async fn respond(writer: &mut Writer, id: &Value, result: Value) {
    writer
        .write_all(format!("{}\n", json!({"id": id, "result": result})).as_bytes())
        .await
        .unwrap();
}

async fn respond_turn_quota(writer: &mut Writer, lines: &mut Lines) {
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/account/quota");
    respond(
        writer,
        &request["id"],
        json!({
            "status": "available",
            "remainingPoints": 1000.0,
            "grantedPoints": 1000.0,
            "resetsAt": null
        }),
    )
    .await;
}

async fn login_as(
    port: &LocalBackendCommandPort,
    writer: &mut Writer,
    lines: &mut Lines,
    user_id: &str,
    device_id: &str,
) {
    let login: AccountLoginRequest = serde_json::from_value(json!({
        "email": format!("{user_id}@example.invalid"),
        "password": "not-logged"
    }))
    .unwrap();
    let login = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogin(login)).await }
    });
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    respond(
        writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {
                "id": user_id,
                "email": format!("{user_id}@example.invalid"),
                "name": user_id,
                "role": "user"
            },
            "deviceId": device_id,
            "access": "active",
            "capabilities": []
        }),
    )
    .await;
    assert!(matches!(
        login.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));
}

#[tokio::test]
async fn ppt_pro_store_hot_mounts_and_tracks_account_a_b_a_without_restart() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_a = registry.resolve_or_create_owner("user-a", 1).unwrap();
    let ppt_root = directory.path().join("ppt-pro");
    let store_a = PptProStore::open_for_owner(
        ppt_root.clone(),
        PptOwnerContext::new(owner_a.account_id(), owner_a.owner_namespace_id()).unwrap(),
    )
    .unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new_with_ppt_pro(
        runtime,
        identified_account("user-a", "device-a"),
        ConversationWorkspaceStore::new(directory.path().join("workspaces")),
        store_a,
    )
    .with_ppt_pro_root(ppt_root.clone())
    .with_account_owner_registry(Arc::clone(&registry), Some(owner_a));

    let authority_a0 =
        ExpectedAccountAuthority::new("user-a", 0, AccountAuthoritySource::Live).unwrap();
    let imported_a = port
        .import_file(
            authority_a0.clone(),
            "a.pdf".to_owned(),
            b"owner a".to_vec(),
        )
        .await
        .unwrap();

    login_as(&port, &mut writer, &mut lines, "user-b", "device-b").await;
    assert!(
        port.import_file(authority_a0, "stale.pdf".to_owned(), b"stale".to_vec())
            .await
            .is_err(),
        "an A authority fence must not mutate the B store"
    );
    let authority_b1 =
        ExpectedAccountAuthority::new("user-b", 1, AccountAuthoritySource::Live).unwrap();
    let imported_b = port
        .import_file(authority_b1, "b.pdf".to_owned(), b"owner b".to_vec())
        .await
        .unwrap();

    login_as(&port, &mut writer, &mut lines, "user-a", "device-a").await;
    let authority_a2 =
        ExpectedAccountAuthority::new("user-a", 2, AccountAuthoritySource::Live).unwrap();
    port.remove_file(authority_a2, imported_a.id).await.unwrap();

    let owner_b = registry.resolve_or_create_owner("user-b", 1).unwrap();
    let store_b = PptProStore::open_for_owner(
        ppt_root,
        PptOwnerContext::new(owner_b.account_id(), owner_b.owner_namespace_id()).unwrap(),
    )
    .unwrap();
    assert_eq!(
        store_b.resolve_import(&imported_b.id).unwrap().name,
        "b.pdf"
    );

    let logout = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogout).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/logout");
    respond(
        &mut writer,
        &request["id"],
        json!({"authenticated": false, "code": "AUTH_REQUIRED", "capabilities": []}),
    )
    .await;
    logout.await.unwrap().unwrap();
    let stale_a = ExpectedAccountAuthority::new("user-a", 2, AccountAuthoritySource::Live).unwrap();
    assert!(
        port.import_file(stale_a, "signed-out.pdf".to_owned(), b"no".to_vec())
            .await
            .is_err(),
        "signed-out state must unmount the active PPT store"
    );
}

#[tokio::test]
async fn ppt_pro_store_open_failure_disables_only_ppt_pro() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let blocked_root = directory.path().join("not-a-directory");
    std::fs::write(&blocked_root, b"file").unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false, None))
        .with_ppt_pro_root(blocked_root)
        .with_account_owner_registry(registry, None);

    login_as(&port, &mut writer, &mut lines, "user-a", "device-a").await;
    assert!(port.qcc_browser_authority().is_ok());
    let expected =
        ExpectedAccountAuthority::new("user-a", 1, AccountAuthoritySource::Live).unwrap();
    assert!(
        port.import_file(expected, "blocked.pdf".to_owned(), b"no".to_vec())
            .await
            .is_err()
    );
}

fn provider_catalog() -> Value {
    provider_catalog_with_status("verified")
}

fn provider_catalog_with_status(status: &str) -> Value {
    json!({
        "defaultModel": "deepseek/deepseek-v4-pro",
        "modelProviders": [{
            "id": "deepseek",
            "displayName": "DeepSeek",
            "selectable": true,
            "credentialStatus": status,
            "models": [{
                "id": "deepseek/deepseek-v4-pro",
                "displayName": "DeepSeek V4 Pro",
                "supportedReasoningEfforts": ["high", "max"],
                "defaultReasoningEffort": "high"
            }]
        }],
        "searchServices": [{
            "id": "tavily",
            "displayName": "Tavily",
            "credentialStatus": "missing"
        }]
    })
}

fn credential_catalog(status: &str) -> Value {
    json!({
        "credentials": [{
            "providerId": "deepseek",
            "displayName": "DeepSeek",
            "group": "modelProviders",
            "environmentVariable": "CATALYST_DEEPSEEK_API_KEY",
            "status": status
        }]
    })
}

async fn initialized_runtime() -> (CodexConversationRuntime, Writer, Lines) {
    initialized_runtime_with_outbox(None).await
}

async fn initialized_runtime_with_outbox(
    usage_outbox: Option<Arc<UsageOutbox>>,
) -> (CodexConversationRuntime, Writer, Lines) {
    let identity = ProtocolIdentity::pinned();
    let (client_io, server_io) = tokio::io::duplex(128 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, events) = RpcConnection::from_io(client_read, client_write);
    let task = tokio::spawn(CodexRuntimeSession::initialize(
        client,
        SessionConfig::new(
            "0.1.0",
            DesktopPlatform::Windows,
            DesktopArchitecture::X64,
            vec!["nativeCodexThreads".to_string()],
        ),
    ));
    let mut lines = BufReader::new(server_read).lines();
    let initialize = read(&mut lines).await;
    respond(
        &mut server_write,
        &initialize["id"],
        json!({"userAgent": "test"}),
    )
    .await;
    let _initialized = read(&mut lines).await;
    let handshake = read(&mut lines).await;
    respond(
        &mut server_write,
        &handshake["id"],
        json!({
            "appServerVersion": identity.catalyst_package_version,
            "codexRevision": identity.codex_revision,
            "minimumProtocolVersion": identity.private_protocol_version,
            "maximumProtocolVersion": identity.private_protocol_version,
            "capabilities": ["nativeCodexThreads", "catalystPrivateRpc"],
            "schemaDigest": identity.schema_digest
        }),
    )
    .await;
    (
        CodexConversationRuntime::new_with_resources(
            task.await.unwrap().unwrap(),
            events,
            None,
            usage_outbox,
        ),
        server_write,
        lines,
    )
}

fn identified_account(user_id: &str, device_id: &str) -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: true,
        code: None,
        user: Some(AccountUserSnapshot {
            id: user_id.into(),
            email: format!("{user_id}@example.invalid"),
            name: user_id.into(),
            role: AccountRoleSnapshot::User,
        }),
        device_id: Some(device_id.into()),
        access: Some(AccountAccessState::Active),
        capabilities: Vec::new(),
    }
}

fn account(authenticated: bool, access: Option<AccountAccessState>) -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated,
        code: None,
        user: None,
        device_id: None,
        access,
        capabilities: Vec::new(),
    }
}

fn thread(id: &str) -> Value {
    json!({
        "id": id, "preview": "hello", "ephemeral": false,
        "modelProvider": "deepseek", "cwd": "D:\\workspace", "turns": []
    })
}

fn thread_with_runtime_model(id: &str, model: &str) -> Value {
    json!({
        "thread": thread(id),
        "model": model,
        "modelProvider": "catalyst"
    })
}

async fn load_thread(runtime: &CodexConversationRuntime, writer: &mut Writer, id: &str) {
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/started", "params": {"thread": thread(id)}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while runtime.snapshot(id).is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn compact_command_acknowledges_acceptance_and_maps_unknown_threads() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(
        runtime.clone(),
        account(true, Some(AccountAccessState::Active)),
    );

    let unknown = port
        .execute(ApiCommand::ThreadCompact {
            thread_id: "missing".to_string(),
        })
        .await
        .unwrap_err();
    assert_eq!(unknown.code, "thread_not_found");
    assert_eq!(unknown.status, 404);

    load_thread(&runtime, &mut writer, "thread-1").await;
    let compact = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadCompact {
                thread_id: "thread-1".to_string(),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/compact/start");
    respond(&mut writer, &request["id"], json!({})).await;
    assert_eq!(
        compact.await.unwrap().unwrap(),
        ApiCommandResult::ThreadCompacted {
            thread_id: "thread-1".to_string()
        }
    );
}

#[tokio::test]
async fn compact_command_maps_runtime_failure_and_clears_pending_state() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(
        runtime.clone(),
        account(true, Some(AccountAccessState::Active)),
    );
    load_thread(&runtime, &mut writer, "thread-1").await;

    let compact = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadCompact {
                thread_id: "thread-1".to_string(),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    writer
        .write_all(
            format!(
                "{}\n",
                json!({
                    "id": request["id"],
                    "error": {
                        "code": -32000,
                        "message": "Artifact unavailable password=should-not-leak",
                        "data": {
                            "code": "artifact_not_found",
                            "action": "Retry with Authorization: Bearer should-not-leak"
                        }
                    }
                })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let error = compact.await.unwrap().unwrap_err();
    assert_eq!(error.code, "artifact_not_found");
    assert_eq!(error.status, 502);
    assert_eq!(error.message, "Artifact unavailable password=[REDACTED]");
    assert_eq!(
        error.action.as_deref(),
        Some("Retry with Authorization: [REDACTED]")
    );
    let diagnostic = error.diagnostic.expect("remote diagnostic");
    assert_eq!(diagnostic.source, "runtime");
    assert_eq!(diagnostic.raw_code.as_deref(), Some("artifact_not_found"));
    assert_eq!(
        diagnostic.raw_message.as_deref(),
        Some("Artifact unavailable password=[REDACTED]")
    );
    assert_eq!(
        diagnostic.raw_action.as_deref(),
        Some("Retry with Authorization: [REDACTED]")
    );
    assert!(!runtime.is_compacting("thread-1"));
}

#[tokio::test]
async fn auto_compact_settings_read_and_write_use_native_persistent_config() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));

    let read_settings = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AutoCompactSettingsRead).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {
                "model_auto_compact_enabled": true,
                "model_auto_compact_token_limit": 80000,
                "model_auto_compact_token_limit_scope": "body_after_prefix"
            },
            "origins": {}
        }),
    )
    .await;
    let ApiCommandResult::AutoCompactSettings(settings) = read_settings.await.unwrap().unwrap()
    else {
        panic!("expected settings")
    };
    assert!(settings.enabled);
    assert_eq!(settings.threshold_tokens, Some(80_000));

    let write_settings = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AutoCompactSettingsWrite(
                catalyst_local_api::AutoCompactSettingsRequest {
                    enabled: false,
                    threshold_tokens: None,
                    scope: catalyst_local_api::AutoCompactScopeResource::Total,
                },
            ))
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/batchWrite");
    assert_eq!(request["params"]["reloadUserConfig"], true);
    respond(
        &mut writer,
        &request["id"],
        json!({"status": "ok", "version": "v2", "filePath": "D:\\config.toml", "overriddenMetadata": null}),
    )
    .await;
    let ApiCommandResult::AutoCompactSettings(settings) = write_settings.await.unwrap().unwrap()
    else {
        panic!("expected settings")
    };
    assert!(!settings.enabled);
}

#[tokio::test]
async fn account_usage_read_maps_native_responses_and_points() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
    let task = tokio::spawn(async move { port.execute(ApiCommand::AccountUsageRead).await });

    for _ in 0..2 {
        let request = read(&mut lines).await;
        let result = match request["method"].as_str().unwrap() {
            "account/rateLimits/read" => json!({
                "rateLimits": {
                    "limitId": "codex", "limitName": "Codex",
                    "primary": {"usedPercent": 0.0, "windowDurationMins": 300, "resetsAt": 1783651200},
                    "secondary": {"usedPercent": 25.0, "windowDurationMins": 10080, "resetsAt": 1784256000},
                    "credits": null, "individualLimit": null, "planType": null,
                    "rateLimitReachedType": null
                },
                "rateLimitsByLimitId": null, "rateLimitResetCredits": null
            }),
            "account/usage/read" => json!({
                "summary": {"lifetimeTokens": 0, "peakDailyTokens": null, "longestRunningTurnSec": null, "currentStreakDays": null, "longestStreakDays": null},
                "dailyUsageBuckets": [{"startDate": "2026-07-10", "tokens": 0}]
            }),
            method => panic!("unexpected method {method}"),
        };
        respond(&mut writer, &request["id"], result).await;
    }
    let quota = read(&mut lines).await;
    assert_eq!(quota["method"], "catalyst/account/quota");
    respond(
        &mut writer,
        &quota["id"],
        json!({
            "status": "available",
            "remainingPoints": 6820.0,
            "grantedPoints": 10000.0,
            "resetsAt": 1787587200000_i64
        }),
    )
    .await;

    let ApiCommandResult::AccountUsage(usage) = task.await.unwrap().unwrap() else {
        panic!("expected account usage")
    };
    let catalyst_local_api::RateLimitStatusResource::Available { primary, secondary } =
        usage.rate_limits
    else {
        panic!("expected available rate limits")
    };
    assert_eq!(primary.unwrap().used_percent, 0.0);
    assert_eq!(secondary.unwrap().used_percent, 25.0);
    let catalyst_local_api::TokenUsageStatusResource::Available {
        lifetime_tokens,
        daily_usage_buckets,
    } = usage.token_usage
    else {
        panic!("expected available token usage")
    };
    assert_eq!(lifetime_tokens, Some(0));
    assert_eq!(daily_usage_buckets.unwrap()[0].tokens, 0);
    assert_eq!(
        usage.points,
        catalyst_local_api::PointsUsageStatusResource::Available {
            remaining_points: 6_820.0,
            granted_points: 10_000.0,
            resets_at: Some(1_787_587_200_000),
        }
    );
}

#[tokio::test]
async fn account_switch_discards_an_in_flight_usage_read_from_the_old_epoch() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(
        runtime.clone(),
        account(true, Some(AccountAccessState::Active)),
    );
    let usage_task = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountUsageRead).await }
    });
    let mut usage_requests = Vec::new();
    for _ in 0..3 {
        usage_requests.push(read(&mut lines).await);
    }

    let login_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountLogin(
                serde_json::from_value(json!({
                    "email": "new@example.com",
                    "password": "secret"
                }))
                .unwrap(),
            ))
            .await
        }
    });
    let login_request = read(&mut lines).await;
    assert_eq!(login_request["method"], "catalyst/account/login");
    respond(
        &mut writer,
        &login_request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-new", "email": "new@example.com", "name": "New", "role": "user"},
            "deviceId": "device-new",
            "access": "active",
            "capabilities": []
        }),
    )
    .await;
    login_task.await.unwrap().unwrap();

    for request in &usage_requests {
        let result = match request["method"].as_str().unwrap() {
            "account/rateLimits/read" => json!({
                "rateLimits": {
                    "limitId": "codex", "limitName": "Codex",
                    "primary": {"usedPercent": 90.0, "windowDurationMins": 300, "resetsAt": 1783651200},
                    "secondary": null, "credits": null, "individualLimit": null,
                    "planType": null, "rateLimitReachedType": null
                },
                "rateLimitsByLimitId": null, "rateLimitResetCredits": null
            }),
            "account/usage/read" => json!({
                "summary": {"lifetimeTokens": 999, "peakDailyTokens": null, "longestRunningTurnSec": null, "currentStreakDays": null, "longestStreakDays": null},
                "dailyUsageBuckets": null
            }),
            "catalyst/account/quota" => json!({"status": "unavailable"}),
            method => panic!("unexpected method {method}"),
        };
        respond(&mut writer, &request["id"], result).await;
    }
    let error = usage_task.await.unwrap().unwrap_err();
    assert_eq!(error.code, "account_changed");
    assert!(runtime.account_usage().is_none());
}

#[tokio::test]
async fn same_account_logout_and_login_publish_distinct_live_epochs() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"));

    let logout = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogout).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/logout");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": false,
            "code": "AUTH_REQUIRED",
            "capabilities": []
        }),
    )
    .await;
    let ApiCommandResult::AccountCommand(signed_out) = logout.await.unwrap().unwrap() else {
        panic!("expected signed-out account")
    };
    assert_eq!(signed_out.account().account_epoch(), 1);
    assert_eq!(
        signed_out.account().authority_source(),
        AccountAuthoritySource::Live
    );

    let login = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountLogin(
                serde_json::from_value(json!({
                    "email": "user-a@example.invalid",
                    "password": "secret"
                }))
                .unwrap(),
            ))
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {
                "id": "user-a",
                "email": "user-a@example.invalid",
                "name": "user-a",
                "role": "user"
            },
            "deviceId": "device-a",
            "access": "active",
            "capabilities": []
        }),
    )
    .await;
    let ApiCommandResult::AccountCommand(active) = login.await.unwrap().unwrap() else {
        panic!("expected active account")
    };
    assert_eq!(active.account().account_epoch(), 2);
    assert_eq!(
        active.account().authority_source(),
        AccountAuthoritySource::Live
    );
}

#[tokio::test]
async fn account_login_v2_fetches_and_publishes_authoritative_status_before_success() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false, None));
    let login: AccountLoginV2Request = serde_json::from_value(json!({
        "email": "user-a@example.invalid",
        "password": "secret"
    }))
    .unwrap();
    let login = tokio::spawn(async move { port.execute(ApiCommand::AccountLoginV2(login)).await });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/loginV2");
    respond(&mut writer, &request["id"], json!({"authenticated": true})).await;

    let status = tokio::time::timeout(Duration::from_secs(1), read(&mut lines))
        .await
        .expect("loginV2 must fetch authoritative account status");
    assert_eq!(status["method"], "catalyst/account/status");
    respond(
        &mut writer,
        &status["id"],
        json!({
            "authenticated": true,
            "user": {
                "id": "user-a",
                "email": "user-a@example.invalid",
                "name": "User A",
                "role": "user"
            },
            "access": "active",
            "capabilities": []
        }),
    )
    .await;

    let ApiCommandResult::AccountCommand(outcome) = login.await.unwrap().unwrap() else {
        panic!("expected authoritative account snapshot")
    };
    assert_eq!(outcome.account().account_id(), Some("user-a"));
    assert_eq!(outcome.account().account_epoch(), 1);
    assert_eq!(
        outcome.account().authority_source(),
        AccountAuthoritySource::Live
    );
}

#[tokio::test]
async fn account_recovery_command_waits_for_published_transition_to_finish() {
    let directory = tempfile::tempdir().unwrap();
    let authority_store =
        catalyst_core_service::AccountAuthorityStore::new(directory.path().join("authority.json"));
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("old-owner", "old-device"))
        .with_account_authority(Some(authority_store.clone()), 1, false);

    let blocking_read = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadRead {
                thread_id: "transition-blocker".to_owned(),
            })
            .await
        }
    });
    let read_request = read(&mut lines).await;
    assert_eq!(read_request["method"], "thread/read");

    let login = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountLogin(
                serde_json::from_value(json!({
                    "email": "new-owner@example.invalid",
                    "password": "secret"
                }))
                .unwrap(),
            ))
            .await
        }
    });
    let login_request = read(&mut lines).await;
    assert_eq!(login_request["method"], "catalyst/account/login");
    respond(
        &mut writer,
        &login_request["id"],
        json!({
            "authenticated": true,
            "user": {
                "id": "new-owner",
                "email": "new-owner@example.invalid",
                "name": "New Owner",
                "role": "user"
            },
            "deviceId": "new-device",
            "access": "active",
            "capabilities": []
        }),
    )
    .await;

    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if authority_store.load().unwrap().is_some_and(|authority| {
                authority.epoch() == 2 && authority.account_id() == Some("new-owner")
            }) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the Core transition must publish its new authority before synchronization");

    let register: AccountRegisterStartRequest = serde_json::from_value(json!({
        "name": "Another User",
        "email": "another@example.invalid",
        "password": "secret"
    }))
    .unwrap();
    let register = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountRegisterStart(register))
                .await
        }
    });

    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "a recovery command must not reach Runtime while the published transition is still synchronizing"
    );

    respond(
        &mut writer,
        &read_request["id"],
        json!({"thread": thread("transition-blocker")}),
    )
    .await;
    assert!(blocking_read.await.unwrap().is_ok());
    assert!(login.await.unwrap().is_ok());

    let register_request = read(&mut lines).await;
    assert_eq!(register_request["method"], "catalyst/account/registerStart");
    respond(&mut writer, &register_request["id"], Value::Null).await;
    assert!(matches!(
        register.await.unwrap().unwrap(),
        ApiCommandResult::AccountNoContent(_)
    ));
}

#[tokio::test]
async fn completed_recovery_replay_waits_for_core_transition_and_stays_rejected() {
    let directory = tempfile::tempdir().unwrap();
    let authority_store =
        catalyst_core_service::AccountAuthorityStore::new(directory.path().join("authority.json"));
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("old-owner", "old-device"))
        .with_account_authority(Some(authority_store.clone()), 1, false);
    let validation_calls = Arc::new(AtomicUsize::new(0));
    let old_account = AccountSnapshot::active_account("old-owner")
        .with_authority(1, AccountAuthoritySource::Live);
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            old_account.clone(),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-1", 32),
    )
    .with_command_port(Arc::new(CountingAuthorityValidationPort {
        inner: port.clone(),
        validation_calls: Arc::clone(&validation_calls),
    }));
    let router = build_router(state.clone());
    let recovery_request = |secret: &str| {
        http::Request::builder()
            .method(http::Method::POST)
            .uri("/v1/account/register-start")
            .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
            .header(http::header::ORIGIN, "http://tauri.localhost")
            .header(http::header::CONTENT_TYPE, "application/json")
            .header("x-catalyst-request-id", "completed-recovery-replay")
            .body(Body::from(
                r#"{"name":"Private User","email":"private@example.invalid","password":"secret"}"#,
            ))
            .unwrap()
    };

    let initial = tokio::spawn({
        let router = router.clone();
        let request = recovery_request(&secret);
        async move { router.oneshot(request).await.unwrap() }
    });
    let initial_rpc = read(&mut lines).await;
    assert_eq!(initial_rpc["method"], "catalyst/account/registerStart");
    respond(&mut writer, &initial_rpc["id"], Value::Null).await;
    let initial = initial.await.unwrap();
    assert_eq!(initial.status(), http::StatusCode::NO_CONTENT);
    assert!(to_bytes(initial.into_body(), 1).await.unwrap().is_empty());

    let blocking_read = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadRead {
                thread_id: "replay-transition-blocker".to_owned(),
            })
            .await
        }
    });
    let read_request = read(&mut lines).await;
    assert_eq!(read_request["method"], "thread/read");

    let login = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountLogin(
                serde_json::from_value(json!({
                    "email": "new-owner@example.invalid",
                    "password": "secret"
                }))
                .unwrap(),
            ))
            .await
        }
    });
    let login_request = read(&mut lines).await;
    assert_eq!(login_request["method"], "catalyst/account/login");
    respond(
        &mut writer,
        &login_request["id"],
        json!({
            "authenticated": true,
            "user": {
                "id": "new-owner",
                "email": "new-owner@example.invalid",
                "name": "New Owner",
                "role": "user"
            },
            "deviceId": "new-device",
            "access": "active",
            "capabilities": []
        }),
    )
    .await;
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if authority_store.load().unwrap().is_some_and(|authority| {
                authority.epoch() == 2 && authority.account_id() == Some("new-owner")
            }) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Core must publish the new authority before synchronization finishes");

    let mut replay = tokio::spawn({
        let router = router.clone();
        let request = recovery_request(&secret);
        async move { router.oneshot(request).await.unwrap() }
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut replay)
            .await
            .is_err(),
        "completed replay must wait for Core's transition gate"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "replay validation must not send a Runtime RPC"
    );

    respond(
        &mut writer,
        &read_request["id"],
        json!({"thread": thread("replay-transition-blocker")}),
    )
    .await;
    assert!(blocking_read.await.unwrap().is_ok());
    assert!(login.await.unwrap().is_ok());
    let replay = replay.await.unwrap();
    assert_eq!(replay.status(), http::StatusCode::CONFLICT);
    let replay_body: Value =
        serde_json::from_slice(&to_bytes(replay.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(replay_body["code"], "account_changed");
    assert_eq!(validation_calls.load(Ordering::Relaxed), 1);

    state.replace_snapshot(ProductSnapshot::new(
        2,
        ProductState::Ready,
        AccountSnapshot::active_account("new-owner")
            .with_authority(2, AccountAuthoritySource::Live),
        RuntimeSnapshot::ready(36),
    ));
    let later = router.oneshot(recovery_request(&secret)).await.unwrap();
    assert_eq!(later.status(), http::StatusCode::CONFLICT);
    let later_body: Value =
        serde_json::from_slice(&to_bytes(later.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(later_body["code"], "account_changed");
    assert_eq!(
        validation_calls.load(Ordering::Relaxed),
        1,
        "a permanently rejected replay must not revalidate"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "neither replay may resend the completed recovery mutation"
    );
}

#[tokio::test]
async fn account_recovery_command_reuses_expected_authority_gate_without_deadlock() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(
        runtime,
        identified_account("current-owner", "current-device"),
    )
    .with_account_authority(None, 1, false);
    let expected =
        ExpectedAccountAuthority::new("current-owner", 1, AccountAuthoritySource::Live).unwrap();
    let register: AccountRegisterStartRequest = serde_json::from_value(json!({
        "name": "Another User",
        "email": "another@example.invalid",
        "password": "secret"
    }))
    .unwrap();
    let command = tokio::spawn(async move {
        port.execute_for_account_authority(ApiCommand::AccountRegisterStart(register), expected)
            .await
    });

    let request = tokio::time::timeout(Duration::from_secs(1), read(&mut lines))
        .await
        .expect("the caller-held authority gate must not be reacquired");
    assert_eq!(request["method"], "catalyst/account/registerStart");
    respond(&mut writer, &request["id"], Value::Null).await;
    assert!(matches!(
        command.await.unwrap().unwrap(),
        ApiCommandResult::AccountNoContent(_)
    ));
}

#[tokio::test]
async fn account_refresh_blocks_qcc_authority_until_live_owner_is_revalidated() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner = registry.resolve_or_create_owner("user-a", 1).unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"))
        .with_account_owner_registry(registry, Some(owner.clone()));

    let refresh = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountStatus).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/status");
    let blocked = port.qcc_browser_authority().unwrap_err();
    assert_eq!(blocked.code, "product_account_authority_unavailable");

    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {
                "id": "user-a",
                "email": "user-a@example.invalid",
                "name": "user-a",
                "role": "user"
            },
            "deviceId": "device-a",
            "access": "active",
            "capabilities": []
        }),
    )
    .await;
    refresh.await.unwrap().unwrap();

    let authority = port.qcc_browser_authority().unwrap();
    assert_eq!(authority.account_epoch, 0);
    assert_eq!(authority.owner_namespace_id, owner.owner_namespace_id());
}

#[tokio::test]
async fn owner_scoped_turn_start_restores_the_external_request_id() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner = registry.resolve_or_create_owner("user-a", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_thread",
                "thread-a",
                OwnerScope::account(owner.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    load_thread(&runtime, &mut writer, "thread-a").await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"))
        .with_account_owner_registry(registry, Some(owner));
    let projected_runtime = port.runtime().clone();
    let stale = ExpectedAccountAuthority::new("user-a", 1, AccountAuthoritySource::Live).unwrap();
    assert_eq!(
        port.runtime_correlation_id_for_account_authority("home-start-test".to_owned(), stale,)
            .await
            .unwrap_err()
            .code,
        "account_changed"
    );
    let expected =
        ExpectedAccountAuthority::new("user-a", 0, AccountAuthoritySource::Live).unwrap();
    let precomputed = port
        .runtime_correlation_id_for_account_authority("home-start-test".to_owned(), expected)
        .await
        .unwrap();

    let turn = tokio::spawn(async move {
        port.execute(ApiCommand::TurnStart {
            client_request_id: "home-start-test".into(),
            thread_id: "thread-a".into(),
            request: TurnStartRequest::text("hello".to_owned()),
        })
        .await
    });
    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/read");
    respond(
        &mut writer,
        &placement["id"],
        json!({"placement": {
            "threadId": "thread-a", "target": {"type": "temporary"},
            "revision": 0, "updatedAt": 1
        }}),
    )
    .await;
    respond_turn_quota(&mut writer, &mut lines).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/turn/start");
    let runtime_request_id = request["params"]["clientRequestId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(runtime_request_id.starts_with("account-"));
    assert_ne!(runtime_request_id, "home-start-test");
    assert_eq!(runtime_request_id, precomputed);
    respond(
        &mut writer,
        &request["id"],
        json!({
            "clientRequestId": runtime_request_id,
            "threadId": "thread-a",
            "turnId": "turn-1",
            "presentation": {
                "turnId": "turn-1", "profile": {"type": "default"},
                "visibleSkills": [], "selectedSkills": []
            },
            "input": {
                "clientRequestId": request["params"]["clientRequestId"],
                "threadId": "thread-a", "turnId": "turn-1", "attachments": []
            }
        }),
    )
    .await;

    let ApiCommandResult::Turn(turn) = turn.await.unwrap().unwrap() else {
        panic!("expected turn")
    };
    assert_eq!(turn.client_request_id, "home-start-test");
    assert_eq!(turn.input.client_request_id, "home-start-test");
    assert_eq!(turn.thread_id, "thread-a");
    assert_eq!(turn.turn_id, "turn-1");
    let projected = projected_runtime.snapshot("thread-a").unwrap();
    assert_eq!(
        projected.turns[0].input.as_ref().unwrap().client_request_id,
        "home-start-test"
    );
}

#[tokio::test]
async fn authority_scoped_batch_holds_the_transition_gate_for_every_delete() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner = registry.resolve_or_create_owner("user-a", 1).unwrap();
    for thread_id in ["side-a", "main-a"] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "runtime_thread",
                    thread_id,
                    OwnerScope::account(owner.clone()),
                    1,
                    1,
                )
                .unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = Arc::new(
        LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"))
            .with_account_owner_registry(registry, Some(owner)),
    );
    let expected =
        ExpectedAccountAuthority::new("user-a", 0, AccountAuthoritySource::Live).unwrap();
    let batch = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute_batch_for_account_authority(
                vec![
                    ApiCommand::ThreadDelete {
                        thread_id: "side-a".to_owned(),
                    },
                    ApiCommand::ThreadDelete {
                        thread_id: "main-a".to_owned(),
                    },
                ],
                expected,
            )
            .await
        }
    });
    let first_delete = read(&mut lines).await;
    assert_eq!(first_delete["method"], "thread/delete");

    let login = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountLogin(
                serde_json::from_value(json!({
                    "email": "b@example.invalid",
                    "password": "secret"
                }))
                .unwrap(),
            ))
            .await
        }
    });
    respond(&mut writer, &first_delete["id"], json!({})).await;
    let second_delete = read(&mut lines).await;
    assert_eq!(second_delete["method"], "thread/delete");
    respond(&mut writer, &second_delete["id"], json!({})).await;
    assert_eq!(batch.await.unwrap().unwrap().len(), 2);

    let login_request = read(&mut lines).await;
    assert_eq!(login_request["method"], "catalyst/account/login");
    login.abort();
}

#[tokio::test]
async fn account_mutation_lease_rejects_stale_authority_and_blocks_transition_until_drop() {
    let (runtime, writer, mut lines) = initialized_runtime().await;
    let port = Arc::new(LocalBackendCommandPort::new(
        runtime,
        identified_account("user-a", "device-a"),
    ));
    let stale = ExpectedAccountAuthority::new("user-a", 1, AccountAuthoritySource::Live).unwrap();
    assert!(port.acquire_account_mutation_lease(stale).await.is_none());
    let expected =
        ExpectedAccountAuthority::new("user-a", 0, AccountAuthoritySource::Live).unwrap();
    let lease = port
        .acquire_account_mutation_lease(expected)
        .await
        .expect("current authority lease");

    let login = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountLogin(
                serde_json::from_value(json!({
                    "email": "b@example.invalid",
                    "password": "secret"
                }))
                .unwrap(),
            ))
            .await
        }
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(50), read(&mut lines))
            .await
            .is_err()
    );

    drop(lease);
    let login_request = tokio::time::timeout(Duration::from_secs(1), read(&mut lines))
        .await
        .unwrap();
    assert_eq!(login_request["method"], "catalyst/account/login");
    login.abort();
    drop(writer);
}

#[tokio::test]
async fn runtime_threads_are_isolated_across_account_a_b_a_and_guessed_ids_are_not_forwarded() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_a = registry.resolve_or_create_owner("user-a", 1).unwrap();
    let owner_b = registry.resolve_or_create_owner("user-b", 1).unwrap();
    for (thread_id, owner) in [("thread-a", owner_a.clone()), ("thread-b", owner_b)] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "runtime_thread",
                    thread_id,
                    OwnerScope::account(owner),
                    1,
                    1,
                )
                .unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"))
        .with_account_owner_registry(Arc::clone(&registry), Some(owner_a));

    // Managed read tools use the ownership registry without any Runtime history request.
    let authority =
        ExpectedAccountAuthority::new("user-a", 0, AccountAuthoritySource::Live).unwrap();
    assert!(
        port.authorize_thread_read("thread-a".into(), authority.clone())
            .await
    );
    assert!(
        !port
            .authorize_thread_read("thread-b".into(), authority.clone())
            .await
    );
    assert!(
        !port
            .authorize_thread_read("guessed".into(), authority)
            .await
    );
    assert!(
        !port
            .authorize_thread_read(
                "thread-a".into(),
                ExpectedAccountAuthority::new("user-a", 1, AccountAuthoritySource::Live).unwrap()
            )
            .await
    );

    let list_a = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(100),
                archived: None,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("thread-a"), thread("thread-b")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::Threads(threads) = list_a.await.unwrap().unwrap() else {
        panic!("expected thread list")
    };
    assert_eq!(
        threads
            .data
            .iter()
            .map(|thread| thread.id.as_str())
            .collect::<Vec<_>>(),
        vec!["thread-a"]
    );

    let artifacts_a = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ArtifactCatalog).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/artifact/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"artifacts": [
            {
                "id": "artifact-a", "digest": "digest-a", "name": "a.pdf", "size": 1,
                "mimeType": "application/pdf", "materializedPath": "D:\\workspace\\a.pdf",
                "provenance": {
                    "threadId": "thread-a", "turnId": "turn-a", "quickstartId": null,
                    "configVersion": null, "skillReleases": [], "contextManifestDigest": null
                },
                "createdAt": 1
            },
            {
                "id": "artifact-b", "digest": "digest-b", "name": "b.pdf", "size": 1,
                "mimeType": "application/pdf", "materializedPath": "D:\\workspace\\b.pdf",
                "provenance": {
                    "threadId": "thread-b", "turnId": "turn-b", "quickstartId": null,
                    "configVersion": null, "skillReleases": [], "contextManifestDigest": null
                },
                "createdAt": 1
            }
        ]}),
    )
    .await;
    let ApiCommandResult::Artifacts(artifacts) = artifacts_a.await.unwrap().unwrap() else {
        panic!("expected artifact catalog")
    };
    assert_eq!(
        artifacts
            .data
            .iter()
            .map(|artifact| artifact.id.as_str())
            .collect::<Vec<_>>(),
        vec!["artifact-a"]
    );

    let login_b = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountLogin(
                serde_json::from_value(json!({"email": "b@example.invalid", "password": "secret"}))
                    .unwrap(),
            ))
            .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-b", "email": "b@example.invalid", "name": "B", "role": "user"},
            "deviceId": "device-b", "access": "active", "capabilities": []
        }),
    )
    .await;
    login_b.await.unwrap().unwrap();

    let list_b = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(100),
                archived: None,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("thread-a"), thread("thread-b")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::Threads(threads) = list_b.await.unwrap().unwrap() else {
        panic!("expected thread list")
    };
    assert_eq!(
        threads
            .data
            .iter()
            .map(|thread| thread.id.as_str())
            .collect::<Vec<_>>(),
        vec!["thread-b"]
    );

    let error = port
        .execute(ApiCommand::ThreadDelete {
            thread_id: "thread-a".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (404, "thread_not_found")
    );
    let artifact_error = port
        .execute(ApiCommand::ArtifactContent {
            artifact_id: "artifact-a".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(
        (artifact_error.status, artifact_error.code.as_str()),
        (404, "artifact_not_found")
    );
    let artifact_export_error = port
        .execute(ApiCommand::ArtifactExportSource {
            artifact_id: "artifact-a".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(
        (
            artifact_export_error.status,
            artifact_export_error.code.as_str()
        ),
        (404, "artifact_not_found")
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), lines.next_line())
            .await
            .is_err()
    );

    let login_a = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::AccountLogin(
                serde_json::from_value(json!({"email": "a@example.invalid", "password": "secret"}))
                    .unwrap(),
            ))
            .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.invalid", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;
    login_a.await.unwrap().unwrap();

    let list_a_again = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(100),
                archived: None,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("thread-a"), thread("thread-b")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::Threads(threads) = list_a_again.await.unwrap().unwrap() else {
        panic!("expected thread list")
    };
    assert_eq!(
        threads
            .data
            .iter()
            .map(|thread| thread.id.as_str())
            .collect::<Vec<_>>(),
        vec!["thread-a"]
    );

    let read_a = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadRead {
                thread_id: "thread-a".into(),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": thread("thread-a")}),
    )
    .await;
    assert!(matches!(
        read_a.await.unwrap().unwrap(),
        ApiCommandResult::Thread(_)
    ));
}

#[tokio::test]
async fn evidence_review_validates_owned_completed_snapshot_before_recording_human_state() {
    let directory = tempfile::tempdir().unwrap();
    let registry = Arc::new(
        AccountOwnerRegistry::open(
            std::fs::canonicalize(directory.path())
                .unwrap()
                .join("owners.sqlite3"),
        )
        .unwrap(),
    );
    let owner_a = registry.resolve_or_create_owner("user-a", 1).unwrap();
    let owner_b = registry.resolve_or_create_owner("user-b", 1).unwrap();
    for (thread_id, owner) in [("thread-a", owner_a.clone()), ("thread-b", owner_b)] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "runtime_thread",
                    thread_id,
                    OwnerScope::account(owner),
                    1,
                    1,
                )
                .unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"))
        .with_account_owner_registry(registry, Some(owner_a));
    let command =
        |thread: &str, artifact: &str, digest: &str, operation| ApiCommand::EvidenceReview {
            thread_id: thread.into(),
            artifact_id: artifact.into(),
            digest: digest.into(),
            operation,
        };
    assert!(
        port.execute(command(
            "thread-b",
            "artifact-b",
            &"a".repeat(64),
            catalyst_local_api::EvidenceReviewOperation::Read
        ))
        .await
        .is_err()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(20), read(&mut lines))
            .await
            .is_err()
    );
    for (artifact_id, digest, complete, operation, expected) in [
        (
            "artifact-a",
            "b".repeat(64),
            true,
            catalyst_local_api::EvidenceReviewOperation::Read,
            false,
        ),
        (
            "artifact-b",
            "a".repeat(64),
            true,
            catalyst_local_api::EvidenceReviewOperation::Read,
            false,
        ),
        (
            "artifact-a",
            "a".repeat(64),
            false,
            catalyst_local_api::EvidenceReviewOperation::Write {
                request_id: "review-1".into(),
                expected_revision: 0,
                reviewed: true,
            },
            false,
        ),
        (
            "artifact-a",
            "a".repeat(64),
            true,
            catalyst_local_api::EvidenceReviewOperation::Write {
                request_id: "review-1".into(),
                expected_revision: 0,
                reviewed: true,
            },
            true,
        ),
        (
            "artifact-a",
            "a".repeat(64),
            true,
            catalyst_local_api::EvidenceReviewOperation::Read,
            true,
        ),
    ] {
        let running = tokio::spawn({
            let port = port.clone();
            let command = command("thread-a", artifact_id, &digest, operation);
            async move { port.execute(command).await }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "catalyst/artifact/list");
        respond(&mut writer, &request["id"], json!({"artifacts":[{
            "id":"artifact-a", "digest":"a".repeat(64), "name":"report.pdf", "size":1, "mimeType":"application/pdf", "materializedPath":"/snapshot/report.pdf", "sourceRelativePath":"report.pdf", "captureKind":"autoCreated", "completionStatus":if complete {"complete"} else {"incomplete"},
            "provenance":{"threadId":"thread-a","turnId":"turn-a","quickstartId":null,"configVersion":null,"skillReleases":[],"contextManifestDigest":null},"createdAt":1,"finalizedAt":1
        }]})).await;
        let result = running.await.unwrap();
        assert_eq!(result.is_ok(), expected, "review result: {result:?}");
        if expected {
            let ApiCommandResult::EvidenceReview(review) = result.unwrap() else {
                panic!("expected evidence review")
            };
            assert!(review.reviewed);
            assert_eq!(review.revision, 1);
        }
    }
}

#[tokio::test]
async fn artifact_export_source_accepts_an_owned_zero_byte_regular_file() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner = registry.resolve_or_create_owner("user-a", 1).unwrap();
    for (kind, id) in [
        ("runtime_thread", "thread-empty"),
        ("runtime_artifact", "artifact-empty"),
    ] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(kind, id, OwnerScope::account(owner.clone()), 1, 1)
                    .unwrap(),
            )
            .unwrap();
    }
    let workspace_store =
        ConversationWorkspaceStore::new(directory.path().join("conversation-workspaces-v1"));
    let workspace = workspace_store.prepare().unwrap();
    let source_path = workspace.cwd().join("empty.txt");
    std::fs::write(&source_path, b"").unwrap();
    workspace_store
        .record_thread_root(
            "thread-empty",
            workspace.cwd(),
            catalyst_core_service::ThreadWorkspaceRootKind::ManagedWorkspace,
        )
        .unwrap();
    workspace.commit();

    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new_with_workspace_store(
        runtime,
        identified_account("user-a", "device-a"),
        workspace_store,
    )
    .with_account_owner_registry(registry, Some(owner));
    let export = tokio::spawn(async move {
        port.execute(ApiCommand::ArtifactExportSource {
            artifact_id: "artifact-empty".to_owned(),
        })
        .await
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/artifact/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"artifacts": [{
            "id": "artifact-empty",
            "digest": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "name": "empty.txt",
            "size": 0,
            "mimeType": "text/plain",
            "materializedPath": source_path,
            "provenance": {
                "threadId": "thread-empty",
                "turnId": "turn-empty",
                "quickstartId": null,
                "configVersion": null,
                "skillReleases": [],
                "contextManifestDigest": null
            },
            "createdAt": 1
        }]}),
    )
    .await;

    let ApiCommandResult::ArtifactExportSource(source) = export.await.unwrap().unwrap() else {
        panic!("expected artifact export source")
    };
    assert_eq!(source.artifact_id, "artifact-empty");
    assert_eq!(source.size, 0);
    assert_eq!(
        source.path,
        std::fs::canonicalize(source_path)
            .unwrap()
            .to_str()
            .unwrap()
    );
}

#[tokio::test]
async fn active_startup_claims_legacy_runtime_threads_without_non_chat_evidence() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_b = registry.resolve_or_create_owner("user-b", 1).unwrap();
    for (kind, id) in [("runtime_project", "project-b"), ("runtime_task", "task-b")] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(kind, id, OwnerScope::account(owner_b.clone()), 1, 1)
                    .unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"));
    let initialize = tokio::spawn({
        let port = port.clone();
        let registry = Arc::clone(&registry);
        async move { port.initialize_account_owner_registry(registry).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    let mut internal_thread = thread("internal-thread");
    internal_thread["threadSource"] = json!("catalyst:internal:automation");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("legacy-thread-a"), internal_thread], "nextCursor": null}),
    )
    .await;
    initialize.await.unwrap().unwrap();

    let ownership = registry
        .lookup("runtime_thread", "legacy-thread-a")
        .unwrap()
        .expect("the product-authorized upgrade must establish the legacy owner");
    assert_eq!(ownership.owner().owner().account_id(), "user-a");
    assert!(
        registry
            .lookup("runtime_thread", "internal-thread")
            .unwrap()
            .is_none()
    );
    assert!(
        registry
            .lookup("provider_credential", "deepseek")
            .unwrap()
            .is_none()
    );
    for (kind, id) in [("runtime_project", "project-a"), ("runtime_task", "task-a")] {
        assert!(registry.lookup(kind, id).unwrap().is_none());
    }
    for (kind, id) in [("runtime_project", "project-b"), ("runtime_task", "task-b")] {
        assert_eq!(
            registry.lookup(kind, id).unwrap().unwrap().owner().owner(),
            &owner_b
        );
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(50), lines.next_line())
            .await
            .is_err(),
        "account initialization must not enumerate credentials, projects, or tasks"
    );
}

#[tokio::test]
async fn signed_out_then_active_single_account_upgrade_claims_and_shows_legacy_thread() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false, None));

    port.initialize_account_owner_registry(Arc::clone(&registry))
        .await
        .unwrap();

    assert!(
        registry
            .lookup("runtime_thread", "legacy-thread-a")
            .unwrap()
            .is_none()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), lines.next_line())
            .await
            .is_err(),
        "a signed-out upgrade must not enumerate or claim Runtime threads"
    );

    let login_request: AccountLoginRequest = serde_json::from_value(json!({
        "email": "a@example.com", "password": "secret"
    }))
    .unwrap();
    let login = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogin(login_request)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.com", "name": "A", "role": "user"},
            "deviceId": "device-a",
            "access": "active",
            "capabilities": []
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::AccountCommand(outcome) = login.await.unwrap().unwrap() else {
        panic!("expected account command outcome")
    };
    assert_eq!(outcome.claimed_thread_count(), 1);

    let list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(100),
                archived: None,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::Threads(threads) = list.await.unwrap().unwrap() else {
        panic!("expected thread list")
    };
    assert_eq!(threads.data.len(), 1);
    assert_eq!(threads.data[0].id, "legacy-thread-a");
    assert_eq!(
        registry.legacy_claim_owner().unwrap().unwrap().account_id(),
        "user-a"
    );
}

#[tokio::test]
async fn same_account_relogin_reopens_registry_and_preserves_claimed_history() {
    let directory = tempfile::tempdir().unwrap();
    let registry_path = directory.path().join("owners.sqlite3");
    let mut original_ownership = None;
    let mut original_claim_owner = None;

    // Both generations use synthetic Runtime replies and the same temporary persisted registry.
    for generation in 0..2 {
        let registry = Arc::new(AccountOwnerRegistry::open(&registry_path).unwrap());
        let (runtime, mut writer, mut lines) = initialized_runtime().await;
        let port = LocalBackendCommandPort::new(runtime, account(false, None));
        port.initialize_account_owner_registry(Arc::clone(&registry))
            .await
            .unwrap();
        assert_eq!(registry.legacy_claim_owner().unwrap(), original_claim_owner);
        assert_eq!(
            registry
                .lookup("runtime_thread", "legacy-thread-a")
                .unwrap(),
            original_ownership
        );

        let login = tokio::spawn({
            let port = port.clone();
            async move {
                port.execute(ApiCommand::AccountLoginV2(
                    serde_json::from_value(json!({
                        "email": "a@example.invalid", "password": "synthetic-password"
                    }))
                    .unwrap(),
                ))
                .await
            }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "catalyst/account/loginV2");
        respond(&mut writer, &request["id"], json!({"authenticated": true})).await;
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "catalyst/account/status");
        respond(
            &mut writer,
            &request["id"],
            json!({
                "authenticated": true,
                "user": {"id": "user-a", "email": "a@example.invalid", "name": "A", "role": "user"},
                "deviceId": "device-a", "access": "active", "capabilities": []
            }),
        )
        .await;
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "thread/list");
        respond(
            &mut writer,
            &request["id"],
            json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
        )
        .await;
        let ApiCommandResult::AccountCommand(outcome) = login.await.unwrap().unwrap() else {
            panic!("expected account command outcome")
        };
        assert_eq!(outcome.claimed_thread_count(), usize::from(generation == 0));
        let ownership = registry
            .lookup("runtime_thread", "legacy-thread-a")
            .unwrap();
        let claim_owner = registry.legacy_claim_owner().unwrap();
        assert_eq!(claim_owner.as_ref().unwrap().account_id(), "user-a");
        assert_eq!(
            ownership.as_ref().unwrap().owner().owner(),
            claim_owner.as_ref().unwrap()
        );
        if generation == 0 {
            original_ownership = ownership;
            original_claim_owner = claim_owner;
        } else {
            assert_eq!(ownership, original_ownership);
            assert_eq!(claim_owner, original_claim_owner);
        }

        let list = tokio::spawn({
            let port = port.clone();
            async move {
                port.execute(ApiCommand::ThreadList {
                    cursor: None,
                    limit: Some(100),
                    archived: None,
                })
                .await
            }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "thread/list");
        respond(
            &mut writer,
            &request["id"],
            json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
        )
        .await;
        let ApiCommandResult::Threads(threads) = list.await.unwrap().unwrap() else {
            panic!("expected thread list")
        };
        assert_eq!(threads.data.len(), 1);
        assert_eq!(threads.data[0].id, "legacy-thread-a");

        let logout = tokio::spawn({
            let port = port.clone();
            async move { port.execute(ApiCommand::AccountLogout).await }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "catalyst/account/logout");
        respond(
            &mut writer,
            &request["id"],
            json!({"authenticated": false, "code": "AUTH_REQUIRED", "capabilities": []}),
        )
        .await;
        let ApiCommandResult::AccountCommand(signed_out) = logout.await.unwrap().unwrap() else {
            panic!("expected signed-out account")
        };
        assert_eq!(
            signed_out.account().product_state(),
            ProductState::SignedOut
        );
        assert_eq!(registry.legacy_claim_owner().unwrap(), original_claim_owner);
        assert_eq!(
            registry
                .lookup("runtime_thread", "legacy-thread-a")
                .unwrap(),
            original_ownership
        );
        drop(port);
        drop(registry);
    }
}

#[tokio::test]
async fn signed_out_status_refresh_claims_and_shows_legacy_thread_in_the_same_command_port() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false, None));
    port.initialize_account_owner_registry(Arc::clone(&registry))
        .await
        .unwrap();

    let refresh = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountStatus).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/status");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.com", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::AccountCommand(outcome) = refresh.await.unwrap().unwrap() else {
        panic!("expected account command outcome")
    };
    assert_eq!(outcome.claimed_thread_count(), 1);

    let list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(100),
                archived: None,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::Threads(threads) = list.await.unwrap().unwrap() else {
        panic!("expected thread list")
    };
    assert_eq!(threads.data[0].id, "legacy-thread-a");
}

#[tokio::test]
async fn sealed_fresh_install_without_legacy_threads_allows_valid_login_without_a_receipt() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false, None));
    port.initialize_account_owner_registry(Arc::clone(&registry))
        .await
        .unwrap();

    let refresh = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountStatus).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/status");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.com", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::AccountCommand(outcome) = refresh.await.unwrap().unwrap() else {
        panic!("expected account command outcome")
    };
    assert_eq!(outcome.claimed_thread_count(), 0);
    assert_eq!(registry.legacy_claim_owner().unwrap(), None);
    assert!(port.qcc_browser_authority().is_ok());
}

#[tokio::test]
async fn authority_publish_failure_does_not_enumerate_or_claim_legacy_resources() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false, None)).with_account_authority(
        Some(catalyst_core_service::AccountAuthorityStore::new(
            directory.path().join("missing-parent/authority.json"),
        )),
        0,
        false,
    );
    port.initialize_account_owner_registry(Arc::clone(&registry))
        .await
        .unwrap();

    let refresh = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountStatus).await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.com", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;

    let error = refresh.await.unwrap().unwrap_err();
    assert_eq!(error.code, "product_account_authority_storage_failed");
    assert_eq!(registry.legacy_claim_owner().unwrap(), None);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), lines.next_line())
            .await
            .is_err(),
        "legacy enumeration must not start before durable authority publication"
    );
}

#[tokio::test]
async fn failed_login_claim_keeps_history_hidden_and_status_can_retry_it() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false, None)).with_account_authority(
        Some(catalyst_core_service::AccountAuthorityStore::new(
            directory.path().join("authority.json"),
        )),
        0,
        false,
    );
    port.initialize_account_owner_registry(Arc::clone(&registry))
        .await
        .unwrap();

    let login_request: AccountLoginRequest = serde_json::from_value(json!({
        "email": "a@example.com", "password": "secret"
    }))
    .unwrap();
    let login = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogin(login_request)).await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.com", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"id": request["id"], "error": {"code": -32000, "message": "temporary"}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let ApiCommandResult::AccountCommand(outcome) = login.await.unwrap().unwrap() else {
        panic!("expected successful account command")
    };
    assert_eq!(outcome.account().product_state(), ProductState::Ready);
    assert_eq!(outcome.claimed_thread_count(), 0);
    assert_eq!(registry.legacy_claim_owner().unwrap(), None);
    assert!(port.qcc_browser_authority().is_ok());

    let hidden_list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(100),
                archived: None,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::Threads(threads) = hidden_list.await.unwrap().unwrap() else {
        panic!("expected owner-filtered thread list")
    };
    assert!(threads.data.is_empty());

    let refresh = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountStatus).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/status");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.com", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
    )
    .await;
    assert!(matches!(
        refresh.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));
    assert_eq!(
        registry.legacy_claim_owner().unwrap().unwrap().account_id(),
        "user-a"
    );
    assert!(port.qcc_browser_authority().is_ok());

    let visible_list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(100),
                archived: None,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [thread("legacy-thread-a")], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::Threads(threads) = visible_list.await.unwrap().unwrap() else {
        panic!("expected claimed thread list")
    };
    assert_eq!(threads.data[0].id, "legacy-thread-a");
}

#[tokio::test]
async fn foreign_legacy_receipt_remains_hidden_without_blocking_valid_login() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let (runtime_b, mut writer_b, mut lines_b) = initialized_runtime().await;
    let port_b = LocalBackendCommandPort::new(runtime_b, identified_account("user-b", "device-b"));
    let initialize_b = tokio::spawn({
        let port = port_b.clone();
        let registry = Arc::clone(&registry);
        async move { port.initialize_account_owner_registry(registry).await }
    });
    let request = read(&mut lines_b).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer_b,
        &request["id"],
        json!({"data": [thread("thread-b")], "nextCursor": null}),
    )
    .await;
    initialize_b.await.unwrap().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false, None));
    port.initialize_account_owner_registry(Arc::clone(&registry))
        .await
        .unwrap();

    let refresh = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountStatus).await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.com", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::AccountCommand(outcome) = refresh.await.unwrap().unwrap() else {
        panic!("expected account command outcome")
    };
    assert_eq!(outcome.claimed_thread_count(), 0);
    assert_eq!(
        registry.legacy_claim_owner().unwrap().unwrap().account_id(),
        "user-b"
    );
    assert!(port.qcc_browser_authority().is_ok());
}

#[tokio::test]
async fn degraded_revalidation_restart_required_keeps_business_authority_blocked() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner = registry.resolve_or_create_owner("user-a", 1).unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"))
        .with_account_authority(
            Some(catalyst_core_service::AccountAuthorityStore::new(
                directory.path().join("authority.json"),
            )),
            4,
            true,
        )
        .with_account_owner_registry(registry, Some(owner));

    let refresh = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountStatus).await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-a", "email": "a@example.com", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;

    let error = refresh.await.unwrap().unwrap_err();
    assert_eq!(error.code, "product_account_restart_required");
    assert_eq!(
        port.qcc_browser_authority().unwrap_err().code,
        "product_account_authority_unavailable"
    );
}

#[tokio::test]
async fn eligible_account_a_threads_can_be_claimed_after_account_b_created_isolated_content() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_b = registry.resolve_or_create_owner("user-b", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_thread",
                "thread-b",
                OwnerScope::account(owner_b.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-a", "device-a"));
    let initialize = tokio::spawn({
        let port = port.clone();
        let registry = Arc::clone(&registry);
        async move { port.initialize_account_owner_registry(registry).await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [thread("legacy-thread-a"), thread("thread-b")],
            "nextCursor": null
        }),
    )
    .await;
    initialize.await.unwrap().unwrap();

    let legacy_a = registry
        .lookup("runtime_thread", "legacy-thread-a")
        .unwrap()
        .unwrap();
    let retained_b = registry
        .lookup("runtime_thread", "thread-b")
        .unwrap()
        .unwrap();
    assert_eq!(legacy_a.owner().owner().account_id(), "user-a");
    assert_eq!(retained_b.owner().owner(), &owner_b);
}

#[tokio::test]
async fn account_logout_waits_for_uploads_and_hides_the_previous_session_queue() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = Arc::new(UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_outbox(Some(Arc::clone(&outbox))).await;
    outbox
        .activate_session("previous-user", "previous-device")
        .unwrap();
    outbox
        .enqueue_event(
            UsageEvent {
                schema_version: 1,
                event_id: "00000000-0000-4000-8000-000000000001".into(),
                occurred_at: chrono::Utc::now().to_rfc3339(),
                installation_id: outbox.installation_id().into(),
                client_platform: UsageClientPlatform::WindowsX64,
                desktop_version: "0.1.4".into(),
                provider_id: "deepseek".into(),
                requested_model_id: "deepseek-chat".into(),
                effective_model_id: "deepseek-chat".into(),
                input_tokens: 10,
                cached_input_tokens: 2,
                uncached_input_tokens: 8,
                output_tokens: 3,
                reasoning_output_tokens: 1,
                call_count: None,
                max_call_input_tokens: None,
                max_active_context_tokens: None,
                cache_reset_count: None,
                max_call_gap_ms: None,
                cache_detail_available: None,
                reasoning_detail_available: None,
            },
            1,
        )
        .unwrap();
    let port = LocalBackendCommandPort::new(
        runtime.clone(),
        identified_account("previous-user", "previous-device"),
    );

    let upload_guard = runtime.usage_session_barrier().read_owned().await;
    let logout = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogout).await }
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "logout crossed an in-flight upload"
    );
    drop(upload_guard);

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/logout");
    assert_eq!(outbox.pending_count().unwrap(), 1);
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": false,
            "code": "AUTH_REQUIRED",
            "capabilities": []
        }),
    )
    .await;
    assert!(matches!(
        logout.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));
    assert_eq!(outbox.pending_count().unwrap(), 0);
    outbox
        .activate_session("previous-user", "previous-device")
        .unwrap();
    assert_eq!(outbox.pending_count().unwrap(), 1);
}

#[tokio::test]
async fn account_logout_fails_open_and_quarantines_an_unclearable_usage_database() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");
    let outbox = Arc::new(UsageOutbox::open(&path).unwrap());
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_outbox(Some(Arc::clone(&outbox))).await;
    let port = LocalBackendCommandPort::new(
        runtime,
        identified_account("previous-user", "previous-device"),
    );
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute("DROP TABLE usage_metadata", [])
        .unwrap();

    let logout = tokio::spawn(async move { port.execute(ApiCommand::AccountLogout).await });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/logout");
    assert!(outbox.is_enabled());
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": false,
            "code": "AUTH_REQUIRED",
            "capabilities": []
        }),
    )
    .await;
    assert!(matches!(
        logout.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));
    assert!(!outbox.is_enabled());
    assert!(UsageOutbox::quarantine_marker_exists(&path));
}

#[tokio::test]
async fn failed_account_login_preserves_existing_usage_binding_and_pending_evidence() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = Arc::new(UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap());
    outbox.activate_session("user-old", "device-old").unwrap();
    outbox
        .enqueue_event(
            UsageEvent {
                schema_version: 1,
                event_id: "00000000-0000-4000-8000-000000000099".into(),
                occurred_at: chrono::Utc::now().to_rfc3339(),
                installation_id: outbox.installation_id().into(),
                client_platform: UsageClientPlatform::WindowsX64,
                desktop_version: "0.1.4".into(),
                provider_id: "deepseek".into(),
                requested_model_id: "deepseek-chat".into(),
                effective_model_id: "deepseek-chat".into(),
                input_tokens: 10,
                cached_input_tokens: 2,
                uncached_input_tokens: 8,
                output_tokens: 3,
                reasoning_output_tokens: 1,
                call_count: None,
                max_call_input_tokens: None,
                max_active_context_tokens: None,
                cache_reset_count: None,
                max_call_gap_ms: None,
                cache_detail_available: None,
                reasoning_detail_available: None,
            },
            100,
        )
        .unwrap();
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_outbox(Some(Arc::clone(&outbox))).await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("user-old", "device-old"));
    let login: AccountLoginRequest = serde_json::from_value(json!({
        "email": "new@example.com", "password": "secret"
    }))
    .unwrap();
    let login = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogin(login)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    assert!(outbox.is_enabled());
    assert_eq!(outbox.pending_count().unwrap(), 1);
    writer
        .write_all(
            format!(
                "{}\n",
                json!({
                    "id": request["id"],
                    "error": {"code": -32000, "message": "invalid credentials"}
                })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert!(login.await.unwrap().is_err());
    assert!(outbox.is_enabled());
    assert_eq!(outbox.pending_count().unwrap(), 1);
}

#[test]
fn projection_mapping_preserves_reasoning_and_unknown_fallback() {
    let resource = map_thread_resource(ThreadView {
        id: "thread-1".to_string(),
        name: None,
        preview: "hello".to_string(),
        ephemeral: false,
        model_provider: "deepseek".to_string(),
        model: None,
        reasoning_effort: Some("max".to_string()),
        cwd: "D:\\workspace".to_string(),
        thread_source: Some("catalyst:quickstart:industry-report".to_string()),
        updated_at: Some(1_700_000_006),
        recency_at: Some(1_700_000_005),
        turns: vec![TurnView {
            input: None,
            id: "turn-1".to_string(),
            state: TurnState::Completed,
            started_at: Some(1_700_000_000),
            completed_at: Some(1_700_000_006),
            duration_ms: Some(6_123),
            items: vec![
                ItemView {
                    id: "reasoning-1".to_string(),
                    kind: ItemKind::Reasoning,
                    state: ItemState::Completed,
                    text: None,
                    reasoning_summary: vec!["summary".to_string()],
                    reasoning_content: vec!["detail".to_string()],
                    command: None,
                    cwd: None,
                    output: None,
                    exit_code: None,
                    input_summary: None,
                    error_message: None,
                    details: Vec::new(),
                    file_changes: Vec::new(),
                    progress_messages: Vec::new(),
                    terminal_interaction_count: 0,
                    tool_namespace: None,
                    tool_name: None,
                    tool_success: None,
                    web_search_action: None,
                    web_search_queries: Vec::new(),
                    web_search_url: None,
                    web_search_pattern: None,
                    duration_ms: None,
                    activity_status: None,
                    saved_path: None,
                    result_available: None,
                    diagnostic_code: None,
                },
                ItemView {
                    id: "search-1".to_string(),
                    kind: ItemKind::WebSearch,
                    state: ItemState::Completed,
                    text: Some("NVIDIA annual report".to_string()),
                    reasoning_summary: Vec::new(),
                    reasoning_content: Vec::new(),
                    command: None,
                    cwd: None,
                    output: None,
                    exit_code: None,
                    input_summary: None,
                    error_message: None,
                    details: Vec::new(),
                    file_changes: Vec::new(),
                    progress_messages: Vec::new(),
                    terminal_interaction_count: 0,
                    tool_namespace: None,
                    tool_name: None,
                    tool_success: None,
                    web_search_action: Some(WebSearchActionKind::Search),
                    web_search_queries: vec!["NVIDIA 10-K".to_string()],
                    web_search_url: None,
                    web_search_pattern: None,
                    duration_ms: None,
                    activity_status: None,
                    saved_path: None,
                    result_available: None,
                    diagnostic_code: None,
                },
                ItemView {
                    id: "plan-1".to_string(),
                    kind: ItemKind::Plan,
                    state: ItemState::Completed,
                    text: Some("Inspect".to_string()),
                    reasoning_summary: Vec::new(),
                    reasoning_content: Vec::new(),
                    command: None,
                    cwd: None,
                    output: None,
                    exit_code: None,
                    input_summary: None,
                    error_message: None,
                    details: Vec::new(),
                    file_changes: Vec::new(),
                    progress_messages: Vec::new(),
                    terminal_interaction_count: 0,
                    tool_namespace: None,
                    tool_name: None,
                    tool_success: None,
                    web_search_action: None,
                    web_search_queries: Vec::new(),
                    web_search_url: None,
                    web_search_pattern: None,
                    duration_ms: None,
                    activity_status: None,
                    saved_path: None,
                    result_available: None,
                    diagnostic_code: None,
                },
                ItemView {
                    id: "mcp-1".to_string(),
                    kind: ItemKind::McpToolCall,
                    state: ItemState::Completed,
                    text: None,
                    reasoning_summary: Vec::new(),
                    reasoning_content: Vec::new(),
                    command: None,
                    cwd: None,
                    output: Some("partial".to_string()),
                    exit_code: None,
                    input_summary: Some("query".to_string()),
                    error_message: Some("request failed".to_string()),
                    details: vec![ItemDetailView {
                        label: "Plugin".to_string(),
                        value: "plugin-drive".to_string(),
                    }],
                    file_changes: Vec::new(),
                    progress_messages: vec!["Connecting".to_string()],
                    terminal_interaction_count: 0,
                    tool_namespace: Some("drive".to_string()),
                    tool_name: Some("search".to_string()),
                    tool_success: None,
                    web_search_action: None,
                    web_search_queries: Vec::new(),
                    web_search_url: None,
                    web_search_pattern: None,
                    duration_ms: Some(420),
                    activity_status: Some("failed".to_string()),
                    saved_path: None,
                    result_available: None,
                    diagnostic_code: None,
                },
            ],
            error_message: None,
        }],
    });
    assert_eq!(resource.updated_at, Some(1_700_000_006));
    assert_eq!(resource.recency_at, Some(1_700_000_005));
    assert_eq!(
        resource.reasoning_effort,
        Some(ReasoningEffortResource::Max)
    );
    assert_eq!(
        resource.thread_source.as_deref(),
        Some("catalyst:quickstart:industry-report")
    );
    assert_eq!(resource.turns[0].items[0].kind, ItemKindResource::Reasoning);
    assert_eq!(resource.turns[0].items[0].reasoning_summary, ["summary"]);
    assert_eq!(resource.turns[0].items[0].reasoning_content, ["detail"]);
    assert_eq!(resource.turns[0].duration_ms, Some(6_123));
    assert_eq!(resource.turns[0].items[1].kind, ItemKindResource::WebSearch);
    assert_eq!(
        resource.turns[0].items[1].web_search_action,
        Some(WebSearchActionKindResource::Search)
    );
    assert_eq!(
        resource.turns[0].items[1].web_search_queries,
        ["NVIDIA 10-K"]
    );
    assert_eq!(resource.turns[0].items[2].kind, ItemKindResource::Plan);
    assert_eq!(
        resource.turns[0].items[3].kind,
        ItemKindResource::McpToolCall
    );
    assert_eq!(
        resource.turns[0].items[3].input_summary.as_deref(),
        Some("query")
    );
    assert_eq!(resource.turns[0].items[3].details[0].label, "Plugin");
}

#[tokio::test]
async fn placed_turn_maps_attachments_without_rereading_context() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
    let attachment_path = std::env::temp_dir()
        .join("brief.pdf")
        .to_string_lossy()
        .into_owned();
    let request: TurnStartRequest = serde_json::from_value(json!({
        "prompt": "hello",
        "reasoningEffort": "xhigh",
        "approvalPolicy": "onRequest",
        "approvalsReviewer": "autoReview",
        "sandbox": "workspaceWrite",
        "explicitSkills": [], "externalCapabilities": [],
        "attachments": [{
            "name": "brief.pdf", "path": attachment_path, "kind": "file"
        }]
    }))
    .unwrap();

    let call = tokio::spawn(async move {
        port.execute(ApiCommand::TurnStart {
            client_request_id: "request-placed".into(),
            thread_id: "thread-placed".into(),
            request,
        })
        .await
    });

    let resume = read(&mut lines).await;
    assert_eq!(resume["method"], "thread/resume");
    assert_eq!(
        resume["params"],
        json!({
            "threadId": "thread-placed",
            "excludeTurns": true,
            "initialTurnsPage": {"limit": 50, "sortDirection": "desc", "itemsView": "full"}
        })
    );
    let mut response = thread_with_runtime_model("thread-placed", "deepseek/deepseek-v4-pro");
    response["initialTurnsPage"] = json!({"data": [], "nextCursor": null, "backwardsCursor": null});
    respond(&mut writer, &resume["id"], response).await;

    let settings = read(&mut lines).await;
    assert_eq!(settings["method"], "thread/settings/update");
    assert_eq!(
        settings["params"],
        json!({
            "threadId": "thread-placed",
            "effort": "xhigh",
            "approvalPolicy": "on-request",
            "approvalsReviewer": "auto_review",
            "sandboxPolicy": {
                "type": "workspaceWrite",
                "writableRoots": [],
                "networkAccess": false,
                "excludeTmpdirEnvVar": false,
                "excludeSlashTmp": false
            }
        })
    );
    respond(&mut writer, &settings["id"], json!({})).await;

    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/read");
    assert_eq!(placement["params"], json!({"threadId": "thread-placed"}));
    respond(
        &mut writer,
        &placement["id"],
        json!({"placement": {
            "threadId": "thread-placed",
            "target": {"type": "task", "projectId": "project-1", "taskId": "task-1"},
            "revision": 9,
            "updatedAt": 20
        }}),
    )
    .await;

    respond_turn_quota(&mut writer, &mut lines).await;
    let turn = read(&mut lines).await;
    assert_eq!(turn["method"], "catalyst/turn/start");
    assert_eq!(turn["params"]["placementRevision"], 9);
    assert_eq!(
        turn["params"]["attachments"],
        json!([{"name": "brief.pdf", "path": attachment_path, "kind": "file"}])
    );
    respond(
        &mut writer,
        &turn["id"],
        json!({
            "clientRequestId": "request-placed", "threadId": "thread-placed",
            "turnId": "turn-1", "presentation": {
                "turnId": "turn-1", "profile": {"type": "default"},
                "visibleSkills": [], "selectedSkills": []
            }, "input": {
                "clientRequestId": "request-placed", "threadId": "thread-placed",
                "turnId": "turn-1",
                "attachments": [
                    {"name": "brief.pdf", "path": attachment_path, "kind": "file"}
                ]
            }
        }),
    )
    .await;
    assert!(matches!(
        call.await.unwrap().unwrap(),
        ApiCommandResult::Turn(_)
    ));
}

#[tokio::test]
async fn active_turn_steer_uses_the_native_atomic_turn_precondition() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
    let request: TurnSteerRequest =
        serde_json::from_value(json!({"prompt": "updated input"})).unwrap();

    let call = tokio::spawn(async move {
        port.execute(ApiCommand::TurnSteer {
            client_request_id: "steer-1".into(),
            thread_id: "thread-1".into(),
            turn_id: "turn-active".into(),
            request,
        })
        .await
    });

    let steer = read(&mut lines).await;
    assert_eq!(steer["method"], "turn/steer");
    assert_eq!(
        steer["params"],
        json!({
            "threadId": "thread-1",
            "input": [{"type": "text", "text": "updated input", "text_elements": []}],
            "expectedTurnId": "turn-active"
        })
    );
    respond(&mut writer, &steer["id"], json!({"turnId": "turn-active"})).await;
    assert_eq!(call.await.unwrap().unwrap(), ApiCommandResult::Empty);
}

#[tokio::test]
async fn active_turn_steer_preserves_safe_race_and_nonsteerable_errors() {
    for (error, expected) in [
        (
            json!({"code": -32600, "message": "no active turn to steer"}),
            "turn_no_active",
        ),
        (
            json!({
                "code": -32600,
                "message": "expected active turn id `turn-old` but found `turn-new`"
            }),
            "turn_active_changed",
        ),
        (
            json!({
                "code": -32600,
                "message": "cannot steer a compact turn",
                "data": {"codexErrorInfo": {
                    "type": "activeTurnNotSteerable", "turnKind": "compact"
                }}
            }),
            "active_turn_not_steerable",
        ),
    ] {
        let (runtime, mut writer, mut lines) = initialized_runtime().await;
        let port =
            LocalBackendCommandPort::new(runtime, account(true, Some(AccountAccessState::Active)));
        let request: TurnSteerRequest =
            serde_json::from_value(json!({"prompt": "preserve me"})).unwrap();
        let call = tokio::spawn(async move {
            port.execute(ApiCommand::TurnSteer {
                client_request_id: "steer-1".into(),
                thread_id: "thread-1".into(),
                turn_id: "turn-old".into(),
                request,
            })
            .await
        });
        let steer = read(&mut lines).await;
        writer
            .write_all(format!("{}\n", json!({"id": steer["id"], "error": error})).as_bytes())
            .await
            .unwrap();
        let error = call.await.unwrap().unwrap_err();
        assert_eq!(error.code, expected);
        assert_eq!(error.status, 409);
    }
}

#[tokio::test]
async fn account_gate_then_active_session_routes_catalog_thread_turn_and_interaction() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let workspace_parent = tempfile::tempdir().unwrap();
    let workspace_root = workspace_parent.path().join("conversation-workspaces-v1");
    let workspace_store = ConversationWorkspaceStore::new(workspace_root.clone());
    let port = LocalBackendCommandPort::new_with_workspace_store(
        runtime.clone(),
        account(false, None),
        workspace_store.clone(),
    );

    let start: ThreadStartRequest = serde_json::from_value(json!({
        "ephemeral": false,
        "model": "deepseek/deepseek-v4-pro",
        "modelProvider": "catalyst",
        "initialPlacement": {"type": "temporary"},
        "reasoningEffort": "high",
        "threadSource": "catalyst:quickstart:industry-report",
        "skills": [{"id": "market-report", "version": "1.0.0"}]
    }))
    .unwrap();
    let error = port
        .execute(ApiCommand::ThreadStart(start.clone()))
        .await
        .unwrap_err();
    assert_eq!(error.code, "account_required");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );

    let login: AccountLoginRequest = serde_json::from_value(json!({
        "email": "user@example.com", "password": "password-secret"
    }))
    .unwrap();
    let login_task = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogin(login)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "user-1", "email": "user@example.com", "name": "User", "role": "user"},
            "deviceId": "device-1", "access": "active", "capabilities": ["privateSkills"]
        }),
    )
    .await;
    assert!(matches!(
        login_task.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));

    let catalog_task = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::CapabilityCatalog).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/catalog/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"packages": [{
            "id": "market-report", "version": "1.0.0", "kind": "skill",
            "delivery": "privateEncrypted", "origin": "catalyst-private",
            "exposure": "user",
            "metadata": {
                "displayName": "Market report", "description": "Private research workflow",
                "shortDescription": null
            },
            "invocationPolicy": "explicitOnly"
        }]}),
    )
    .await;
    let ApiCommandResult::Capabilities(capabilities) = catalog_task.await.unwrap().unwrap() else {
        panic!("expected capabilities")
    };
    assert_eq!(capabilities[0].kind, CapabilityKindResource::Skill);

    let prewarm_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::CapabilityPrewarm(CapabilityPrewarmRequest {
                releases: vec![SkillReferenceResource {
                    id: "market-report".to_string(),
                    version: "1.0.0".to_string(),
                }],
            }))
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/prewarm");
    assert_eq!(
        request["params"],
        json!({"releases": [{"id": "market-report", "version": "1.0.0"}]})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"ready": [{"id": "market-report", "version": "1.0.0"}]}),
    )
    .await;
    let ApiCommandResult::CapabilityPrewarm(result) = prewarm_task.await.unwrap().unwrap() else {
        panic!("expected prewarm result")
    };
    assert_eq!(result.ready[0].id, "market-report");

    let list_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadList {
                cursor: None,
                limit: Some(25),
                archived: None,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    assert_eq!(
        request["params"],
        json!({"limit": 25, "useStateDbOnly": true})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::Threads(threads) = list_task.await.unwrap().unwrap() else {
        panic!("expected threads")
    };
    assert!(threads.data.is_empty());

    let start_task = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ThreadStart(start)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/provider/list");
    respond(&mut writer, &request["id"], provider_catalog()).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/start");
    let native_cwd = std::path::PathBuf::from(request["params"]["cwd"].as_str().unwrap());
    assert!(native_cwd.starts_with(std::fs::canonicalize(&workspace_root).unwrap()));
    assert_eq!(native_cwd.file_name().unwrap(), "w");
    assert_ne!(native_cwd, std::env::current_dir().unwrap());
    assert_eq!(
        request["params"]["threadSource"],
        "catalyst:quickstart:industry-report"
    );
    assert_eq!(
        request["params"]["config"],
        json!({
            "model_reasoning_effort": "high"
        })
    );
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model("thread-1", "deepseek/deepseek-v4-pro"),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/skills/thread/defaults/read");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    respond(
        &mut writer,
        &request["id"],
        json!({"threadId": "thread-1", "revision": 0, "skills": []}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/skills/thread/defaults/update");
    assert_eq!(
        request["params"],
        json!({
            "threadId": "thread-1", "expectedRevision": 0,
            "skills": [{"id": "market-report", "version": "1.0.0"}]
        })
    );
    respond(
        &mut writer,
        &request["id"],
        json!({
            "threadId": "thread-1", "revision": 1,
            "skills": [{"id": "market-report", "version": "1.0.0"}]
        }),
    )
    .await;
    let ApiCommandResult::Thread(resource) = start_task.await.unwrap().unwrap() else {
        panic!("expected thread")
    };
    assert_eq!(resource.id, "thread-1");
    assert_eq!(resource.model.as_deref(), Some("deepseek/deepseek-v4-pro"));
    assert_eq!(resource.model_provider, "catalyst");
    let registered = workspace_store
        .resolve_thread_root("thread-1")
        .unwrap()
        .unwrap();
    assert_eq!(registered.canonical_root, native_cwd);
    assert_eq!(
        registered.kind,
        catalyst_core_service::ThreadWorkspaceRootKind::ManagedWorkspace
    );

    let turn_request: TurnStartRequest = serde_json::from_value(json!({
        "prompt": "hello",
        "explicitSkills": [],
        "externalCapabilities": []
    }))
    .unwrap();
    let turn_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::TurnStart {
                client_request_id: "request-1".to_string(),
                thread_id: "thread-1".to_string(),
                request: turn_request,
            })
            .await
        }
    });
    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/read");
    respond(
        &mut writer,
        &placement["id"],
        json!({"placement": {
            "threadId": "thread-1", "target": {"type": "temporary"},
            "revision": 0, "updatedAt": 1
        }}),
    )
    .await;
    respond_turn_quota(&mut writer, &mut lines).await;
    let turn = read(&mut lines).await;
    assert_eq!(turn["method"], "catalyst/turn/start");
    assert_eq!(turn["params"]["explicitSkills"], json!([]));
    respond(
        &mut writer,
        &turn["id"],
        json!({
            "clientRequestId": "request-1", "threadId": "thread-1", "turnId": "turn-1",
            "presentation": {
                "turnId": "turn-1",
                "profile": {"type": "default"},
                "visibleSkills": [{"id": "market-report", "version": "1.0.0", "displayName": "Market Report"}],
                "selectedSkills": [{"id": "market-report", "version": "1.0.0", "displayName": "Market Report", "source": "explicit"}]
            },
            "input": {
                "clientRequestId": "request-1", "threadId": "thread-1", "turnId": "turn-1",
                "attachments": []
            }
        }),
    )
    .await;
    let ApiCommandResult::Turn(turn) = turn_task.await.unwrap().unwrap() else {
        panic!("expected turn")
    };
    assert_eq!(turn.turn_id, "turn-1");
    assert_eq!(turn.presentation.selected_skills[0].id, "market-report");

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"id": "approval-1", "method": "item/commandExecution/requestApproval", "params": {
                    "threadId": "thread-1", "turnId": "turn-1", "itemId": "command-1",
                    "startedAtMs": 1, "command": "cargo test", "cwd": "D:\\workspace"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while runtime.pending_interactions().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let interaction_id = serde_json::to_value(&runtime.pending_interactions()[0].id)
        .unwrap()
        .as_str()
        .unwrap()
        .to_string();
    let listed = port.execute(ApiCommand::InteractionList).await.unwrap();
    let ApiCommandResult::Interactions(listed) = listed else {
        panic!("expected authoritative interactions")
    };
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, interaction_id);
    let response = InteractionResponseRequest::Approval {
        decision: catalyst_local_api::ApprovalDecisionResource::Decline,
    };
    assert!(matches!(
        port.execute(ApiCommand::InteractionRespond {
            interaction_id: interaction_id.clone(),
            response,
        })
        .await
        .unwrap(),
        ApiCommandResult::Empty
    ));
    assert_eq!(
        read(&mut lines).await,
        json!({"id": "approval-1", "result": {"decision": "decline"}})
    );
    let error = port
        .execute(ApiCommand::InteractionRespond {
            interaction_id,
            response: InteractionResponseRequest::Approval {
                decision: catalyst_local_api::ApprovalDecisionResource::Decline,
            },
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "interaction_not_pending");
}

#[tokio::test]
async fn authoritative_thread_workspace_uses_project_root_and_commits_initial_placement() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let workspace_parent = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let project_root = std::fs::canonicalize(project.path()).unwrap();
    let workspace_store =
        ConversationWorkspaceStore::new(workspace_parent.path().join("conversation-workspaces-v1"));
    let port = LocalBackendCommandPort::new_with_workspace_store(
        runtime,
        account(true, Some(AccountAccessState::Active)),
        workspace_store.clone(),
    );
    let request: ThreadStartRequest = serde_json::from_value(json!({
        "ephemeral": false,
        "model": "deepseek/deepseek-v4-pro",
        "modelProvider": "catalyst",
        "initialPlacement": {"type": "projectRoot", "projectId": "project-1"},
        "skills": []
    }))
    .unwrap();

    let start = tokio::spawn(async move { port.execute(ApiCommand::ThreadStart(request)).await });
    let providers = read(&mut lines).await;
    assert_eq!(providers["method"], "catalyst/provider/list");
    respond(&mut writer, &providers["id"], provider_catalog()).await;

    let projects = tokio::time::timeout(Duration::from_secs(1), read(&mut lines))
        .await
        .expect("project placement must query authoritative projects");
    assert_eq!(projects["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &projects["id"],
        json!({"projects": [{
            "id": "project-1",
            "name": "Project",
            "root": project_root.to_string_lossy(),
            "createdAt": 1,
            "updatedAt": 1
        }]}),
    )
    .await;

    let native_start = read(&mut lines).await;
    assert_eq!(native_start["method"], "thread/start");
    assert_eq!(
        native_start["params"]["cwd"],
        project_root.to_string_lossy().as_ref()
    );
    respond(
        &mut writer,
        &native_start["id"],
        thread_with_runtime_model("thread-project", "deepseek/deepseek-v4-pro"),
    )
    .await;

    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/move");
    assert_eq!(
        placement["params"],
        json!({
            "threadId": "thread-project",
            "target": {"type": "projectRoot", "projectId": "project-1"},
            "expectedRevision": 0
        })
    );
    respond(
        &mut writer,
        &placement["id"],
        json!({
            "placement": {
                "threadId": "thread-project",
                "target": {"type": "projectRoot", "projectId": "project-1"},
                "revision": 1,
                "updatedAt": 1
            },
            "eventSequence": 1
        }),
    )
    .await;

    let ApiCommandResult::Thread(thread) = start.await.unwrap().unwrap() else {
        panic!("expected thread")
    };
    assert_eq!(thread.id, "thread-project");
    let registered = workspace_store
        .resolve_thread_root("thread-project")
        .unwrap()
        .unwrap();
    assert_eq!(registered.canonical_root, project_root);
    assert_eq!(
        registered.kind,
        catalyst_core_service::ThreadWorkspaceRootKind::ProjectWorkspace
    );
}

#[tokio::test]
async fn authoritative_thread_workspace_rolls_back_native_thread_when_placement_fails() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let workspace_parent = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let project_root = std::fs::canonicalize(project.path()).unwrap();
    let port = LocalBackendCommandPort::new_with_workspace_store(
        runtime,
        account(true, Some(AccountAccessState::Active)),
        ConversationWorkspaceStore::new(workspace_parent.path().join("conversation-workspaces-v1")),
    );
    let request: ThreadStartRequest = serde_json::from_value(json!({
        "ephemeral": false,
        "model": "deepseek/deepseek-v4-pro",
        "modelProvider": "catalyst",
        "initialPlacement": {"type": "projectRoot", "projectId": "project-1"},
        "skills": []
    }))
    .unwrap();

    let start = tokio::spawn(async move { port.execute(ApiCommand::ThreadStart(request)).await });
    let providers = read(&mut lines).await;
    respond(&mut writer, &providers["id"], provider_catalog()).await;

    let projects = read(&mut lines).await;
    respond(
        &mut writer,
        &projects["id"],
        json!({"projects": [{
            "id": "project-1", "name": "Project",
            "root": project_root.to_string_lossy(), "createdAt": 1, "updatedAt": 1
        }]}),
    )
    .await;

    let native_start = read(&mut lines).await;
    respond(
        &mut writer,
        &native_start["id"],
        thread_with_runtime_model("thread-orphan", "deepseek/deepseek-v4-pro"),
    )
    .await;

    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/move");
    writer
        .write_all(
            format!(
                "{}\n",
                json!({
                    "id": placement["id"],
                    "error": {"code": -32000, "message": "placement failed"}
                })
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let rollback = tokio::time::timeout(Duration::from_secs(1), read(&mut lines))
        .await
        .expect("a failed placement commit must delete the native thread");
    assert_eq!(rollback["method"], "thread/delete");
    assert_eq!(rollback["params"], json!({"threadId": "thread-orphan"}));
    respond(&mut writer, &rollback["id"], json!({})).await;

    let error = start.await.unwrap().unwrap_err();
    assert_eq!(error.code, "runtime_request_failed");
}

#[tokio::test]
async fn authoritative_thread_workspace_validates_task_membership_before_native_start() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let workspace_parent = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let project_root = std::fs::canonicalize(project.path()).unwrap();
    let port = LocalBackendCommandPort::new_with_workspace_store(
        runtime,
        account(true, Some(AccountAccessState::Active)),
        ConversationWorkspaceStore::new(workspace_parent.path().join("conversation-workspaces-v1")),
    );
    let request: ThreadStartRequest = serde_json::from_value(json!({
        "ephemeral": false,
        "model": "deepseek/deepseek-v4-pro",
        "modelProvider": "catalyst",
        "initialPlacement": {
            "type": "task", "projectId": "project-1", "taskId": "task-1"
        },
        "skills": []
    }))
    .unwrap();

    let start = tokio::spawn(async move { port.execute(ApiCommand::ThreadStart(request)).await });
    let providers = read(&mut lines).await;
    respond(&mut writer, &providers["id"], provider_catalog()).await;

    let projects = tokio::time::timeout(Duration::from_secs(1), read(&mut lines))
        .await
        .expect("task placement must query authoritative projects");
    assert_eq!(projects["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &projects["id"],
        json!({"projects": [{
            "id": "project-1", "name": "Project",
            "root": project_root.to_string_lossy(), "createdAt": 1, "updatedAt": 1
        }]}),
    )
    .await;

    let tasks = tokio::time::timeout(Duration::from_secs(1), read(&mut lines))
        .await
        .expect("task placement must validate authoritative task membership");
    assert_eq!(tasks["method"], "catalyst/task/list");
    assert_eq!(tasks["params"], json!({"projectId": "project-1"}));
    respond(
        &mut writer,
        &tasks["id"],
        json!({"tasks": [{
            "id": "task-1", "projectId": "project-1", "parentTaskId": null,
            "title": "Reports", "archivedAt": null, "createdAt": 1, "updatedAt": 1
        }]}),
    )
    .await;

    let native_start = read(&mut lines).await;
    assert_eq!(native_start["method"], "thread/start");
    assert_eq!(
        native_start["params"]["cwd"],
        project_root.to_string_lossy().as_ref()
    );
    respond(
        &mut writer,
        &native_start["id"],
        thread_with_runtime_model("thread-task", "deepseek/deepseek-v4-pro"),
    )
    .await;

    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/move");
    assert_eq!(
        placement["params"],
        json!({
            "threadId": "thread-task",
            "target": {"type": "task", "projectId": "project-1", "taskId": "task-1"},
            "expectedRevision": 0
        })
    );
    respond(
        &mut writer,
        &placement["id"],
        json!({
            "placement": {
                "threadId": "thread-task",
                "target": {
                    "type": "task", "projectId": "project-1", "taskId": "task-1"
                },
                "revision": 1,
                "updatedAt": 1
            },
            "eventSequence": 1
        }),
    )
    .await;

    assert!(matches!(
        start.await.unwrap().unwrap(),
        ApiCommandResult::Thread(_)
    ));
}
