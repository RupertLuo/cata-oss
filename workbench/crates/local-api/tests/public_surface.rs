use catalyst_local_api::API_VERSION;
use catalyst_local_api::ppt_pro::PptProPort;
use catalyst_local_api::{
    AccountLoginRequest, AccountUsageResource, ArtifactContentResource, CapabilityPrewarmRequest,
    CredentialStoreRequest, FileRootTargetResource, IntegrationCatalogResource,
    InteractionResponseRequest, LauncherResource, McpServerUpsertRequest, PlacementMoveRequest,
    PlacementResource, PlacementTargetResource, ProjectOpenRequest, ProjectResource,
    ProviderCatalogResource, TaskArchiveRequest, TaskArchiveStrategyResource, TaskCreateRequest,
    TaskMoveRequest, TaskRenameRequest, TaskResource, ThreadStartRequest,
};

#[test]
fn local_api_has_a_versioned_public_contract() {
    assert_eq!(API_VERSION, "v1");
}

#[test]
fn content_ports_keep_product_and_tab_namespaces() {
    fn assert_port<T: ?Sized + Send + Sync>() {}

    assert_port::<dyn PptProPort>();
}

#[test]
fn workspace_contract_types_remain_available_at_the_crate_root() {
    fn assert_public<T>() {}

    assert_public::<ProjectResource>();
    assert_public::<ProjectOpenRequest>();
    assert_public::<TaskResource>();
    assert_public::<TaskCreateRequest>();
    assert_public::<TaskRenameRequest>();
    assert_public::<TaskMoveRequest>();
    assert_public::<TaskArchiveStrategyResource>();
    assert_public::<TaskArchiveRequest>();
    assert_public::<PlacementTargetResource>();
    assert_public::<PlacementResource>();
    assert_public::<PlacementMoveRequest>();
}

#[test]
fn split_command_contract_types_remain_available_at_the_crate_root() {
    fn assert_public<T>() {}

    assert_public::<AccountLoginRequest>();
    assert_public::<AccountUsageResource>();
    assert_public::<ProviderCatalogResource>();
    assert_public::<CredentialStoreRequest>();
    assert_public::<IntegrationCatalogResource>();
    assert_public::<McpServerUpsertRequest>();
    assert_public::<FileRootTargetResource>();
    assert_public::<LauncherResource>();
    assert_public::<ArtifactContentResource>();
    assert_public::<CapabilityPrewarmRequest>();
    assert_public::<ThreadStartRequest>();
    assert_public::<InteractionResponseRequest>();
}

#[test]
fn command_execution_ports_remain_available_at_the_crate_root() {
    use catalyst_local_api::{
        AccountMutationLease, AccountMutationLeaseFuture, AccountMutationLeasePort,
        ApiCommandAuthorityValidationFuture, ApiCommandBatchFuture, ApiCommandCorrelationFuture,
        ApiCommandFuture, ApiCommandPort, ExpectedAccountAuthority,
    };

    fn assert_public<T: ?Sized>() {}
    fn assert_port<T: ?Sized + Send + Sync>() {}

    assert_port::<dyn ApiCommandPort>();
    assert_port::<dyn AccountMutationLeasePort>();
    assert_public::<dyn AccountMutationLease>();
    assert_public::<AccountMutationLeaseFuture<'static>>();
    assert_public::<ApiCommandFuture<'static>>();
    assert_public::<ApiCommandBatchFuture<'static>>();
    assert_public::<ApiCommandCorrelationFuture<'static>>();
    assert_public::<ApiCommandAuthorityValidationFuture<'static>>();
    assert_public::<ExpectedAccountAuthority>();
}

#[test]
fn api_state_and_router_remain_available_at_the_crate_root() {
    use catalyst_local_api::{
        ApiState, BootstrapSnapshot, EventJournal, ProductSnapshot, RequestAuthenticator,
        build_router,
    };

    fn assert_shared_state<T: Clone + Send + Sync>() {}

    assert_shared_state::<ApiState>();
    let _: fn(RequestAuthenticator, BootstrapSnapshot, ProductSnapshot, EventJournal) -> ApiState =
        ApiState::new;
    let _: fn(ApiState) -> axum::Router = build_router;
}
