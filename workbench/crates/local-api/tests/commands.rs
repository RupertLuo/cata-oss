use std::collections::BTreeMap;

use catalyst_local_api::{
    AccountLoginRequest, AccountLoginV2Request, AccountPasswordResetCompleteRequest,
    AccountPasswordResetStartRequest, AccountRedeemRequest, AccountRegisterRequest,
    AccountRegisterStartRequest, AccountRegisterVerifyRequest, AccountSnapshot,
    AccountUserResource, ApiCommand, ApprovalChoiceResource, ApprovalDecisionResource,
    ApprovalPersistenceMatchResource, ApprovalPersistenceScopeResource, CapabilityKindResource,
    CapabilityResource, ElicitationActionResource, ElicitationFieldKindResource,
    ElicitationFieldResource, ElicitationModeResource, ElicitationStringFormatResource,
    ExternalCapabilityResource, FileChangeResource, FileRootTargetResource,
    InteractionKindResource, InteractionResponseRequest, ItemDetailResource, ItemKindResource,
    ItemResource, ItemStateResource, NetworkPolicyActionResource, PendingInteractionResource,
    PermissionDecisionResource, PermissionGrantScopeResource, ReasoningEffortResource,
    SelectedSkillResource, SkillReferenceResource, ThreadDisplayMetadataResource,
    ThreadForkRequest, ThreadListRepresentationResource, ThreadListResource,
    ThreadMetadataListRequest, ThreadNameRequest, ThreadPinRequest, ThreadResource,
    ThreadRollbackRequest, ThreadStartRequest, ThreadSummaryListResource, ThreadSummaryResource,
    TurnInputResource, TurnPresentationResource, TurnResource, TurnStartRequest, TurnStartResource,
    TurnStateResource, TurnSteerRequest, UserInputOptionResource, UserInputQuestionResource,
    VisibleSkillResource,
};

#[test]
fn file_root_target_serializes_without_exposing_a_raw_root() {
    let target = FileRootTargetResource::ThreadWorkspace {
        thread_id: "thread-1".to_owned(),
    };
    assert_eq!(
        serde_json::to_value(target).unwrap(),
        serde_json::json!({ "type": "threadWorkspace", "threadId": "thread-1" }),
    );
}

#[test]
fn turn_start_accepts_permission_mode_overrides() {
    let request: TurnStartRequest = serde_json::from_value(serde_json::json!({
        "prompt": "check",
        "reasoningEffort": "high",
        "approvalPolicy": "onRequest",
        "approvalsReviewer": "autoReview",
        "sandbox": "workspaceWrite"
    }))
    .unwrap();
    let (_, _, approval, reviewer, sandbox, _, _, _) = request.into_parts();

    assert_eq!(
        approval,
        Some(catalyst_local_api::ApprovalPolicyResource::OnRequest)
    );
    assert_eq!(
        reviewer,
        Some(catalyst_local_api::ApprovalsReviewerResource::AutoReview)
    );
    assert_eq!(
        sandbox,
        Some(catalyst_local_api::SandboxModeResource::WorkspaceWrite)
    );
}

#[test]
fn max_reasoning_effort_round_trips_through_the_public_contract() {
    let effort: ReasoningEffortResource = serde_json::from_value(serde_json::json!("max"))
        .expect("max is a native DeepSeek reasoning effort");

    assert_eq!(effort, ReasoningEffortResource::Max);
    assert_eq!(effort.as_str(), "max");
    assert_eq!(
        serde_json::to_value(effort).unwrap(),
        serde_json::json!("max")
    );
}

