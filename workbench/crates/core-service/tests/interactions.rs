use std::collections::BTreeMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use catalyst_codex_runtime_client::RpcId;
use catalyst_core_service::{
    ApprovalDecision, ApprovalPersistenceScopeView, ElicitationAnswers, ElicitationDecision,
    InteractionError, InteractionKind, InteractionRegistry, InteractionResponse,
    PermissionDecision, PermissionGrantScope, UserInputAnswers,
};
use catalyst_protocol::{
    ApprovalChoice, ApprovalPersistenceMatch, CommandApprovalRequest, ElicitationField,
    ElicitationFieldKind, ElicitationMode, ElicitationStringFormat, FileApprovalRequest,
    InteractionRequest, McpElicitationRequest, NetworkPolicyAction, PermissionApprovalRequest,
    PermissionSummary, UserInputOption, UserInputQuestion, UserInputRequest,
};
use serde_json::json;

fn command() -> InteractionRequest {
    InteractionRequest::CommandApproval(CommandApprovalRequest {
        thread_id: "thread-1".to_string(),
        turn_id: "turn-1".to_string(),
        item_id: "item-1".to_string(),
        command: Some("cargo test".to_string()),
        cwd: Some(r"D:\workspace".to_string()),
        reason: Some("run tests".to_string()),
        approval_choices: ApprovalChoice::standard(),
        additional_permissions: PermissionSummary {
            requested_network: Some(true),
            read_paths: Vec::new(),
            write_paths: vec![r"D:\reports".to_string()],
        },
    })
}

fn file() -> InteractionRequest {
    InteractionRequest::FileApproval(FileApprovalRequest {
        thread_id: "thread-1".to_string(),
        turn_id: "turn-1".to_string(),
        item_id: "item-2".to_string(),
        reason: Some("write report".to_string()),
        grant_root: Some(r"D:\workspace".to_string()),
    })
}

fn user_input() -> InteractionRequest {
    InteractionRequest::UserInput(UserInputRequest {
        thread_id: "thread-1".to_string(),
        turn_id: "turn-1".to_string(),
        item_id: "item-3".to_string(),
        auto_resolution_ms: Some(60_000),
        questions: vec![UserInputQuestion {
            id: "choice".to_string(),
            header: "Choice".to_string(),
            question: "Pick one".to_string(),
            is_other: false,
            is_secret: false,
            options: Some(vec![UserInputOption {
                label: "A".to_string(),
                description: "first".to_string(),
            }]),
        }],
    })
}

fn permission() -> InteractionRequest {
    InteractionRequest::PermissionApproval(PermissionApprovalRequest {
        thread_id: "thread-1".to_string(),
        turn_id: "turn-1".to_string(),
        item_id: "permission-1".to_string(),
        cwd: r"D:\workspace".to_string(),
        reason: Some("needs network".to_string()),
        requested_network: Some(true),
        read_paths: vec![r"D:\shared".to_string()],
        write_paths: Vec::new(),
        requested_permissions: json!({
            "network": {"enabled": true},
            "fileSystem": {"read": ["D:\\shared"], "write": null, "entries": null}
        }),
    })
}

fn elicitation() -> InteractionRequest {
    InteractionRequest::McpElicitation(McpElicitationRequest {
        thread_id: "thread-1".to_string(),
        turn_id: Some("turn-1".to_string()),
        server_name: "calendar".to_string(),
        mode: ElicitationMode::Form,
        message: "Choose a date".to_string(),
        fields: vec![ElicitationField {
            id: "date".to_string(),
            title: "Date".to_string(),
            description: None,
            required: true,
            kind: ElicitationFieldKind::Text,
            options: Vec::new(),
            min_length: None,
            max_length: None,
            format: None,
            minimum: None,
            maximum: None,
            min_items: None,
            max_items: None,
            default_value: None,
        }],
        url: None,
        renderable: true,
    })
}

