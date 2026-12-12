use std::sync::Arc;

use catalyst_app_server_protocol::Model;
use catalyst_app_server_protocol::ModelProvider;
use catalyst_app_server_protocol::PROVIDER_LIST_METHOD;
use catalyst_app_server_protocol::ProviderListResponse;
use catalyst_app_server_protocol::SearchService;
use catalyst_runtime::control::CatalystControlService;

use crate::application::account::ports::AccountApi;

use super::router::CatalystRpcFuture;
use super::router::CatalystRpcHandler;
use super::support::credential_status;
use super::support::domain_error;
use super::support::ensure_no_params;
use super::support::serialize;

const METHODS: &[&str] = &[PROVIDER_LIST_METHOD];

pub(crate) struct ProviderController {
    control: Arc<CatalystControlService>,
    _account: Arc<dyn AccountApi>,
}

impl std::fmt::Debug for ProviderController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ProviderController")
            .finish_non_exhaustive()
    }
}

impl ProviderController {
    pub(crate) fn new(control: Arc<CatalystControlService>, account: Arc<dyn AccountApi>) -> Self {
        Self {
            control,
            _account: account,
        }
    }
}

impl CatalystRpcHandler for ProviderController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        _method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            ensure_no_params(params)?;
            let snapshot = self.control.provider_snapshot().map_err(domain_error)?;
            serialize(ProviderListResponse {
                default_model: snapshot.default_model,
                model_providers: snapshot
                    .model_providers
                    .into_iter()
                    .map(|provider| ModelProvider {
                        id: provider.id,
                        display_name: provider.display_name,
                        selectable: provider.selectable,
                        credential_status: credential_status(provider.credential_status),
                        models: provider
                            .models
                            .into_iter()
                            .map(|model| Model {
                                id: model.id,
                                display_name: model.display_name,
                            })
                            .collect(),
                    })
                    .collect(),
                search_services: snapshot
                    .search_services
                    .into_iter()
                    .map(|service| SearchService {
                        id: service.id,
                        display_name: service.display_name,
                        credential_status: credential_status(service.credential_status),
                    })
                    .collect(),
            })
        })
    }
}