#[test]
fn account_usage_resource_distinguishes_zero_from_unavailable() {
    let available = catalyst_local_api::AccountUsageResource {
        rate_limits: catalyst_local_api::RateLimitStatusResource::Available {
            primary: Some(catalyst_local_api::RateLimitWindowResource {
                used_percent: 0.0,
                window_duration_mins: Some(300),
                resets_at: Some(1_783_651_200),
            }),
            secondary: None,
        },
        token_usage: catalyst_local_api::TokenUsageStatusResource::Available {
            lifetime_tokens: Some(0),
            daily_usage_buckets: Some(vec![catalyst_local_api::TokenUsageDailyBucketResource {
                start_date: "2026-07-10".to_string(),
                tokens: 0,
            }]),
        },
        points: catalyst_local_api::PointsUsageStatusResource::Available {
            remaining_points: 6_820.0,
            granted_points: 10_000.0,
            resets_at: Some(1_787_587_200_000),
        },
    };
    assert_eq!(
        serde_json::to_value(available).unwrap(),
        serde_json::json!({
            "rateLimits": {
                "status": "available",
                "primary": {"usedPercent": 0.0, "windowDurationMins": 300, "resetsAt": 1783651200},
                "secondary": null
            },
            "tokenUsage": {
                "status": "available",
                "lifetimeTokens": 0,
                "dailyUsageBuckets": [{"startDate": "2026-07-10", "tokens": 0}]
            },
            "points": {
                "status": "available",
                "remainingPoints": 6820.0,
                "grantedPoints": 10000.0,
                "resetsAt": 1787587200000_i64
            }
        })
    );

    let unavailable = catalyst_local_api::AccountUsageResource::unavailable();
    assert_eq!(
        serde_json::to_value(unavailable).unwrap(),
        serde_json::json!({
            "rateLimits": {"status": "unavailable"},
            "tokenUsage": {"status": "unavailable"},
            "points": {"status": "unavailable"}
        })
    );
}

#[test]
fn context_usage_resource_exposes_only_native_status_fields() {
    let usage = catalyst_local_api::ContextUsageResource {
        active_context_tokens: 90_000,
        auto_compact_scope_tokens: 90_000,
        auto_compact_scope_limit: Some(115_200),
        full_context_window_limit: Some(128_000),
        tokens_until_compaction: Some(25_200),
    };
    assert_eq!(
        serde_json::to_value(usage).unwrap(),
        serde_json::json!({
            "activeContextTokens": 90000,
            "autoCompactScopeTokens": 90000,
            "autoCompactScopeLimit": 115200,
            "fullContextWindowLimit": 128000,
            "tokensUntilCompaction": 25200
        })
    );
}

#[test]
fn thread_management_requests_and_metadata_use_exact_public_shapes() {
    let name: ThreadNameRequest =
        serde_json::from_value(serde_json::json!({"name": "Research"})).unwrap();
    let pin: ThreadPinRequest =
        serde_json::from_value(serde_json::json!({"pinned": true})).unwrap();
    let fork: ThreadForkRequest =
        serde_json::from_value(serde_json::json!({"lastTurnId": "turn-1"})).unwrap();
    let rollback: ThreadRollbackRequest =
        serde_json::from_value(serde_json::json!({"numTurns": 1})).unwrap();
    let metadata: ThreadMetadataListRequest = serde_json::from_value(serde_json::json!({
        "threadIds": ["thread-1", "thread-2"]
    }))
    .unwrap();

    assert_eq!(name.name, "Research");
    assert!(pin.pinned);
    assert_eq!(fork.last_turn_id.as_deref(), Some("turn-1"));
    assert_eq!(rollback.num_turns, 1);
    assert_eq!(metadata.thread_ids.len(), 2);
    assert_eq!(
        serde_json::to_value(ThreadDisplayMetadataResource {
            thread_id: "thread-1".to_string(),
            pinned: true,
        })
        .unwrap(),
        serde_json::json!({"threadId": "thread-1", "pinned": true})
    );
}

#[test]
fn auto_compact_settings_resource_has_stable_threshold_and_scope_values() {
    let settings = catalyst_local_api::AutoCompactSettingsResource {
        enabled: true,
        threshold_tokens: Some(80_000),
        scope: catalyst_local_api::AutoCompactScopeResource::BodyAfterPrefix,
    };
    assert_eq!(
        serde_json::to_value(settings).unwrap(),
        serde_json::json!({
            "enabled": true,
            "thresholdTokens": 80000,
            "scope": "bodyAfterPrefix"
        })
    );
}

