use super::*;

pub(super) fn map_owner_registry_error(_error: AccountOwnerRegistryError) -> ApiCommandError {
    ApiCommandError::stable(
        503,
        "account_owner_registry_unavailable",
        "Catalyst account-owned data is temporarily unavailable.",
        Some("Retry after checking the app-owned data directory."),
    )
}

pub(super) fn thread_not_found() -> ApiCommandError {
    ApiCommandError::stable(
        404,
        "thread_not_found",
        "The thread is not loaded.",
        Some("Load the thread and retry."),
    )
}

pub(super) fn artifact_not_found() -> ApiCommandError {
    ApiCommandError::stable(
        404,
        "artifact_not_found",
        "The requested Artifact is unavailable.",
        Some("Refresh the Artifact catalog and retry."),
    )
}

pub(super) fn workspace_owner_unavailable() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            503,
            "workspace_owner_unavailable",
            "Catalyst cannot safely determine which Product Account owns this workspace membership.",
            Some("Reconnect or restart Catalyst before using Projects or conversation groups."),
        ),
        true,
    )
}

pub(super) fn map_runtime_error(error: RuntimeError) -> ApiCommandError {
    match error {
        RuntimeError::Interaction(InteractionError::NotPending) => interaction_not_pending(),
        RuntimeError::Interaction(
            InteractionError::ResponseKindMismatch | InteractionError::InvalidResponse,
        ) => invalid_request("interaction response does not match the pending request"),
        RuntimeError::UnknownThread => ApiCommandError::stable(
            404,
            "thread_not_found",
            "The thread is not loaded.",
            Some("Load the thread and retry."),
        ),
        RuntimeError::Degraded => runtime_overloaded(None),
        RuntimeError::AccountChanged => ApiCommandError::stable(
            409,
            "account_changed",
            "The Catalyst account changed while usage was loading.",
            Some("Refresh authoritative account status and retry."),
        ),
        RuntimeError::HistoryRequestInvalid => ApiCommandError::stable(
            400,
            "thread_history_request_invalid",
            "The thread history request is invalid.",
            Some("Request between 1 and 100 turns."),
        ),
        RuntimeError::HistoryCursorInvalid => ApiCommandError::stable(
            409,
            "thread_history_cursor_invalid",
            "The thread history cursor is no longer valid.",
            Some("Keep the displayed history and reopen the conversation before loading more."),
        ),
        RuntimeError::PointsExhausted => with_retryability(
            ApiCommandError::stable(
                402,
                "points_exhausted",
                "Catalyst points are exhausted.",
                Some("Contact an administrator to adjust the balance or change the Plan."),
            ),
            false,
        ),
        RuntimeError::QuotaUnavailable => with_retryability(
            ApiCommandError::stable(
                503,
                "quota_unavailable",
                "Catalyst could not confirm the remaining points.",
                Some("Retry after the usage service recovers."),
            ),
            true,
        ),
        RuntimeError::Session(catalyst_codex_runtime_client::SessionError::PluginNotFound) => {
            ApiCommandError::stable(
                404,
                "plugin_not_found",
                "The Plugin is not available for installation.",
                Some("Refresh the Catalyst Plugin catalog and retry."),
            )
        }
        RuntimeError::Session(
            catalyst_codex_runtime_client::SessionError::PluginSourceAmbiguous,
        ) => ApiCommandError::stable(
            409,
            "plugin_source_ambiguous",
            "The Plugin has more than one installable source.",
            Some("Refresh the Catalyst Plugin catalog before retrying."),
        ),
        RuntimeError::Session(catalyst_codex_runtime_client::SessionError::Transport(error)) => {
            map_client_error(error)
        }
        RuntimeError::Session(catalyst_codex_runtime_client::SessionError::Incompatible(_)) => {
            runtime_protocol_invalid()
        }
        RuntimeError::Session(catalyst_codex_runtime_client::SessionError::InvalidResponse)
        | RuntimeError::ProjectionUnavailable => runtime_response_invalid(),
    }
}