#[test]
fn public_views_are_safe_and_original_rpc_ids_stay_internal() {
    let now = Instant::now();
    let mut registry = InteractionRegistry::default();
    let command_view = registry
        .register(RpcId::String("private-rpc-id".to_string()), command(), now)
        .unwrap();
    let file_view = registry.register(RpcId::Integer(23), file(), now).unwrap();
    let input_view = registry
        .register(RpcId::Integer(24), user_input(), now)
        .unwrap();

    assert_eq!(command_view.kind, InteractionKind::CommandApproval);
    assert_eq!(command_view.command.as_deref(), Some("cargo test"));
    assert_eq!(file_view.kind, InteractionKind::FileApproval);
    assert_eq!(input_view.kind, InteractionKind::UserInput);
    assert_eq!(input_view.questions.len(), 1);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    assert!(input_view.expires_at_ms >= now_ms + 59_000);
    let public_json = serde_json::to_string(&registry.pending()).unwrap();
    assert!(!public_json.contains("private-rpc-id"));
    assert!(!public_json.contains("\"23\""));

    let completed = registry
        .complete(
            &command_view.id,
            InteractionResponse::Approval(ApprovalDecision::Decline),
        )
        .unwrap();
    assert_eq!(
        completed.rpc_id,
        RpcId::String("private-rpc-id".to_string())
    );
    assert_eq!(completed.result, json!({"decision": "decline"}));
}

#[test]
fn completion_is_at_most_once_and_wrong_response_kind_does_not_consume() {
    let mut registry = InteractionRegistry::default();
    let view = registry
        .register(RpcId::Integer(7), command(), Instant::now())
        .unwrap();
    let answers = UserInputAnswers::new(BTreeMap::from([(
        "choice".to_string(),
        vec!["A".to_string()],
    )]));
    assert_eq!(
        registry
            .complete(&view.id, InteractionResponse::UserInput(answers))
            .unwrap_err(),
        InteractionError::ResponseKindMismatch
    );
    let completed = registry
        .complete(
            &view.id,
            InteractionResponse::Approval(ApprovalDecision::AcceptForSession),
        )
        .unwrap();
    assert_eq!(completed.result, json!({"decision": "acceptForSession"}));
    assert_eq!(
        registry
            .complete(
                &view.id,
                InteractionResponse::Approval(ApprovalDecision::Accept)
            )
            .unwrap_err(),
        InteractionError::NotPending
    );
}

#[test]
fn resolved_before_request_is_tombstoned_and_suppresses_late_registration() {
    let mut registry = InteractionRegistry::default();
    let rpc_id = RpcId::String("request-race".to_string());

    assert!(!registry.resolve_rpc(&rpc_id, Instant::now()));
    assert!(
        registry
            .register(rpc_id, command(), Instant::now())
            .is_none()
    );
    assert!(registry.pending().is_empty());
}

#[test]
fn resolved_before_request_tombstones_expire_by_ttl_not_count() {
    let mut registry = InteractionRegistry::default();
    let base = Instant::now();

    // Far more than the old fixed cap of 256, all within the TTL window: every tombstone is retained,
    // so a late register is still suppressed. A fixed-count cap would have evicted the oldest (id 0)
    // and let it resurrect as a ghost pending — the bug this replaces.
    for id in 0..500 {
        assert!(!registry.resolve_rpc(&RpcId::Integer(id), base));
    }
    assert!(
        registry
            .register(RpcId::Integer(0), command(), base)
            .is_none()
    );

    // Once the TTL elapses, the next resolve sweeps the stale tombstones, so a late register for a
    // previously tombstoned id is accepted again (bounded by time, not count).
    let later = base + Duration::from_secs(31);
    registry.resolve_rpc(&RpcId::Integer(9999), later);
    assert!(
        registry
            .register(RpcId::Integer(1), command(), later)
            .is_some()
    );
}