#[test]
fn account_forms_deserialize_and_debug_redacts_secrets() {
    let login: AccountLoginRequest = serde_json::from_value(serde_json::json!({
        "email": "user@example.com", "password": "password-secret"
    }))
    .unwrap();
    let debug = format!("{login:?}");
    assert!(!debug.contains("password-secret"));
    assert!(!debug.contains("user@example.com"));

    let register: AccountRegisterRequest = serde_json::from_value(serde_json::json!({
        "name": "User", "email": "user@example.com",
        "password": "password-secret", "inviteCode": "invite-secret"
    }))
    .unwrap();
    let debug = format!("{register:?}");
    assert!(!debug.contains("password-secret"));
    assert!(!debug.contains("invite-secret"));
    assert!(!debug.contains("user@example.com"));
    assert!(!debug.contains("User"));

    let redeem: AccountRedeemRequest =
        serde_json::from_value(serde_json::json!({"inviteCode": "invite-secret"})).unwrap();
    assert!(!format!("{redeem:?}").contains("invite-secret"));
}

#[test]
fn better_auth_account_commands_reject_unknown_fields_and_redact_secrets() {
    let register_start: AccountRegisterStartRequest = serde_json::from_value(serde_json::json!({
        "name": "User", "email": "user@example.com", "password": "register-password-secret"
    }))
    .unwrap();
    let register_verify: AccountRegisterVerifyRequest = serde_json::from_value(serde_json::json!({
        "email": "user@example.com", "otp": "register-otp-secret"
    }))
    .unwrap();
    let password_reset_start: AccountPasswordResetStartRequest =
        serde_json::from_value(serde_json::json!({"email": "user@example.com"})).unwrap();
    let password_reset_complete: AccountPasswordResetCompleteRequest =
        serde_json::from_value(serde_json::json!({
            "email": "user@example.com",
            "otp": "reset-otp-secret",
            "password": "reset-password-secret"
        }))
        .unwrap();
    let login_v2: AccountLoginV2Request = serde_json::from_value(serde_json::json!({
        "email": "user@example.com", "password": "login-password-secret"
    }))
    .unwrap();

    let debug = format!(
        "{:?}{:?}{:?}{:?}{:?}",
        ApiCommand::AccountRegisterStart(register_start),
        ApiCommand::AccountRegisterVerify(register_verify),
        ApiCommand::AccountPasswordResetStart(password_reset_start),
        ApiCommand::AccountPasswordResetComplete(password_reset_complete),
        ApiCommand::AccountLoginV2(login_v2),
    );
    for secret in [
        "User",
        "user@example.com",
        "register-password-secret",
        "register-otp-secret",
        "reset-otp-secret",
        "reset-password-secret",
        "login-password-secret",
    ] {
        assert!(!debug.contains(secret));
    }

    for forbidden in [
        "invite",
        "inviteCode",
        "attemptId",
        "deviceId",
        "deviceLabel",
        "devicePublicKey",
        "devicePrivateKey",
    ] {
        let mut value = serde_json::json!({
            "name": "User", "email": "user@example.com", "password": "secret"
        });
        value[forbidden] = serde_json::json!("forbidden");
        assert!(serde_json::from_value::<AccountRegisterStartRequest>(value).is_err());
    }
    assert!(
        serde_json::from_value::<AccountRegisterVerifyRequest>(serde_json::json!({
            "email": "user@example.com", "otp": "123456", "unknown": true
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<AccountPasswordResetStartRequest>(serde_json::json!({
            "email": "user@example.com", "unknown": true
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<AccountPasswordResetCompleteRequest>(serde_json::json!({
            "email": "user@example.com", "otp": "123456", "password": "secret", "unknown": true
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<AccountLoginV2Request>(serde_json::json!({
            "email": "user@example.com", "password": "secret", "unknown": true
        }))
        .is_err()
    );
}

#[test]
fn turn_start_request_keeps_prompt_out_of_debug() {
    let request: TurnStartRequest = serde_json::from_value(serde_json::json!({
        "prompt": "private prompt",
        "reasoningEffort": "xhigh",
        "explicitSkills": [{"id": "market-report", "version": "1.0.0"}],
        "externalCapabilities": [],
        "attachments": [{
            "name": "brief.pdf",
            "path": "/tmp/brief.pdf",
            "kind": "file"
        }]
    }))
    .unwrap();
    let debug = format!("{request:?}");
    assert!(!debug.contains("private prompt"));
    assert!(!debug.contains("/tmp/brief.pdf"));
    assert!(debug.contains("attachment_count"));
    let command = ApiCommand::TurnStart {
        client_request_id: "request-1".to_string(),
        thread_id: "thread-1".to_string(),
        request,
    };
    assert!(!format!("{command:?}").contains("private prompt"));
}

#[test]
fn turn_start_request_is_strict_about_unknown_fields() {
    let value = serde_json::json!({
        "prompt": "hello",
        "unknown": true
    });
    assert!(serde_json::from_value::<TurnStartRequest>(value).is_err());
    assert!(
        serde_json::from_value::<TurnStartRequest>(serde_json::json!({
            "prompt": "hello",
            "attachments": [{
                "name": "brief.pdf",
                "path": "/tmp/brief.pdf",
                "kind": "file",
                "contents": "must never cross this boundary"
            }]
        }))
        .is_err()
    );
}

#[test]
fn turn_steer_request_is_strict_and_keeps_prompt_out_of_debug() {
    let request: TurnSteerRequest = serde_json::from_value(serde_json::json!({
        "prompt": "private steer"
    }))
    .unwrap();
    assert!(!format!("{request:?}").contains("private steer"));
    assert!(
        serde_json::from_value::<TurnSteerRequest>(serde_json::json!({
            "prompt": "hello", "unknown": true
        }))
        .is_err()
    );
}

#[test]
fn thread_resource_serializes_unfiltered_reasoning_and_unknown_fallback() {
    let thread = ThreadResource {
        id: "thread-1".to_string(),
        name: None,
        preview: "hello".to_string(),
        ephemeral: false,
        model_provider: "deepseek".to_string(),
        model: None,
        reasoning_effort: Some(ReasoningEffortResource::Xhigh),
        cwd: "D:\\workspace".to_string(),
        thread_source: Some("catalyst:quickstart:industry-report".to_string()),
        updated_at: Some(1_700_000_006),
        recency_at: Some(1_700_000_005),
        turns: vec![TurnResource {
            input: None,
            id: "turn-1".to_string(),
            state: TurnStateResource::Completed,
            started_at: Some(1_700_000_000),
            completed_at: Some(1_700_000_006),
            duration_ms: Some(6_123),
            items: vec![
                ItemResource {
                    id: "reasoning-1".to_string(),
                    kind: ItemKindResource::Reasoning,
                    state: ItemStateResource::Completed,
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
                ItemResource {
                    id: "future-1".to_string(),
                    kind: ItemKindResource::Unknown,
                    state: ItemStateResource::Completed,
                    text: None,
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
                    diagnostic_code: Some("unsupported_item_type".to_string()),
                },
            ],
            error_message: None,
        }],
    };
    let value = serde_json::to_value(thread).unwrap();
    assert_eq!(value["threadSource"], "catalyst:quickstart:industry-report");
    assert_eq!(value["reasoningEffort"], "xhigh");
    assert_eq!(
        value["turns"][0]["items"][0]["reasoningSummary"][0],
        "summary"
    );
    assert_eq!(
        value["turns"][0]["items"][0]["reasoningContent"][0],
        "detail"
    );
    assert_eq!(
        value["turns"][0]["items"][1]["diagnosticCode"],
        "unsupported_item_type"
    );
    assert_eq!(value["turns"][0]["durationMs"], 6_123);
    assert_eq!(value["recencyAt"], 1_700_000_005);
}

#[test]
fn native_tool_resources_have_typed_safe_camel_case_details() {
    let resource = ItemResource {
        id: "mcp-1".to_string(),
        kind: ItemKindResource::McpToolCall,
        state: ItemStateResource::Completed,
        text: None,
        reasoning_summary: Vec::new(),
        reasoning_content: Vec::new(),
        command: None,
        cwd: None,
        output: Some("partial result".to_string()),
        exit_code: None,
        input_summary: Some("{\n  \"apiToken\": \"[REDACTED]\"\n}".to_string()),
        error_message: Some("request failed".to_string()),
        details: vec![ItemDetailResource {
            label: "Plugin".to_string(),
            value: "plugin-drive".to_string(),
        }],
        file_changes: vec![FileChangeResource {
            path: "src/lib.rs".to_string(),
            kind: "update".to_string(),
            diff: "+change".to_string(),
            move_path: None,
        }],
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
    };

    let value = serde_json::to_value(resource).unwrap();
    assert_eq!(value["kind"], "mcpToolCall");
    assert_eq!(
        value["inputSummary"],
        "{\n  \"apiToken\": \"[REDACTED]\"\n}"
    );
    assert_eq!(value["errorMessage"], "request failed");
    assert_eq!(
        value["details"][0],
        serde_json::json!({"label": "Plugin", "value": "plugin-drive"})
    );
    assert_eq!(value["fileChanges"][0]["path"], "src/lib.rs");
    assert_eq!(value["progressMessages"][0], "Connecting");
    let serialized = value.to_string();
    assert!(!serialized.contains("rawArguments"));
    assert!(!serialized.contains("_meta"));
    assert!(!serialized.contains("terminal-secret"));
}

#[test]
fn account_and_capability_resources_expose_only_public_metadata() {
    let account = AccountSnapshot::active_user(
        AccountUserResource {
            id: "user-1".to_string(),
            email: "user@example.com".to_string(),
            name: "User".to_string(),
            role: "developer".to_string(),
        },
        vec!["privateSkills".to_string()],
    );
    assert_eq!(
        serde_json::to_value(account).unwrap(),
        serde_json::json!({
            "authenticated": true,
            "access": "active",
            "accountEpoch": 0,
            "authoritySource": "live",
            "accountId": "user-1",
            "user": {
                "id": "user-1", "email": "user@example.com",
                "name": "User", "role": "developer"
            },
            "capabilities": ["privateSkills"]
        })
    );
    let capability = CapabilityResource {
        id: "market-report".to_string(),
        version: "1.0.0".to_string(),
        kind: CapabilityKindResource::Skill,
    };
    assert_eq!(
        serde_json::to_value(capability).unwrap(),
        serde_json::json!({"id": "market-report", "version": "1.0.0", "kind": "skill"})
    );

    let redacted = AccountSnapshot::active_user(
        AccountUserResource {
            id: "user-1".to_string(),
            email: "private@example.com".to_string(),
            name: "Private User".to_string(),
            role: "developer".to_string(),
        },
        Vec::new(),
    );
    assert!(!format!("{redacted:?}").contains("private@example.com"));
}

#[test]
fn request_resources_have_exact_camel_case_shapes() {
    let start: ThreadStartRequest = serde_json::from_value(serde_json::json!({
        "model": "deepseek-v4",
        "modelProvider": "deepseek",
        "initialPlacement": {"type": "temporary"},
        "approvalPolicy": "onRequest",
        "sandbox": "workspaceWrite",
        "threadSource": "catalyst:quickstart:industry-report",
        "ephemeral": false
    }))
    .unwrap();
    assert!(!start.ephemeral);
    assert_eq!(
        start.initial_placement,
        catalyst_local_api::PlacementTargetResource::Temporary
    );
    assert_eq!(
        start.thread_source.as_deref(),
        Some("catalyst:quickstart:industry-report")
    );
    assert!(
        serde_json::from_value::<ThreadStartRequest>(serde_json::json!({
            "ephemeral": false
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<ThreadStartRequest>(serde_json::json!({
            "ephemeral": false,
            "initialPlacement": {"type": "temporary"},
            "cwd": "/renderer/must/not/control/this"
        }))
        .is_err()
    );

    let approval: InteractionResponseRequest = serde_json::from_value(serde_json::json!({
        "type": "approval", "decision": "decline"
    }))
    .unwrap();
    assert_eq!(
        approval,
        InteractionResponseRequest::Approval {
            decision: ApprovalDecisionResource::Decline
        }
    );

    let mut answers = BTreeMap::new();
    answers.insert("question-1".to_string(), vec!["answer".to_string()]);
    assert_eq!(
        serde_json::to_value(InteractionResponseRequest::UserInput { answers }).unwrap(),
        serde_json::json!({
            "type": "userInput",
            "answers": {"question-1": ["answer"]}
        })
    );

    let skill = SkillReferenceResource {
        id: "skill-1".to_string(),
        version: "1.0.0".to_string(),
    };
    let external = ExternalCapabilityResource {
        plugin_id: "plugin-1".to_string(),
        version: "1.0.0".to_string(),
        capability_root_id: "root-1".to_string(),
    };
    assert_eq!(serde_json::to_value(skill).unwrap()["id"], "skill-1");
    assert_eq!(
        serde_json::to_value(external).unwrap()["capabilityRootId"],
        "root-1"
    );
}

#[test]
fn list_turn_presentation_and_interaction_resources_are_stable() {
    let list = ThreadListResource {
        data: Vec::new(),
        next_cursor: Some("cursor-2".to_string()),
    };
    assert_eq!(
        serde_json::to_value(list).unwrap(),
        serde_json::json!({"data": [], "nextCursor": "cursor-2"})
    );

    let summary = ThreadSummaryListResource {
        representation: ThreadListRepresentationResource::SummaryV1,
        data: vec![ThreadSummaryResource {
            id: "thread-1".to_string(),
            name: None,
            preview: "preview".to_string(),
            ephemeral: false,
            model_provider: "catalyst".to_string(),
            model: None,
            reasoning_effort: None,
            cwd: "/workspace".to_string(),
            thread_source: None,
            updated_at: None,
            recency_at: None,
        }],
        next_cursor: None,
    };
    assert_eq!(
        serde_json::to_value(summary).unwrap(),
        serde_json::json!({
            "representation": "summary.v1",
            "data": [{
                "id": "thread-1",
                "name": null,
                "preview": "preview",
                "ephemeral": false,
                "modelProvider": "catalyst",
                "cwd": "/workspace"
            }],
            "nextCursor": null
        })
    );

    let turn = TurnStartResource {
        client_request_id: "request-1".to_string(),
        thread_id: "thread-1".to_string(),
        turn_id: "turn-1".to_string(),
        presentation: TurnPresentationResource {
            visible_skills: vec![VisibleSkillResource {
                id: "skill-1".to_string(),
                version: "1.0.0".to_string(),
                display_name: "Skill One".to_string(),
            }],
            selected_skills: vec![SelectedSkillResource {
                id: "skill-1".to_string(),
                version: "1.0.0".to_string(),
                display_name: "Skill One".to_string(),
                source: "explicit".to_string(),
            }],
        },
        input: TurnInputResource {
            client_request_id: "request-1".to_string(),
            attachments: Vec::new(),
        },
    };
    assert_eq!(
        serde_json::to_value(turn).unwrap()["presentation"]["selectedSkills"][0]["source"],
        "explicit"
    );

    let interaction = PendingInteractionResource {
        id: "interaction-1".to_string(),
        expires_at_ms: 1_700_000_000_000,
        kind: InteractionKindResource::UserInput,
        thread_id: "thread-1".to_string(),
        turn_id: Some("turn-1".to_string()),
        item_id: Some("item-1".to_string()),
        command: None,
        cwd: None,
        reason: None,
        grant_root: None,
        questions: vec![UserInputQuestionResource {
            id: "question-1".to_string(),
            header: "Choice".to_string(),
            question: "Pick one".to_string(),
            is_other: false,
            is_secret: true,
            options: vec![UserInputOptionResource {
                label: "A".to_string(),
                description: "first".to_string(),
            }],
        }],
        requested_network: None,
        read_paths: Vec::new(),
        write_paths: Vec::new(),
        server_name: None,
        elicitation_mode: None,
        message: None,
        elicitation_fields: Vec::new(),
        url: None,
        approval_choices: Vec::new(),
        elicitation_renderable: None,
    };
    let value = serde_json::to_value(interaction).unwrap();
    assert_eq!(value["kind"], "userInput");
    assert_eq!(value["questions"][0]["isSecret"], true);
}

#[test]
fn secret_user_input_answers_are_redacted_from_debug() {
    let mut answers = BTreeMap::new();
    answers.insert("password".to_string(), vec!["answer-secret".to_string()]);
    let response = InteractionResponseRequest::UserInput { answers };
    assert!(!format!("{response:?}").contains("answer-secret"));
}

#[test]
fn permission_and_elicitation_resources_have_safe_exact_shapes() {
    let permission = PendingInteractionResource {
        id: "interaction-2".to_string(),
        expires_at_ms: 1_700_000_000_000,
        kind: InteractionKindResource::PermissionApproval,
        thread_id: "thread-1".to_string(),
        turn_id: Some("turn-1".to_string()),
        item_id: Some("permission-1".to_string()),
        command: None,
        cwd: Some(r"D:\workspace".to_string()),
        reason: Some("needs network".to_string()),
        grant_root: None,
        questions: Vec::new(),
        requested_network: Some(true),
        read_paths: vec![r"D:\shared".to_string()],
        write_paths: Vec::new(),
        server_name: None,
        elicitation_mode: None,
        message: None,
        elicitation_fields: Vec::new(),
        url: None,
        approval_choices: vec![ApprovalChoiceResource {
            id: "decline".to_string(),
            label: "Decline".to_string(),
            persistence_scope: None,
            persistence_match: None,
        }],
        elicitation_renderable: None,
    };
    let value = serde_json::to_value(permission).unwrap();
    assert_eq!(value["kind"], "permissionApproval");
    assert_eq!(value["requestedNetwork"], true);
    assert_eq!(value["expiresAtMs"], 1_700_000_000_000_i64);
    assert_eq!(value["approvalChoices"][0]["id"], "decline");
    assert!(value.get("rpcId").is_none());

    let persistent = serde_json::to_value(ApprovalChoiceResource {
        id: "acceptWithExecpolicyAmendment".to_string(),
        label: "Allow this command pattern".to_string(),
        persistence_scope: Some(ApprovalPersistenceScopeResource::ExecPolicy),
        persistence_match: Some(ApprovalPersistenceMatchResource::ExecPolicy {
            pattern: vec!["cargo".to_string(), "test".to_string()],
        }),
    })
    .unwrap();
    assert_eq!(persistent["persistenceScope"], "execPolicy");
    assert_eq!(
        persistent["persistenceMatch"],
        serde_json::json!({"type": "execPolicy", "pattern": ["cargo", "test"]})
    );
    assert_eq!(persistent.as_object().unwrap().len(), 4);

    let network = serde_json::to_value(ApprovalPersistenceMatchResource::NetworkPolicy {
        host: "example.com".to_string(),
        action: NetworkPolicyActionResource::Deny,
    })
    .unwrap();
    assert_eq!(
        network,
        serde_json::json!({
            "type": "networkPolicy", "host": "example.com", "action": "deny"
        })
    );

    let elicitation = PendingInteractionResource {
        id: "interaction-3".to_string(),
        expires_at_ms: 1_700_000_000_000,
        kind: InteractionKindResource::McpElicitation,
        thread_id: "thread-1".to_string(),
        turn_id: None,
        item_id: None,
        command: None,
        cwd: None,
        reason: None,
        grant_root: None,
        questions: Vec::new(),
        requested_network: None,
        read_paths: Vec::new(),
        write_paths: Vec::new(),
        server_name: Some("calendar".to_string()),
        elicitation_mode: Some(ElicitationModeResource::Form),
        message: Some("Choose a date".to_string()),
        elicitation_fields: vec![ElicitationFieldResource {
            id: "date".to_string(),
            title: "Date".to_string(),
            description: None,
            required: true,
            kind: ElicitationFieldKindResource::Text,
            options: Vec::new(),
            min_length: Some(10),
            max_length: Some(10),
            format: Some(ElicitationStringFormatResource::Date),
            minimum: None,
            maximum: None,
            min_items: None,
            max_items: None,
            default_value: Some(serde_json::json!("2026-07-10")),
        }],
        url: None,
        approval_choices: Vec::new(),
        elicitation_renderable: Some(true),
    };
    let value = serde_json::to_value(elicitation).unwrap();
    assert_eq!(value["kind"], "mcpElicitation");
    assert!(value.get("turnId").is_none());
    assert_eq!(value["elicitationFields"][0]["required"], true);
    assert_eq!(value["elicitationFields"][0]["minLength"], 10);
    assert_eq!(value["elicitationFields"][0]["format"], "date");
    assert_eq!(value["elicitationFields"][0]["defaultValue"], "2026-07-10");
    assert_eq!(value["elicitationRenderable"], true);
}

#[test]
fn permission_and_elicitation_response_dtos_are_strict_and_redacted() {
    let amendment: InteractionResponseRequest = serde_json::from_value(serde_json::json!({
        "type": "approval", "decision": "acceptWithExecpolicyAmendment"
    }))
    .unwrap();
    assert_eq!(
        amendment,
        InteractionResponseRequest::Approval {
            decision: ApprovalDecisionResource::AcceptWithExecpolicyAmendment,
        }
    );

    let permission: InteractionResponseRequest = serde_json::from_value(serde_json::json!({
        "type": "permission", "decision": "grant", "scope": "session"
    }))
    .unwrap();
    assert_eq!(
        permission,
        InteractionResponseRequest::Permission {
            decision: PermissionDecisionResource::Grant,
            scope: Some(PermissionGrantScopeResource::Session),
        }
    );

    let elicitation: InteractionResponseRequest = serde_json::from_value(serde_json::json!({
        "type": "elicitation", "action": "accept",
        "content": {"password": "sentinel-secret"}
    }))
    .unwrap();
    assert!(matches!(
        elicitation,
        InteractionResponseRequest::Elicitation {
            action: ElicitationActionResource::Accept,
            ..
        }
    ));
    assert!(!format!("{elicitation:?}").contains("sentinel-secret"));

    assert!(
        serde_json::from_value::<InteractionResponseRequest>(serde_json::json!({
            "type": "permission", "decision": "grant", "scope": "forever"
        }))
        .is_err()
    );
}

#[test]
fn interaction_response_union_rejects_unknown_and_decision_specific_fields() {
    let invalid = [
        serde_json::json!({"type": "approval", "decision": "decline", "content": {}}),
        serde_json::json!({"type": "userInput", "answers": {}, "scope": "turn"}),
        serde_json::json!({"type": "permission", "decision": "grant"}),
        serde_json::json!({"type": "permission", "decision": "decline", "scope": "turn"}),
        serde_json::json!({"type": "permission", "decision": "cancel", "permissions": {}}),
        serde_json::json!({"type": "elicitation", "action": "accept"}),
        serde_json::json!({"type": "elicitation", "action": "decline", "content": {}}),
        serde_json::json!({"type": "elicitation", "action": "cancel", "scope": "session"}),
    ];

    for value in invalid {
        assert!(
            serde_json::from_value::<InteractionResponseRequest>(value.clone()).is_err(),
            "unexpectedly accepted {value}"
        );
    }

    assert_eq!(
        serde_json::to_value(InteractionResponseRequest::Permission {
            decision: PermissionDecisionResource::Decline,
            scope: None,
        })
        .unwrap(),
        serde_json::json!({"type": "permission", "decision": "decline"})
    );
    assert_eq!(
        serde_json::to_value(InteractionResponseRequest::Elicitation {
            action: ElicitationActionResource::Cancel,
            content: BTreeMap::new(),
        })
        .unwrap(),
        serde_json::json!({"type": "elicitation", "action": "cancel"})
    );
}