pub(super) fn map_client_error(
    error: catalyst_codex_runtime_client::ClientError,
) -> ApiCommandError {
    use catalyst_codex_runtime_client::ClientError;

    match error {
        ClientError::InvalidExecutable
        | ClientError::InvalidPrivateSkillsRelease
        | ClientError::InvalidProviderCatalog
        | ClientError::Spawn => with_retryability(
            ApiCommandError::stable(
                503,
                "runtime_spawn_failed",
                "Catalyst Runtime could not be started.",
                Some("Check the Runtime installation and retry."),
            ),
            true,
        ),
        ClientError::Closed => with_retryability(
            ApiCommandError::stable(
                503,
                "runtime_connection_closed",
                "The Catalyst Runtime connection closed.",
                Some("Retry after the Runtime reconnects."),
            ),
            true,
        ),
        ClientError::Protocol | ClientError::AlreadyResponded => runtime_protocol_invalid(),
        ClientError::OutputLimitExceeded => with_retryability(
            ApiCommandError::stable(
                502,
                "runtime_output_limit_exceeded",
                "Catalyst Runtime exceeded the local output safety limit.",
                Some("Retry after the Runtime restarts."),
            ),
            true,
        ),
        ClientError::LocalAdmissionLimited => with_retryability(
            ApiCommandError::stable(
                503,
                "runtime_local_admission_limited",
                "Catalyst is temporarily at its local Runtime request capacity.",
                Some("Retry shortly."),
            ),
            true,
        ),
        ClientError::Timeout => with_retryability(
            ApiCommandError::stable(
                504,
                "runtime_timeout",
                "The Catalyst Runtime request timed out.",
                Some("Retry the request."),
            ),
            true,
        ),
        ClientError::Overloaded { diagnostic } => runtime_overloaded(Some(diagnostic)),
        ClientError::Remote { diagnostic, .. } => map_remote_diagnostic(diagnostic),
    }
}