#[test]
fn timeout_and_disconnect_fail_closed() {
    let now = Instant::now();
    let mut registry = InteractionRegistry::with_timeout(Duration::from_secs(5));
    registry.register(RpcId::Integer(1), command(), now);
    registry.register(RpcId::Integer(2), file(), now);
    registry.register(RpcId::Integer(3), user_input(), now);

    assert!(registry.expire(now + Duration::from_secs(4)).is_empty());
    let expired = registry.expire(now + Duration::from_secs(6));
    assert_eq!(expired.len(), 3);
    assert_eq!(expired[0].result, json!({"decision": "decline"}));
    assert_eq!(expired[1].result, json!({"decision": "decline"}));
    assert_eq!(expired[2].result, json!({"answers": {}}));
    assert!(registry.pending().is_empty());

    registry.register(RpcId::Integer(4), command(), now);
    registry.register(RpcId::Integer(5), user_input(), now);
    let disconnected = registry.drain_rejections();
    assert_eq!(disconnected.len(), 2);
    assert!(disconnected.iter().all(|work| {
        work.result == json!({"decision": "decline"}) || work.result == json!({"answers": {}})
    }));
    assert!(registry.pending().is_empty());
}

#[test]
fn turn_rejection_is_scoped_and_fail_closed() {
    let now = Instant::now();
    let mut registry = InteractionRegistry::default();
    registry.register(RpcId::Integer(1), command(), now);
    registry.register(RpcId::Integer(2), file(), now);
    let mut other_turn = command();
    let InteractionRequest::CommandApproval(request) = &mut other_turn else {
        unreachable!();
    };
    request.turn_id = "turn-2".to_string();
    registry.register(RpcId::Integer(3), other_turn, now);

    let rejected = registry.reject_for_turn("thread-1", "turn-1");

    assert_eq!(rejected.len(), 2);
    assert!(
        rejected
            .iter()
            .all(|completed| completed.result == json!({"decision": "decline"}))
    );
    let pending = registry.pending();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].turn_id.as_deref(), Some("turn-2"));
}

#[test]
fn secret_user_input_answers_are_redacted_from_debug() {
    let answers = UserInputAnswers::new(BTreeMap::from([(
        "password".to_string(),
        vec!["sentinel-secret".to_string()],
    )]));
    assert!(!format!("{answers:?}").contains("sentinel-secret"));
}

#[test]
fn permission_and_elicitation_keep_response_context_private_and_complete_once() {
    let mut registry = InteractionRegistry::default();
    let permission_view = registry
        .register(RpcId::Integer(41), permission(), Instant::now())
        .unwrap();
    assert_eq!(permission_view.kind, InteractionKind::PermissionApproval);
    assert_eq!(permission_view.requested_network, Some(true));
    assert_eq!(permission_view.read_paths, vec![r"D:\shared"]);

    let permission_result = registry
        .complete(
            &permission_view.id,
            InteractionResponse::Permission(PermissionDecision::Grant {
                scope: PermissionGrantScope::Session,
            }),
        )
        .unwrap();
    assert_eq!(
        permission_result.result,
        json!({
            "permissions": {
                "network": {"enabled": true},
                "fileSystem": {"read": ["D:\\shared"], "write": null, "entries": null}
            },
            "scope": "session"
        })
    );
    assert_eq!(
        registry
            .complete(
                &permission_view.id,
                InteractionResponse::Permission(PermissionDecision::Decline),
            )
            .unwrap_err(),
        InteractionError::NotPending
    );

    let elicitation_view = registry
        .register(RpcId::Integer(42), elicitation(), Instant::now())
        .unwrap();
    assert_eq!(elicitation_view.kind, InteractionKind::McpElicitation);
    assert_eq!(elicitation_view.elicitation_fields.len(), 1);
    let answers =
        ElicitationAnswers::new(BTreeMap::from([("date".to_string(), json!("2026-07-10"))]));
    let elicitation_result = registry
        .complete(
            &elicitation_view.id,
            InteractionResponse::Elicitation(ElicitationDecision::Accept(answers)),
        )
        .unwrap();
    assert_eq!(
        elicitation_result.result,
        json!({"action": "accept", "content": {"date": "2026-07-10"}, "_meta": null})
    );
}

