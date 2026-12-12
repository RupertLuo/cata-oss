use catalyst_app_server_protocol::CatalystRpcErrorData;
use catalyst_app_server_protocol::CredentialMutationResponse;
use catalyst_app_server_protocol::CredentialStatus;
use catalyst_runtime::credential_resolver::PrivateCredentialStatus;
use catalyst_runtime::credential_validation::CredentialMutationResult;
use catalyst_runtime::error::CatalystError;
use codex_app_server::AppServerRpcContext;
use codex_app_server::AppServerRpcTransportContext;
use codex_app_server_protocol::JSONRPCErrorError;
use serde::Serialize;
use serde::de::DeserializeOwned;

const SERVER_ERROR_CODE: i64 = -32000;
const INVALID_PARAMS_ERROR_CODE: i64 = -32602;
const METHOD_NOT_FOUND_ERROR_CODE: i64 = -32601;

pub(super) fn authorize(context: &AppServerRpcContext) -> Result<(), JSONRPCErrorError> {
    match context.transport {
        AppServerRpcTransportContext::Stdio
        | AppServerRpcTransportContext::UnixSocket
        | AppServerRpcTransportContext::LoopbackWebSocket { .. }
        | AppServerRpcTransportContext::AuthenticatedWebSocket => Ok(()),
        AppServerRpcTransportContext::InProcess | AppServerRpcTransportContext::RemoteControl => {
            Err(JSONRPCErrorError {
                code: SERVER_ERROR_CODE,
                message: "Catalyst private RPC is not authorized on this transport.".to_string(),
                data: Some(serde_json::json!({
                    "code": "private_rpc_not_authorized",
                    "action": "Use stdio, a Unix socket, loopback WebSocket, or authenticated WebSocket."
                })),
            })
        }
    }
}

pub(super) fn ensure_no_params(params: Option<serde_json::Value>) -> Result<(), JSONRPCErrorError> {
    match params {
        None | Some(serde_json::Value::Null) => Ok(()),
        Some(serde_json::Value::Object(values)) if values.is_empty() => Ok(()),
        Some(_) => Err(invalid_params()),
    }
}

pub(super) fn parse_params<T: DeserializeOwned>(
    params: Option<serde_json::Value>,
) -> Result<T, JSONRPCErrorError> {
    serde_json::from_value(params.unwrap_or(serde_json::Value::Null)).map_err(|_| invalid_params())
}

pub(super) fn serialize(value: impl Serialize) -> Result<serde_json::Value, JSONRPCErrorError> {
    serde_json::to_value(value).map_err(|_| internal_error())
}

pub(super) fn credential_status(status: PrivateCredentialStatus) -> CredentialStatus {
    match status {
        PrivateCredentialStatus::Missing => CredentialStatus::Missing,
        PrivateCredentialStatus::Verified => CredentialStatus::Verified,
        PrivateCredentialStatus::Unverified => CredentialStatus::Unverified,
        PrivateCredentialStatus::Managed => CredentialStatus::Managed,
        PrivateCredentialStatus::EnvironmentOverride => CredentialStatus::EnvironmentOverride,
    }
}

pub(super) fn mutation_response(result: CredentialMutationResult) -> CredentialMutationResponse {
    match result {
        CredentialMutationResult::Verified => CredentialMutationResponse::Verified,
        CredentialMutationResult::SavedUnverified { warning } => {
            CredentialMutationResponse::SavedUnverified { warning }
        }
    }
}

pub(super) fn domain_error(error: CatalystError) -> JSONRPCErrorError {
    let data = CatalystRpcErrorData {
        outcome: None,
        code: error.code().to_string(),
        action: error.action().map(str::to_string),
    };
    JSONRPCErrorError {
        code: SERVER_ERROR_CODE,
        message: error.message().to_string(),
        data: serde_json::to_value(data).ok(),
    }
}

pub(super) fn invalid_params() -> JSONRPCErrorError {
    JSONRPCErrorError {
        code: INVALID_PARAMS_ERROR_CODE,
        message: "Invalid Catalyst request params.".to_string(),
        data: None,
    }
}

pub(crate) fn method_not_found() -> JSONRPCErrorError {
    JSONRPCErrorError {
        code: METHOD_NOT_FOUND_ERROR_CODE,
        message: "Method not found.".to_string(),
        data: None,
    }
}

fn internal_error() -> JSONRPCErrorError {
    JSONRPCErrorError {
        code: SERVER_ERROR_CODE,
        message: "Catalyst could not complete the request.".to_string(),
        data: Some(serde_json::json!({
            "code": "internal_error",
            "action": "Try again."
        })),
    }
}