pub(super) fn map_remote_diagnostic(
    diagnostic: catalyst_codex_runtime_client::RemoteErrorDiagnostic,
) -> ApiCommandError {
    if diagnostic.outcome_unknown
        && matches!(
            diagnostic.code.as_deref(),
            Some("native_turn_unavailable" | "artifact_storage_unavailable")
        )
    {
        return with_remote_diagnostic(
            with_retryability(
                ApiCommandError::stable(
                    502,
                    "operation_outcome_unknown",
                    "The operation may have completed, but its result could not be confirmed.",
                    Some(
                        "Check the original thread or destination before taking further action; do not repeat the operation with a new request ID.",
                    ),
                ),
                false,
            ),
            diagnostic,
        );
    }
    let discard_remote_details = matches!(
        diagnostic.code.as_deref(),
        Some(
            "INVALID_CREDENTIALS"
                | "REGISTRATION_CONFLICT"
                | "INVITE_INVALID"
                | "INVITE_EXPIRED"
                | "INVITE_REDEEMED"
                | "INVITE_REQUIRED"
                | "ACCOUNT_REVOKED"
                | "AUTH_REQUIRED"
                | "AUTH_SERVER_UNAVAILABLE"
                | "AUTHORIZATION_DENIED"
                | "INVALID_OR_EXPIRED_CODE"
                | "RATE_LIMITED"
                | "ACTIVATION_INCOMPLETE"
        )
    );
    let mapped = match diagnostic.code.as_deref() {
        Some("context_revision_conflict") => ApiCommandError::stable(
            409,
            "context_revision_conflict",
            "The frozen context changed before this update.",
            Some("Refresh authoritative context and preserve the local draft."),
        ),
        Some("turn_placement_invalid") => ApiCommandError::stable(
            409,
            "placement_revision_conflict",
            "The thread placement changed before the Turn started.",
            Some("Refresh the placement and retry the same Turn request."),
        ),
        Some("turn_context_unavailable") => ApiCommandError::stable(
            409,
            "context_unavailable",
            "The selected workspace context is unavailable.",
            Some("Refresh workspace context and retry."),
        ),
        Some("turn_no_active") => ApiCommandError::stable(
            409,
            "turn_no_active",
            "The active Turn completed before the additional input arrived.",
            Some("Start a new Turn with the preserved input."),
        ),
        Some("turn_active_changed") => ApiCommandError::stable(
            409,
            "turn_active_changed",
            "The active Turn changed before the additional input arrived.",
            Some("Refresh the conversation and retry the preserved input."),
        ),
        Some("active_turn_not_steerable") => ApiCommandError::stable(
            409,
            "active_turn_not_steerable",
            "The active Turn cannot accept additional input.",
            Some("Wait for the active operation to finish, then retry."),
        ),
        Some("private_skill_authorization_unavailable") => ApiCommandError::stable(
            403,
            "private_skill_authorization_unavailable",
            "Private Skill authorization is unavailable.",
            Some("Refresh the Catalyst account and retry."),
        ),
        Some("INVALID_CREDENTIALS") => with_retryability(
            ApiCommandError::stable(
                401,
                "invalid_credentials",
                "The email or password is incorrect.",
                Some("Check the credentials and retry."),
            ),
            true,
        ),
        Some("REGISTRATION_CONFLICT") => with_retryability(
            ApiCommandError::stable(
                409,
                "registration_conflict",
                "This email is already registered.",
                Some("Sign in with the existing account."),
            ),
            false,
        ),
        Some("INVITE_INVALID") => with_retryability(
            ApiCommandError::stable(
                422,
                "invite_invalid",
                "The invite code is invalid.",
                Some("Check the invite code and retry."),
            ),
            false,
        ),
        Some("INVITE_EXPIRED") => with_retryability(
            ApiCommandError::stable(
                410,
                "invite_expired",
                "The invite code has expired.",
                Some("Request a new invite code."),
            ),
            false,
        ),
        Some("INVITE_REDEEMED") => with_retryability(
            ApiCommandError::stable(
                409,
                "invite_redeemed",
                "The invite code has already been used.",
                Some("Sign in with the activated account."),
            ),
            false,
        ),
        Some("INVITE_REQUIRED") => invite_required(),
        Some("ACCOUNT_REVOKED") => with_retryability(
            ApiCommandError::stable(
                403,
                "account_revoked",
                "This account or device has been revoked.",
                Some("Contact your Catalyst administrator."),
            ),
            false,
        ),
        Some("AUTH_REQUIRED") => account_required(),
        Some("AUTH_SERVER_UNAVAILABLE") => with_retryability(
            ApiCommandError::stable(
                503,
                "auth_server_unavailable",
                "Catalyst authentication is unavailable.",
                Some("Retry after authentication service recovers."),
            ),
            true,
        ),
        Some("AUTHORIZATION_DENIED") => with_retryability(
            ApiCommandError::stable(
                403,
                "authorization_denied",
                "Catalyst account authorization was denied.",
                Some("Review account access or contact Catalyst support."),
            ),
            false,
        ),
        Some("INVALID_OR_EXPIRED_CODE") => with_retryability(
            ApiCommandError::stable(
                400,
                "invalid_or_expired_code",
                "The verification code is invalid or expired.",
                Some("Request a new verification code and retry."),
            ),
            false,
        ),
        Some("RATE_LIMITED") => with_retryability(
            ApiCommandError::stable(
                429,
                "account_rate_limited",
                "Too many Catalyst account requests were made.",
                Some("Wait briefly before retrying."),
            ),
            true,
        ),
        Some("ACTIVATION_INCOMPLETE") => with_retryability(
            ApiCommandError::stable(
                503,
                "activation_incomplete",
                "Account activation is temporarily incomplete.",
                Some("Wait briefly and try signing in again; contact support if it persists."),
            ),
            true,
        ),
        Some("CATALYST_CREDENTIAL_MISSING") => credential_not_found(),
        Some("CATALYST_CREDENTIAL_REJECTED") => ApiCommandError::stable(
            409,
            "credential_rejected",
            "Catalyst rejected this Credential mutation.",
            Some("Refresh Credential status and retry with an editable source."),
        ),
        Some("CATALYST_CREDENTIAL_STORE_UNAVAILABLE") => ApiCommandError::stable(
            503,
            "credential_store_unavailable",
            "Secure Credential storage is unavailable.",
            Some("Check the operating-system Credential store and retry."),
        ),
        Some("CATALYST_CREDENTIAL_VALIDATION_FAILED") => ApiCommandError::stable(
            502,
            "credential_validation_failed",
            "Catalyst could not validate the Credential.",
            Some("Retry after checking Provider availability."),
        ),
        Some("skill_defaults_revision_stale" | "plugin_grant_revision_stale") => {
            ApiCommandError::stable(
                409,
                "integration_revision_stale",
                "The integration selection revision is stale.",
                Some("Refresh authoritative integration state before retrying."),
            )
        }
        Some(code) => ApiCommandError {
            code: code.to_owned(),
            status: 502,
            message: diagnostic.message.clone().unwrap_or_else(|| {
                "Catalyst Runtime did not provide a specific failure reason.".to_owned()
            }),
            action: diagnostic.action.clone(),
            retryable: None,
            diagnostic: None,
        },
        None => with_retryability(
            ApiCommandError::stable(
                502,
                "runtime_request_failed",
                "Catalyst Runtime did not provide a specific failure reason.",
                Some("Retry the request after checking Runtime health."),
            ),
            true,
        ),
    };

    if discard_remote_details {
        mapped
    } else {
        with_remote_diagnostic(mapped, diagnostic)
    }
}