#[test]
fn permission_and_elicitation_rejections_match_the_pinned_wire_shapes() {
    let now = Instant::now();
    let mut registry = InteractionRegistry::with_timeout(Duration::from_secs(1));
    registry.register(RpcId::Integer(51), permission(), now);
    registry.register(RpcId::Integer(52), elicitation(), now);
    let expired = registry.expire(now + Duration::from_secs(2));
    assert_eq!(
        expired[0].result,
        json!({"permissions": {}, "scope": "turn"})
    );
    assert_eq!(
        expired[1].result,
        json!({"action": "cancel", "content": null, "_meta": null})
    );

    let legacy = InteractionRequest::LegacyCommandApproval(CommandApprovalRequest {
        thread_id: "thread-legacy".to_string(),
        turn_id: String::new(),
        item_id: "call-legacy".to_string(),
        command: Some("cargo test".to_string()),
        cwd: Some(r"D:\workspace".to_string()),
        reason: None,
        approval_choices: ApprovalChoice::standard(),
        additional_permissions: PermissionSummary::default(),
    });
    let view = registry.register(RpcId::Integer(53), legacy, now).unwrap();
    let completed = registry
        .complete(
            &view.id,
            InteractionResponse::Approval(ApprovalDecision::Decline),
        )
        .unwrap();
    assert_eq!(completed.result, json!({"decision": "denied"}));
}

#[test]
fn elicitation_rejects_missing_required_and_wrong_typed_content_without_consuming() {
    let mut registry = InteractionRegistry::default();
    let view = registry
        .register(RpcId::Integer(61), elicitation(), Instant::now())
        .unwrap();
    let missing = ElicitationAnswers::new(BTreeMap::new());
    assert_eq!(
        registry
            .complete(
                &view.id,
                InteractionResponse::Elicitation(ElicitationDecision::Accept(missing)),
            )
            .unwrap_err(),
        InteractionError::InvalidResponse
    );
    let valid =
        ElicitationAnswers::new(BTreeMap::from([("date".to_string(), json!("2026-07-10"))]));
    assert!(
        registry
            .complete(
                &view.id,
                InteractionResponse::Elicitation(ElicitationDecision::Accept(valid)),
            )
            .is_ok()
    );
}

#[test]
fn elicitation_enforces_pinned_string_number_and_multiselect_constraints() {
    let fields = vec![
        ElicitationField {
            id: "email".to_string(),
            title: "Email".to_string(),
            description: None,
            required: true,
            kind: ElicitationFieldKind::Text,
            options: Vec::new(),
            min_length: Some(6),
            max_length: Some(40),
            format: Some(ElicitationStringFormat::Email),
            minimum: None,
            maximum: None,
            min_items: None,
            max_items: None,
            default_value: Some(json!("dev@example.com")),
        },
        ElicitationField {
            id: "count".to_string(),
            title: "Count".to_string(),
            description: None,
            required: true,
            kind: ElicitationFieldKind::Integer,
            options: Vec::new(),
            min_length: None,
            max_length: None,
            format: None,
            minimum: Some(json!(1)),
            maximum: Some(json!(5)),
            min_items: None,
            max_items: None,
            default_value: Some(json!(3)),
        },
        ElicitationField {
            id: "tags".to_string(),
            title: "Tags".to_string(),
            description: None,
            required: true,
            kind: ElicitationFieldKind::MultiSelect,
            options: vec![
                catalyst_protocol::ElicitationOption {
                    value: "a".to_string(),
                    label: "A".to_string(),
                },
                catalyst_protocol::ElicitationOption {
                    value: "b".to_string(),
                    label: "B".to_string(),
                },
            ],
            min_length: None,
            max_length: None,
            format: None,
            minimum: None,
            maximum: None,
            min_items: Some(2),
            max_items: Some(2),
            default_value: Some(json!(["a", "b"])),
        },
        ElicitationField {
            id: "timestamp".to_string(),
            title: "Timestamp".to_string(),
            description: None,
            required: false,
            kind: ElicitationFieldKind::Text,
            options: Vec::new(),
            min_length: None,
            max_length: None,
            format: Some(ElicitationStringFormat::DateTime),
            minimum: None,
            maximum: None,
            min_items: None,
            max_items: None,
            default_value: None,
        },
    ];
    let request = InteractionRequest::McpElicitation(McpElicitationRequest {
        thread_id: "thread-1".to_string(),
        turn_id: Some("turn-1".to_string()),
        server_name: "forms".to_string(),
        mode: ElicitationMode::Form,
        message: "Fill fields".to_string(),
        fields,
        url: None,
        renderable: true,
    });
    let mut registry = InteractionRegistry::default();
    let view = registry
        .register(RpcId::Integer(93), request, Instant::now())
        .unwrap();
    let invalid = [
        BTreeMap::from([
            ("email".to_string(), json!("invalid")),
            ("count".to_string(), json!(3)),
            ("tags".to_string(), json!(["a", "b"])),
        ]),
        BTreeMap::from([
            ("email".to_string(), json!("dev@example.com")),
            ("count".to_string(), json!(6)),
            ("tags".to_string(), json!(["a", "b"])),
        ]),
        BTreeMap::from([
            ("email".to_string(), json!("dev@example.com")),
            ("count".to_string(), json!(2.5)),
            ("tags".to_string(), json!(["a", "b"])),
        ]),
        BTreeMap::from([
            ("email".to_string(), json!("dev@example.com")),
            ("count".to_string(), json!(3)),
            ("tags".to_string(), json!(["a"])),
        ]),
        BTreeMap::from([
            ("email".to_string(), json!("dev@example.com")),
            ("count".to_string(), json!(3)),
            ("tags".to_string(), json!(["a", "b"])),
            ("timestamp".to_string(), json!("2026-07-10T12:30:00")),
        ]),
        BTreeMap::from([
            ("email".to_string(), json!("dev@example.com")),
            ("count".to_string(), json!(3)),
            ("tags".to_string(), json!(["a", "b"])),
            ("timestamp".to_string(), json!("2026-07-10T1:2:3.evilZ")),
        ]),
        BTreeMap::from([
            ("email".to_string(), json!("dev@example.com")),
            ("count".to_string(), json!(3)),
            ("tags".to_string(), json!(["a", "b"])),
            ("timestamp".to_string(), json!("2026-07-10T12:34:56.Z")),
        ]),
        BTreeMap::from([
            ("email".to_string(), json!("dev@example.com")),
            ("count".to_string(), json!(3)),
            ("tags".to_string(), json!(["a", "b"])),
            ("timestamp".to_string(), json!("2026-07-10T12:34:56+24:00")),
        ]),
        BTreeMap::from([
            ("email".to_string(), json!("dev@example.com")),
            ("count".to_string(), json!(3)),
            ("tags".to_string(), json!(["a", "b"])),
            ("timestamp".to_string(), json!("2026-07-10T12:34:56+01:60")),
        ]),
    ];
    for content in invalid {
        assert_eq!(
            registry
                .complete(
                    &view.id,
                    InteractionResponse::Elicitation(ElicitationDecision::Accept(
                        ElicitationAnswers::new(content),
                    )),
                )
                .unwrap_err(),
            InteractionError::InvalidResponse
        );
    }
    let valid = BTreeMap::from([
        ("email".to_string(), json!("dev@example.com")),
        ("count".to_string(), json!(3)),
        ("tags".to_string(), json!(["a", "b"])),
        (
            "timestamp".to_string(),
            json!("2026-07-10T12:34:56.123+08:00"),
        ),
    ]);
    assert!(
        registry
            .complete(
                &view.id,
                InteractionResponse::Elicitation(ElicitationDecision::Accept(
                    ElicitationAnswers::new(valid),
                )),
            )
            .is_ok()
    );
}