pub(super) fn with_remote_diagnostic(
    mut error: ApiCommandError,
    diagnostic: catalyst_codex_runtime_client::RemoteErrorDiagnostic,
) -> ApiCommandError {
    error.diagnostic = Some(ErrorDiagnosticResource::location_safe(
        "runtime",
        diagnostic.code,
        diagnostic.message,
        diagnostic.action,
    ));
    error
}

pub(super) fn with_retryability(mut error: ApiCommandError, retryable: bool) -> ApiCommandError {
    error.retryable = Some(retryable);
    error
}

pub(super) fn auth_server_unavailable() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            503,
            "auth_server_unavailable",
            "Catalyst authentication is unavailable.",
            Some("Retry after authentication service recovers."),
        ),
        true,
    )
}

pub(super) fn product_account_authority_unavailable() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            503,
            "product_account_authority_unavailable",
            "Catalyst account authority is temporarily unavailable.",
            Some("Reconnect to revalidate the Product Account before retrying."),
        ),
        true,
    )
}

pub(super) fn product_account_authority_storage_failed() -> ApiCommandError {
    ApiCommandError::stable(
        500,
        "product_account_authority_storage_failed",
        "Catalyst could not safely persist Product Account authority.",
        Some("Restart Catalyst after checking the local data directory."),
    )
}

#[cfg(feature = "mock-product-account")]
pub(super) fn mock_product_account_control_failed() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "mock_product_account_control_failed",
        "The development Product Account transition is unavailable.",
        Some("Use a valid transition from the external development controller."),
    )
}

#[cfg(feature = "mock-product-account")]
pub(super) fn mock_remote_capability_disabled() -> ApiCommandError {
    ApiCommandError::stable(
        403,
        "mock_product_account_remote_capability_disabled",
        "Remote and paid capabilities are disabled for this development Product Account.",
        None,
    )
}

pub(super) fn product_account_restart_required() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            503,
            "product_account_restart_required",
            "Catalyst revalidated the Product Account, but account-owned modules are not open in this process.",
            Some("Restart Catalyst to complete Product Account recovery."),
        ),
        false,
    )
}

pub(super) fn runtime_protocol_invalid() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            502,
            "runtime_protocol_invalid",
            "Catalyst Runtime returned an invalid protocol response.",
            Some("Retry after checking Runtime compatibility."),
        ),
        true,
    )
}

pub(super) fn runtime_overloaded(
    diagnostic: Option<catalyst_codex_runtime_client::RemoteErrorDiagnostic>,
) -> ApiCommandError {
    let error = with_retryability(
        ApiCommandError::stable(
            503,
            "runtime_overloaded",
            "Catalyst Runtime is overloaded.",
            Some("Retry shortly."),
        ),
        true,
    );
    match diagnostic {
        Some(diagnostic) => with_remote_diagnostic(error, diagnostic),
        None => error,
    }
}

pub(super) fn runtime_response_invalid() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            502,
            "runtime_response_invalid",
            "Catalyst Runtime returned an invalid response.",
            Some("Retry after checking Runtime health."),
        ),
        true,
    )
}

pub(super) fn account_required() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            401,
            "account_required",
            "Catalyst account sign-in is required.",
            Some("Sign in and retry."),
        ),
        false,
    )
}

pub(super) fn invite_required() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            403,
            "invite_required",
            "Catalyst account activation is required.",
            Some("Redeem an invite code and retry."),
        ),
        false,
    )
}

pub(super) fn credential_not_found() -> ApiCommandError {
    ApiCommandError::stable(
        404,
        "credential_not_found",
        "The selected Credential entry is unavailable.",
        Some("Refresh the Provider catalog and retry."),
    )
}

pub(super) fn credential_read_only() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "credential_read_only",
        "This Credential is managed outside Catalyst Workbench.",
        Some("Update the managed source or environment variable instead."),
    )
}

pub(super) fn provider_credential_owner_unavailable() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            503,
            "provider_credential_owner_unavailable",
            "Catalyst cannot safely determine which Product Account owns this Credential.",
            Some("Reconnect or restart Catalyst before using Provider Credentials."),
        ),
        true,
    )
}