#[test]
fn server_resolved_notification_removes_original_rpc_once_without_responding() {
    let mut registry = InteractionRegistry::default();
    registry.register(
        RpcId::String("request-77".to_string()),
        elicitation(),
        Instant::now(),
    );
    assert!(registry.resolve_rpc(&RpcId::String("request-77".to_string()), Instant::now()));
    assert!(!registry.resolve_rpc(&RpcId::String("request-77".to_string()), Instant::now()));
    assert!(registry.pending().is_empty());
}

#[test]
fn user_input_rejects_unknown_questions_and_unadvertised_choices_without_consuming() {
    let mut registry = InteractionRegistry::default();
    let view = registry
        .register(RpcId::Integer(81), user_input(), Instant::now())
        .unwrap();
    let unknown = UserInputAnswers::new(BTreeMap::from([(
        "other-question".to_string(),
        vec!["A".to_string()],
    )]));
    assert_eq!(
        registry
            .complete(&view.id, InteractionResponse::UserInput(unknown))
            .unwrap_err(),
        InteractionError::InvalidResponse
    );
    let unadvertised = UserInputAnswers::new(BTreeMap::from([(
        "choice".to_string(),
        vec!["B".to_string()],
    )]));
    assert_eq!(
        registry
            .complete(&view.id, InteractionResponse::UserInput(unadvertised))
            .unwrap_err(),
        InteractionError::InvalidResponse
    );
    let valid = UserInputAnswers::new(BTreeMap::from([(
        "choice".to_string(),
        vec!["A".to_string()],
    )]));
    assert!(
        registry
            .complete(&view.id, InteractionResponse::UserInput(valid))
            .is_ok()
    );
}