pub(super) fn model_unavailable() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "model_unavailable",
        "The selected Catalyst model is unavailable.",
        Some("Refresh the Provider catalog and choose a verified model."),
    )
}

pub(super) fn conversation_workspace_unavailable() -> ApiCommandError {
    ApiCommandError::stable(
        503,
        "conversation_workspace_unavailable",
        "The conversation workspace could not be prepared.",
        Some("Retry after checking the app-owned data directory."),
    )
}

pub(super) fn map_conversation_workspace_error(
    _error: ConversationWorkspaceError,
) -> ApiCommandError {
    conversation_workspace_unavailable()
}

pub(super) fn map_workspace_file_error(error: WorkspaceFileError) -> ApiCommandError {
    let status = match &error {
        WorkspaceFileError::InvalidRequest | WorkspaceFileError::InvalidPath => 400,
        WorkspaceFileError::PathEscape | WorkspaceFileError::OutsideManagedRoot => 409,
        WorkspaceFileError::SnapshotUnavailable | WorkspaceFileError::Io(_) => 503,
    };
    ApiCommandError::stable(
        status,
        error.code(),
        "The conversation file workspace is unavailable.",
        Some("Refresh the conversation files and retry."),
    )
}

pub(super) fn project_root_unavailable() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "project_root_unavailable",
        "The Project root is unavailable.",
        Some("Reconnect the Project folder and retry."),
    )
}

pub(super) fn task_not_found() -> ApiCommandError {
    ApiCommandError::stable(
        404,
        "task_not_found",
        "The requested conversation group is unavailable.",
        Some("Refresh the Project conversation groups."),
    )
}

pub(super) fn project_not_found() -> ApiCommandError {
    ApiCommandError::stable(
        404,
        "project_not_found",
        "The requested Project is unavailable.",
        Some("Refresh the Project catalog."),
    )
}

pub(super) fn project_root_ambiguous() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "project_root_ambiguous",
        "The Project catalog contains an ambiguous root.",
        Some("Resolve duplicate Project roots and retry."),
    )
}

pub(super) fn invalid_search_result() -> ApiCommandError {
    ApiCommandError::stable(
        502,
        "runtime_response_invalid",
        "Catalyst returned an invalid workspace response.",
        Some("Refresh the workspace after checking runtime health."),
    )
}

pub(super) fn interaction_not_pending() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "interaction_not_pending",
        "The interaction is no longer pending.",
        Some("Refresh the current interaction list."),
    )
}

pub(super) fn plugin_policy_denied() -> ApiCommandError {
    ApiCommandError::stable(
        403,
        "plugin_policy_denied",
        "Catalyst policy does not allow this Plugin.",
        Some("Refresh the Catalyst Plugin catalog before retrying."),
    )
}

pub(super) fn account_changed() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "account_changed",
        "The Catalyst account changed during the request.",
        Some("Refresh authoritative account and integration state before retrying."),
    )
}

pub(super) fn skill_policy_denied() -> ApiCommandError {
    ApiCommandError::stable(
        403,
        "skill_policy_denied",
        "Catalyst policy does not allow this private Skill.",
        Some("Refresh the Catalyst private Skill catalog before retrying."),
    )
}