#[test]
fn command_approval_exposes_only_advertised_choices_and_replays_the_pinned_result() {
    let request = InteractionRequest::CommandApproval(CommandApprovalRequest {
        thread_id: "thread-1".to_string(),
        turn_id: "turn-1".to_string(),
        item_id: "command-2".to_string(),
        command: Some("cargo test".to_string()),
        cwd: Some(r"D:\workspace".to_string()),
        reason: None,
        approval_choices: vec![
            ApprovalChoice {
                id: "decline".to_string(),
                result: json!("decline"),
                persistence_match: None,
            },
            ApprovalChoice {
                id: "acceptWithExecpolicyAmendment".to_string(),
                result: json!({
                    "acceptWithExecpolicyAmendment": {
                        "execpolicy_amendment": ["private-pattern-sentinel"]
                    }
                }),
                persistence_match: Some(ApprovalPersistenceMatch::ExecPolicy {
                    pattern: vec!["private-pattern-sentinel".to_string()],
                }),
            },
            ApprovalChoice {
                id: "applyNetworkPolicyAmendment".to_string(),
                result: json!({
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": {
                            "host": "private-host-sentinel", "action": "allow"
                        }
                    }
                }),
                persistence_match: Some(ApprovalPersistenceMatch::NetworkPolicy {
                    host: "private-host-sentinel".to_string(),
                    action: NetworkPolicyAction::Allow,
                }),
            },
        ],
        additional_permissions: PermissionSummary {
            requested_network: Some(true),
            read_paths: Vec::new(),
            write_paths: vec![r"D:\reports".to_string()],
        },
    });
    let mut registry = InteractionRegistry::default();
    let view = registry
        .register(RpcId::Integer(91), request, Instant::now())
        .unwrap();
    assert_eq!(
        view.approval_choices
            .iter()
            .map(|choice| choice.id.as_str())
            .collect::<Vec<_>>(),
        vec![
            "decline",
            "acceptWithExecpolicyAmendment",
            "applyNetworkPolicyAmendment"
        ]
    );
    assert_eq!(
        view.approval_choices[1].persistence_scope,
        Some(ApprovalPersistenceScopeView::ExecPolicy)
    );
    assert_eq!(
        view.approval_choices[2].persistence_scope,
        Some(ApprovalPersistenceScopeView::NetworkPolicy)
    );
    let public = serde_json::to_value(&view).unwrap();
    assert_eq!(
        public["approvalChoices"][1]["persistenceMatch"],
        json!({"type": "execPolicy", "pattern": ["private-pattern-sentinel"]})
    );
    assert_eq!(
        public["approvalChoices"][2]["persistenceMatch"],
        json!({
            "type": "networkPolicy",
            "host": "private-host-sentinel",
            "action": "allow"
        })
    );
    let public = public.to_string();
    assert!(!public.contains("execpolicy_amendment"));
    assert!(!public.contains("network_policy_amendment"));
    assert_eq!(view.requested_network, Some(true));
    assert_eq!(view.write_paths, vec![r"D:\reports"]);
    assert_eq!(
        registry
            .complete(
                &view.id,
                InteractionResponse::Approval(ApprovalDecision::Accept),
            )
            .unwrap_err(),
        InteractionError::InvalidResponse
    );
    let completed = registry
        .complete(
            &view.id,
            InteractionResponse::Approval(ApprovalDecision::AcceptWithExecpolicyAmendment),
        )
        .unwrap();
    assert_eq!(
        completed.result,
        json!({
            "decision": {
                "acceptWithExecpolicyAmendment": {
                    "execpolicy_amendment": ["private-pattern-sentinel"]
                }
            }
        })
    );
}

#[test]
fn unsupported_openai_elicitation_can_only_be_declined_or_cancelled() {
    let request = InteractionRequest::McpElicitation(McpElicitationRequest {
        thread_id: "thread-1".to_string(),
        turn_id: None,
        server_name: "custom".to_string(),
        mode: ElicitationMode::OpenAiForm,
        message: "Unsupported form".to_string(),
        fields: Vec::new(),
        url: None,
        renderable: false,
    });
    let mut registry = InteractionRegistry::default();
    let view = registry
        .register(RpcId::Integer(92), request, Instant::now())
        .unwrap();
    assert_eq!(view.elicitation_renderable, Some(false));
    assert_eq!(
        registry
            .complete(
                &view.id,
                InteractionResponse::Elicitation(ElicitationDecision::Accept(
                    ElicitationAnswers::new(BTreeMap::new()),
                )),
            )
            .unwrap_err(),
        InteractionError::InvalidResponse
    );
    let completed = registry
        .complete(
            &view.id,
            InteractionResponse::Elicitation(ElicitationDecision::Decline),
        )
        .unwrap();
    assert_eq!(
        completed.result,
        json!({"action": "decline", "content": null, "_meta": null})
    );
}

#[test]
fn preparing_a_response_keeps_the_pending_request_until_transport_accepts_it() {
    let mut registry = InteractionRegistry::default();
    let pending = registry
        .register(RpcId::Integer(90), command(), Instant::now())
        .unwrap();
    let response = registry
        .prepare_response(
            &pending.id,
            InteractionResponse::Approval(ApprovalDecision::Decline),
        )
        .unwrap();
    assert_eq!(registry.pending().len(), 1);
    let retry = registry
        .prepare_response(
            &pending.id,
            InteractionResponse::Approval(ApprovalDecision::Decline),
        )
        .unwrap();
    assert_eq!(retry.result, response.result);
    assert!(registry.resolve_rpc(&response.rpc_id, Instant::now()));
    assert!(registry.pending().is_empty());
}