pub(super) fn invalid_request(message: &'static str) -> ApiCommandError {
    ApiCommandError::stable(
        400,
        "invalid_request",
        message,
        Some("Correct the request and retry."),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::RuntimeError;
    use catalyst_codex_runtime_client::{ClientError, RemoteErrorDiagnostic, SessionError};

    #[test]
    fn unknown_operation_outcome_disables_retry_without_losing_original_code() {
        for code in ["native_turn_unavailable", "artifact_storage_unavailable"] {
            let mut diagnostic = remote_diagnostic(code);
            let legacy = map_remote_diagnostic(diagnostic.clone());
            assert_eq!(legacy.code, code);
            diagnostic.outcome_unknown = true;
            let error = map_remote_diagnostic(diagnostic);
            assert_eq!(error.code, "operation_outcome_unknown");
            assert_eq!(error.retryable, Some(false));
            assert_eq!(error.diagnostic.unwrap().raw_code.as_deref(), Some(code));
        }
        let mut auth = remote_diagnostic("AUTH_REQUIRED");
        auth.outcome_unknown = true;
        assert_ne!(
            map_remote_diagnostic(auth).code,
            "operation_outcome_unknown"
        );
    }

    #[test]
    fn remote_workspace_codes_map_without_forwarding_internal_details() {
        let revision = map_remote_diagnostic(remote_diagnostic("context_revision_conflict"));
        assert_eq!(revision.code, "context_revision_conflict");
        assert_eq!(revision.status, 409);

        let placement = map_remote_diagnostic(remote_diagnostic("turn_placement_invalid"));
        assert_eq!(placement.code, "placement_revision_conflict");
        assert_eq!(placement.status, 409);

        let context = map_remote_diagnostic(remote_diagnostic("turn_context_unavailable"));
        assert_eq!(context.code, "context_unavailable");
        assert_eq!(context.status, 409);
    }

    #[test]
    fn remote_account_codes_map_exactly_and_discard_remote_details() {
        for (remote, local, status, message, action, retryable) in [
            (
                "INVALID_CREDENTIALS",
                "invalid_credentials",
                401,
                "The email or password is incorrect.",
                "Check the credentials and retry.",
                true,
            ),
            (
                "REGISTRATION_CONFLICT",
                "registration_conflict",
                409,
                "This email is already registered.",
                "Sign in with the existing account.",
                false,
            ),
            (
                "INVITE_INVALID",
                "invite_invalid",
                422,
                "The invite code is invalid.",
                "Check the invite code and retry.",
                false,
            ),
            (
                "INVITE_EXPIRED",
                "invite_expired",
                410,
                "The invite code has expired.",
                "Request a new invite code.",
                false,
            ),
            (
                "INVITE_REDEEMED",
                "invite_redeemed",
                409,
                "The invite code has already been used.",
                "Sign in with the activated account.",
                false,
            ),
            (
                "INVITE_REQUIRED",
                "invite_required",
                403,
                "Catalyst account activation is required.",
                "Redeem an invite code and retry.",
                false,
            ),
            (
                "ACCOUNT_REVOKED",
                "account_revoked",
                403,
                "This account or device has been revoked.",
                "Contact your Catalyst administrator.",
                false,
            ),
            (
                "AUTH_REQUIRED",
                "account_required",
                401,
                "Catalyst account sign-in is required.",
                "Sign in and retry.",
                false,
            ),
            (
                "AUTH_SERVER_UNAVAILABLE",
                "auth_server_unavailable",
                503,
                "Catalyst authentication is unavailable.",
                "Retry after authentication service recovers.",
                true,
            ),
            (
                "AUTHORIZATION_DENIED",
                "authorization_denied",
                403,
                "Catalyst account authorization was denied.",
                "Review account access or contact Catalyst support.",
                false,
            ),
            (
                "INVALID_OR_EXPIRED_CODE",
                "invalid_or_expired_code",
                400,
                "The verification code is invalid or expired.",
                "Request a new verification code and retry.",
                false,
            ),
            (
                "RATE_LIMITED",
                "account_rate_limited",
                429,
                "Too many Catalyst account requests were made.",
                "Wait briefly before retrying.",
                true,
            ),
            (
                "ACTIVATION_INCOMPLETE",
                "activation_incomplete",
                503,
                "Account activation is temporarily incomplete.",
                "Wait briefly and try signing in again; contact support if it persists.",
                true,
            ),
        ] {
            let error = map_remote_diagnostic(remote_diagnostic(remote));
            assert_eq!(error.code, local);
            assert_eq!(error.status, status);
            assert_eq!(error.message, message);
            assert_eq!(error.action.as_deref(), Some(action));
            assert_eq!(error.retryable, Some(retryable));
            assert!(error.diagnostic.is_none(), "{remote}");
            assert!(
                !error.message.contains("sanitized remote detail"),
                "{remote}"
            );
            assert!(
                !error
                    .action
                    .unwrap_or_default()
                    .contains("sanitized remote action"),
                "{remote}"
            );
        }
    }

    #[test]
    fn remote_unknown_safe_code_and_sanitized_details_are_preserved() {
        let diagnostic = RemoteErrorDiagnostic {
            outcome_unknown: false,
            code: Some("artifact_not_found".to_string()),
            message: Some("The requested artifact is unavailable.".to_string()),
            action: Some("Refresh the artifact catalog.".to_string()),
        };
        let error = map_remote_diagnostic(diagnostic.clone());

        assert_eq!(error.code, "artifact_not_found");
        assert_eq!(error.status, 502);
        assert_eq!(error.message, "The requested artifact is unavailable.");
        assert_eq!(error.action.as_deref(), diagnostic.action.as_deref());
        assert_eq!(error.retryable, None);
        let preserved = error.diagnostic.expect("remote diagnostic");
        assert_eq!(preserved.raw_code, diagnostic.code);
        assert_eq!(preserved.raw_message, diagnostic.message);
        assert_eq!(preserved.raw_action, diagnostic.action);
    }

    #[test]
    fn shared_safe_error_fixture_preserves_product_fields_and_discards_auth_diagnostic() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../local-api/tests/fixtures/safe-error-contract.json"
        ))
        .unwrap();
        let remote = &fixture["remoteDiagnostic"];
        let expected = &fixture["expectedStableBody"];
        let error = map_remote_diagnostic(RemoteErrorDiagnostic {
            outcome_unknown: false,
            code: remote["code"].as_str().map(str::to_owned),
            message: remote["message"].as_str().map(str::to_owned),
            action: remote["action"].as_str().map(str::to_owned),
        });

        assert_eq!(
            u64::from(error.status),
            expected["status"].as_u64().unwrap()
        );
        assert_eq!(error.code, expected["code"].as_str().unwrap());
        assert_eq!(error.message, expected["message"].as_str().unwrap());
        assert_eq!(error.action.as_deref(), expected["action"].as_str());
        assert_eq!(error.retryable, expected["retryable"].as_bool());
        assert!(error.diagnostic.is_none());
    }

    #[test]
    fn future_product_text_stays_exact_while_its_nested_diagnostic_is_location_safe() {
        let message = "The provider failed at /Users/Synthetic/private.txt.";
        let action = "Review https://private.example/account and retry.";
        let error = map_remote_diagnostic(RemoteErrorDiagnostic {
            outcome_unknown: false,
            code: Some("FUTURE_PROVIDER_FAILURE".to_owned()),
            message: Some(message.to_owned()),
            action: Some(action.to_owned()),
        });

        assert_eq!(error.code, "FUTURE_PROVIDER_FAILURE");
        assert_eq!(error.message, message);
        assert_eq!(error.action.as_deref(), Some(action));
        assert_eq!(error.retryable, None);
        let diagnostic = error.diagnostic.unwrap();
        assert_eq!(
            diagnostic.raw_message.as_deref(),
            Some("The provider failed at [PATH]")
        );
        assert_eq!(
            diagnostic.raw_action.as_deref(),
            Some("Review [REDACTED] and retry.")
        );
    }

    #[test]
    fn remote_unknown_safe_code_without_message_uses_the_exact_fallback() {
        let diagnostic = RemoteErrorDiagnostic {
            outcome_unknown: false,
            code: Some("artifact_not_found".to_string()),
            message: None,
            action: Some("Refresh the artifact catalog.".to_string()),
        };
        let error = map_remote_diagnostic(diagnostic.clone());

        assert_eq!(error.code, "artifact_not_found");
        assert_eq!(error.status, 502);
        assert_eq!(
            error.message,
            "Catalyst Runtime did not provide a specific failure reason."
        );
        assert_eq!(error.action.as_deref(), diagnostic.action.as_deref());
        assert_eq!(error.retryable, None);
        let preserved = error.diagnostic.expect("remote diagnostic");
        assert_eq!(preserved.source, "runtime");
        assert_eq!(preserved.raw_code, diagnostic.code);
        assert_eq!(preserved.raw_message, None);
        assert_eq!(preserved.raw_action, diagnostic.action);
    }

    #[test]
    fn remote_diagnostic_without_safe_code_uses_the_exact_product_fallback() {
        let diagnostic = RemoteErrorDiagnostic {
            outcome_unknown: false,
            code: None,
            message: Some("Sanitized Runtime failure.".to_string()),
            action: Some("Retry from Runtime.".to_string()),
        };
        let error = map_remote_diagnostic(diagnostic.clone());

        assert_eq!(error.code, "runtime_request_failed");
        assert_eq!(error.status, 502);
        assert_eq!(
            error.message,
            "Catalyst Runtime did not provide a specific failure reason."
        );
        assert_eq!(
            error.action.as_deref(),
            Some("Retry the request after checking Runtime health.")
        );
        assert_eq!(error.retryable, Some(true));
        let preserved = error.diagnostic.expect("remote diagnostic");
        assert_eq!(preserved.source, "runtime");
        assert_eq!(preserved.raw_code, None);
        assert_eq!(preserved.raw_message, diagnostic.message);
        assert_eq!(preserved.raw_action, diagnostic.action);
    }

    #[test]
    fn remote_transport_variants_map_to_distinct_product_codes() {
        for (client_error, product_code) in [
            (ClientError::InvalidExecutable, "runtime_spawn_failed"),
            (
                ClientError::InvalidPrivateSkillsRelease,
                "runtime_spawn_failed",
            ),
            (ClientError::Spawn, "runtime_spawn_failed"),
            (ClientError::Closed, "runtime_connection_closed"),
            (ClientError::Protocol, "runtime_protocol_invalid"),
            (ClientError::AlreadyResponded, "runtime_protocol_invalid"),
            (
                ClientError::OutputLimitExceeded,
                "runtime_output_limit_exceeded",
            ),
            (
                ClientError::LocalAdmissionLimited,
                "runtime_local_admission_limited",
            ),
            (ClientError::Timeout, "runtime_timeout"),
        ] {
            let error =
                map_runtime_error(RuntimeError::Session(SessionError::Transport(client_error)));
            assert_eq!(error.code, product_code);
            assert_eq!(error.retryable, Some(true));
            assert!(error.diagnostic.is_none());
        }

        let diagnostic = RemoteErrorDiagnostic {
            outcome_unknown: false,
            code: Some("server_busy".to_string()),
            message: Some("Runtime capacity is temporarily exhausted.".to_string()),
            action: Some("Retry shortly.".to_string()),
        };
        let error = map_runtime_error(RuntimeError::Session(SessionError::Transport(
            ClientError::Overloaded {
                diagnostic: diagnostic.clone(),
            },
        )));
        assert_eq!(error.code, "runtime_overloaded");
        assert_eq!(error.retryable, Some(true));
        let preserved = error.diagnostic.expect("overload diagnostic");
        assert_eq!(preserved.raw_code, diagnostic.code);
        assert_eq!(preserved.raw_message, diagnostic.message);
        assert_eq!(preserved.raw_action, diagnostic.action);

        for (runtime_error, product_code) in [
            (
                RuntimeError::Session(SessionError::Incompatible("protocolVersion")),
                "runtime_protocol_invalid",
            ),
            (
                RuntimeError::Session(SessionError::InvalidResponse),
                "runtime_response_invalid",
            ),
            (
                RuntimeError::ProjectionUnavailable,
                "runtime_response_invalid",
            ),
            (RuntimeError::Degraded, "runtime_overloaded"),
        ] {
            let error = map_runtime_error(runtime_error);
            assert_eq!(error.code, product_code);
            assert_eq!(error.retryable, Some(true));
            assert!(error.diagnostic.is_none());
        }
    }

    #[test]
    fn quota_gate_errors_map_to_stable_product_codes() {
        let exhausted = map_runtime_error(RuntimeError::PointsExhausted);
        assert_eq!(exhausted.status, 402);
        assert_eq!(exhausted.code, "points_exhausted");
        assert_eq!(exhausted.retryable, Some(false));

        let unavailable = map_runtime_error(RuntimeError::QuotaUnavailable);
        assert_eq!(unavailable.status, 503);
        assert_eq!(unavailable.code, "quota_unavailable");
        assert_eq!(unavailable.retryable, Some(true));
    }

    fn remote_diagnostic(code: &str) -> RemoteErrorDiagnostic {
        RemoteErrorDiagnostic {
            outcome_unknown: false,
            code: Some(code.to_string()),
            message: Some("sanitized remote detail".to_string()),
            action: Some("sanitized remote action".to_string()),
        }
    }

    #[test]
    fn credential_remote_codes_map_to_explicit_secret_safe_errors() {
        for (remote, local, status) in [
            ("AUTH_REQUIRED", "account_required", 401),
            ("INVITE_REQUIRED", "invite_required", 403),
            ("CATALYST_CREDENTIAL_MISSING", "credential_not_found", 404),
            ("CATALYST_CREDENTIAL_REJECTED", "credential_rejected", 409),
            (
                "CATALYST_CREDENTIAL_STORE_UNAVAILABLE",
                "credential_store_unavailable",
                503,
            ),
            (
                "CATALYST_CREDENTIAL_VALIDATION_FAILED",
                "credential_validation_failed",
                502,
            ),
        ] {
            let error = map_remote_diagnostic(remote_diagnostic(remote));
            assert_eq!(error.code, local);
            assert_eq!(error.status, status);
            assert!(!error.message.contains(remote));
            assert!(!error.action.unwrap_or_default().contains(remote));
        }
    }
}
