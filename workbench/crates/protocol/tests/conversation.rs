use catalyst_protocol::{
    ApprovalPersistenceMatch, ApprovalPolicy, ApprovalsReviewer, AutoCompactSettingsWriteParams,
    AutoCompactTokenLimitScope, CapabilityPrewarmParams, CatalystTurnStartParams, ConfigEdit,
    ConversationNotification, FileChangeKindSnapshot, InteractionRequest, ItemBody,
    ItemExecutionStatus, NetworkPolicyAction, PlacementReadParams, SandboxMode, SandboxPolicy,
    SkillReferenceSnapshot, ThreadArchiveParams, ThreadCompactStartParams, ThreadForkParams,
    ThreadListParams, ThreadMetadataListParams, ThreadPinUpdateParams, ThreadReadParams,
    ThreadResumeParams, ThreadResumeResponse, ThreadRollbackParams, ThreadSetNameParams,
    ThreadSettingsUpdateParams, ThreadSnapshot, ThreadStartParams, ThreadTurnsListParams,
    ThreadUnarchiveParams, TokenUsageCounts, TurnInputsListResponse, TurnStatus, TurnSteerParams,
    WebSearchActionSnapshot,
};
use serde_json::json;

#[test]
fn thread_read_without_turns_uses_the_lightweight_wire_shape() {
    assert_eq!(
        serde_json::to_value(ThreadReadParams::without_turns("thread-1")).unwrap(),
        json!({"threadId": "thread-1", "includeTurns": false})
    );
}

#[test]
fn thread_snapshot_preserves_persisted_activity_times_without_turns() {
    let snapshot: ThreadSnapshot = serde_json::from_value(json!({
        "id": "thread-1",
        "preview": "",
        "ephemeral": false,
        "modelProvider": "catalyst",
        "cwd": "D:\\workspace",
        "updatedAt": 1_754_000_020,
        "recencyAt": 1_754_000_010,
        "turns": []
    }))
    .unwrap();

    assert_eq!(snapshot.updated_at, Some(1_754_000_020));
    assert_eq!(snapshot.recency_at, Some(1_754_000_010));
}

#[test]
fn thread_resume_accepts_upstream_pagination_cursors() {
    let response: ThreadResumeResponse = serde_json::from_value(json!({
        "thread": {"id": "thread-1"},
        "model": "qwen/qwen3.8-max",
        "modelProvider": "catalyst",
        "turnsBackwardsCursor": null,
        "itemsBackwardsCursor": null
    }))
    .unwrap();

    assert_eq!(response.thread.id, "thread-1");
}

#[test]
fn thread_history_requests_use_full_desc_pages() {
    assert_eq!(
        serde_json::to_value(ThreadResumeParams::with_initial_turns_page("thread-1", 50)).unwrap(),
        json!({
            "threadId": "thread-1",
            "excludeTurns": true,
            "initialTurnsPage": {
                "limit": 50,
                "sortDirection": "desc",
                "itemsView": "full"
            }
        })
    );
    assert_eq!(
        serde_json::to_value(ThreadTurnsListParams::latest(
            "thread-1",
            Some("opaque".to_owned()),
            50,
        ))
        .unwrap(),
        json!({
            "threadId": "thread-1",
            "cursor": "opaque",
            "limit": 50,
            "sortDirection": "desc",
            "itemsView": "full"
        })
    );
}

#[test]
fn safe_outbound_requests_have_the_pinned_wire_shape() {
    assert_eq!(
        serde_json::to_value(ThreadStartParams::ephemeral()).unwrap(),
        json!({"ephemeral": true})
    );
    assert_eq!(
        serde_json::to_value(ThreadSettingsUpdateParams::new(
            "thread-1",
            Some("high".to_string()),
            Some(ApprovalPolicy::OnRequest),
            Some(ApprovalsReviewer::AutoReview),
            Some(SandboxPolicy::WorkspaceWrite {
                writable_roots: Vec::new(),
                network_access: false,
                exclude_tmpdir_env_var: false,
                exclude_slash_tmp: false,
            }),
        ))
        .unwrap(),
        json!({
            "threadId": "thread-1",
            "effort": "high",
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
    assert_eq!(
        serde_json::to_value(
            ThreadStartParams::persistent()
                .with_permission_profile("read-only")
                .with_thread_source("automation")
        )
        .unwrap(),
        json!({
            "permissions": "read-only",
            "threadSource": "automation",
            "ephemeral": false
        })
    );
    assert_eq!(
        serde_json::to_value(
            ThreadStartParams::persistent()
                .with_model("deepseek", "deepseek-v4")
                .with_cwd("D:\\workspace")
                .with_approval_policy(ApprovalPolicy::OnRequest)
                .with_approvals_reviewer(ApprovalsReviewer::AutoReview)
                .with_sandbox(SandboxMode::WorkspaceWrite)
                .with_reasoning_effort("high")
        )
        .unwrap(),
        json!({
            "model": "deepseek-v4",
            "modelProvider": "deepseek",
            "cwd": "D:\\workspace",
            "approvalPolicy": "on-request",
            "approvalsReviewer": "auto_review",
            "sandbox": "workspace-write",
            "config": {"model_reasoning_effort": "high"},
            "ephemeral": false
        })
    );
    assert_eq!(
        serde_json::to_value(ThreadListParams::state_db(
            None,
            100,
            Some("D:\\workspace".to_string()),
        ))
        .unwrap(),
        json!({"limit": 100, "cwd": "D:\\workspace", "useStateDbOnly": true})
    );
    assert_eq!(
        serde_json::to_value(ThreadListParams::state_db(None, 100, None).with_archived(true))
            .unwrap(),
        json!({"limit": 100, "archived": true, "useStateDbOnly": true})
    );
    assert_eq!(
        serde_json::to_value(ThreadReadParams::with_turns("thread-1")).unwrap(),
        json!({"threadId": "thread-1", "includeTurns": true})
    );
    assert_eq!(
        serde_json::to_value(ThreadCompactStartParams::new("thread-1")).unwrap(),
        json!({"threadId": "thread-1"})
    );
    assert_eq!(
        serde_json::to_value(TurnSteerParams::text(
            "thread-1",
            "turn-active",
            "updated input",
        ))
        .unwrap(),
        json!({
            "threadId": "thread-1",
            "input": [{"type": "text", "text": "updated input", "text_elements": []}],
            "expectedTurnId": "turn-active"
        })
    );
    assert_eq!(
        serde_json::to_value(AutoCompactSettingsWriteParams {
            edits: vec![
                ConfigEdit::replace("model_auto_compact_enabled", json!(true)),
                ConfigEdit::replace("model_auto_compact_token_limit", json!(80_000)),
                ConfigEdit::replace(
                    "model_auto_compact_token_limit_scope",
                    json!(AutoCompactTokenLimitScope::BodyAfterPrefix),
                ),
            ],
            reload_user_config: true,
        })
        .unwrap(),
        json!({
            "edits": [
                {"keyPath": "model_auto_compact_enabled", "value": true, "mergeStrategy": "replace"},
                {"keyPath": "model_auto_compact_token_limit", "value": 80000, "mergeStrategy": "replace"},
                {"keyPath": "model_auto_compact_token_limit_scope", "value": "body_after_prefix", "mergeStrategy": "replace"}
            ],
            "reloadUserConfig": true
        })
    );
    assert_eq!(
        serde_json::to_value(PlacementReadParams::new("thread-1")).unwrap(),
        json!({"threadId": "thread-1"})
    );
    assert_eq!(
        serde_json::to_value(CatalystTurnStartParams::plain(
            "request-1",
            "thread-1",
            0,
            "hello"
        ))
        .unwrap(),
        json!({
            "clientRequestId": "request-1",
            "threadId": "thread-1",
            "placementRevision": 0,
            "prompt": "hello",
            "explicitSkills": [],
            "externalCapabilities": []
        })
    );
    assert_eq!(
        serde_json::to_value(CapabilityPrewarmParams {
            releases: vec![SkillReferenceSnapshot {
                id: "market-research-report".to_string(),
                version: "1.0.0".to_string(),
            }],
        })
        .unwrap(),
        json!({"releases": [{"id": "market-research-report", "version": "1.0.0"}]})
    );
}

#[test]
fn thread_management_requests_and_notifications_have_the_native_wire_shape() {
    assert_eq!(
        serde_json::to_value(ThreadSetNameParams::new("t", "Research")).unwrap(),
        json!({"threadId": "t", "name": "Research"})
    );
    assert_eq!(
        serde_json::to_value(ThreadRollbackParams::new("t", 1).unwrap()).unwrap(),
        json!({"threadId": "t", "numTurns": 1})
    );
    assert!(ThreadRollbackParams::new("t", 0).is_err());
    assert_eq!(
        serde_json::to_value(ThreadArchiveParams::new("t")).unwrap(),
        json!({"threadId": "t"})
    );
    assert_eq!(
        serde_json::to_value(ThreadUnarchiveParams::new("t")).unwrap(),
        json!({"threadId": "t"})
    );
    assert_eq!(
        serde_json::to_value(ThreadForkParams::new("t", Some("turn-1".to_string()))).unwrap(),
        json!({"threadId": "t", "lastTurnId": "turn-1"})
    );
    assert_eq!(
        serde_json::to_value(ThreadForkParams::new("t", None)).unwrap(),
        json!({"threadId": "t"})
    );
    assert_eq!(
        serde_json::to_value(ThreadMetadataListParams::new(vec!["t".to_string()])).unwrap(),
        json!({"threadIds": ["t"]})
    );
    assert_eq!(
        serde_json::to_value(ThreadPinUpdateParams::new("t", true)).unwrap(),
        json!({"threadId": "t", "pinned": true})
    );
    assert!(matches!(
        ConversationNotification::decode("thread/archived", json!({"threadId": "t"})).unwrap(),
        Some(ConversationNotification::ThreadArchived { thread_id }) if thread_id == "t"
    ));
    assert!(matches!(
        ConversationNotification::decode("thread/unarchived", json!({"threadId": "t"})).unwrap(),
        Some(ConversationNotification::ThreadUnarchived { thread_id }) if thread_id == "t"
    ));
    assert!(matches!(
        ConversationNotification::decode(
            "thread/name/updated",
            json!({"threadId": "t", "threadName": "Research"})
        )
        .unwrap(),
        Some(ConversationNotification::ThreadNameUpdated { thread_id, name })
            if thread_id == "t" && name.as_deref() == Some("Research")
    ));
}

#[test]
fn notification_decoder_maps_error_to_turn_error() {
    // A turn-scoped, non-retryable error decodes to TurnError (extra fields on the nested error are
    // tolerated by the lenient payload struct).
    assert!(matches!(
        ConversationNotification::decode(
            "error",
            json!({
                "threadId": "thread-1",
                "turnId": "turn-1",
                "willRetry": false,
                "error": {"message": "boom", "code": "ignored"}
            })
        )
        .unwrap(),
        Some(ConversationNotification::TurnError { thread_id, turn_id, message, will_retry })
            if thread_id == "thread-1" && turn_id == "turn-1" && message == "boom" && !will_retry
    ));
    // A global error with no turn to terminate decodes to None — nothing to project.
    assert_eq!(
        ConversationNotification::decode("error", json!({"error": {"message": "global"}})).unwrap(),
        None
    );
}

#[test]
fn notification_decoder_projects_compaction_and_native_token_usage() {
    assert_eq!(
        ConversationNotification::decode(
            "thread/compacted",
            json!({
                "threadId": "thread-1",
                "turnId": "turn-compact",
                "privateSummary": "must-not-be-retained"
            })
        )
        .unwrap(),
        Some(ConversationNotification::ThreadCompacted {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-compact".to_string(),
        })
    );

    let decoded = ConversationNotification::decode(
        "thread/tokenUsage/updated",
        json!({
            "threadId": "thread-1",
            "turnId": "turn-1",
            "tokenUsage": {
                "total": {
                    "totalTokens": 1200,
                    "inputTokens": 900,
                    "cachedInputTokens": 300,
                    "outputTokens": 300,
                    "reasoningOutputTokens": 100,
                    "privateBreakdown": {"secret": "never-retain"}
                },
                "last": {
                    "totalTokens": 400,
                    "inputTokens": 250,
                    "cachedInputTokens": 75,
                    "outputTokens": 150,
                    "reasoningOutputTokens": 50
                },
                "modelContextWindow": 128000,
                "privatePayload": "must-not-be-retained"
            }
        }),
    )
    .unwrap()
    .expect("known notification");

    assert_eq!(
        decoded,
        ConversationNotification::TokenUsageUpdated {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            active_context_tokens: 400,
            last: TokenUsageCounts {
                input_tokens: 250,
                cached_input_tokens: 75,
                output_tokens: 150,
                reasoning_output_tokens: 50,
            },
            total: TokenUsageCounts {
                input_tokens: 900,
                cached_input_tokens: 300,
                output_tokens: 300,
                reasoning_output_tokens: 100,
            },
            model_context_window: Some(128000),
        }
    );
    let debug = format!("{decoded:?}");
    assert!(!debug.contains("never-retain"));
    assert!(!debug.contains("must-not-be-retained"));
}

#[test]
fn web_search_items_preserve_the_safe_action_shape() {
    let snapshot: ThreadSnapshot = serde_json::from_value(json!({
        "id": "thread-1",
        "preview": "",
        "ephemeral": true,
        "modelProvider": "deepseek",
        "cwd": "D:\\workspace",
        "turns": [{
            "id": "turn-1",
            "status": "inProgress",
            "error": null,
            "items": [{
                "type": "webSearch",
                "id": "search-1",
                "query": "NVIDIA annual report",
                "action": {
                    "type": "search",
                    "query": "NVIDIA annual report",
                    "queries": ["NVIDIA 10-K", "NVIDIA annual report"]
                }
            }]
        }]
    }))
    .unwrap();

    assert_eq!(
        snapshot.turns[0].items[0].body,
        ItemBody::WebSearch {
            query: "NVIDIA annual report".to_string(),
            action: Some(WebSearchActionSnapshot::Search {
                query: Some("NVIDIA annual report".to_string()),
                queries: vec![
                    "NVIDIA 10-K".to_string(),
                    "NVIDIA annual report".to_string()
                ],
            }),
        }
    );
}

#[test]
fn web_search_actions_accept_nullable_app_server_fields() {
    let snapshot: ThreadSnapshot = serde_json::from_value(json!({
        "id": "thread-1",
        "turns": [{
            "id": "turn-1",
            "status": "completed",
            "items": [{
                "type": "webSearch",
                "id": "search-1",
                "query": "",
                "action": { "type": "search", "query": null, "queries": null }
            }]
        }]
    }))
    .unwrap();

    assert_eq!(
        snapshot.turns[0].items[0].body,
        ItemBody::WebSearch {
            query: String::new(),
            action: Some(WebSearchActionSnapshot::Search {
                query: None,
                queries: Vec::new(),
            }),
        }
    );
}

#[test]
fn thread_snapshot_accepts_future_fields_and_known_items() {
    let snapshot: ThreadSnapshot = serde_json::from_value(json!({
        "id": "thread-1",
        "preview": "hello",
        "ephemeral": true,
        "modelProvider": "deepseek",
        "cwd": "D:\\workspace",
        "futureThreadField": {"ignored": true},
        "turns": [{
            "id": "turn-1",
            "status": "completed",
            "error": null,
            "items": [
                {"type": "agentMessage", "id": "item-1", "text": "answer", "phase": null},
                {"type": "reasoning", "id": "item-2", "summary": ["summary"], "content": ["detail"], "encryptedContent": "must-not-be-read"}
            ]
        }]
    }))
    .unwrap();

    assert_eq!(snapshot.id, "thread-1");
    assert_eq!(snapshot.turns[0].status, TurnStatus::Completed);
    assert_eq!(
        snapshot.turns[0].items[0].body,
        ItemBody::AgentMessage {
            text: "answer".to_string()
        }
    );
    assert_eq!(
        snapshot.turns[0].items[1].body,
        ItemBody::Reasoning {
            summary: vec!["summary".to_string()],
            content: vec!["detail".to_string()]
        }
    );
    assert!(!format!("{snapshot:?}").contains("must-not-be-read"));
}

#[test]
fn unknown_items_are_reduced_to_a_safe_fallback() {
    let snapshot: ThreadSnapshot = serde_json::from_value(json!({
        "id": "thread-1",
        "preview": "",
        "ephemeral": true,
        "modelProvider": "deepseek",
        "cwd": "D:\\workspace",
        "turns": [{
            "id": "turn-1",
            "status": "inProgress",
            "error": null,
            "items": [{
                "type": "futureSecretItem",
                "id": "item-future",
                "secret": "sentinel-private-body"
            }]
        }]
    }))
    .unwrap();

    assert_eq!(snapshot.turns[0].items[0].id, "item-future");
    assert_eq!(
        snapshot.turns[0].items[0].body,
        ItemBody::Unknown {
            diagnostic_code: "unsupported_item_type".to_string()
        }
    );
    assert!(!format!("{snapshot:?}").contains("sentinel-private-body"));
}

#[test]
fn notification_decoder_preserves_reasoning_deltas() {
    assert_eq!(
        ConversationNotification::decode(
            "item/reasoning/summaryTextDelta",
            json!({
                "threadId": "thread-1", "turnId": "turn-1", "itemId": "item-1",
                "delta": "summary", "summaryIndex": 0
            })
        )
        .unwrap(),
        Some(ConversationNotification::ReasoningSummaryDelta {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "item-1".to_string(),
            delta: "summary".to_string(),
            summary_index: 0,
        })
    );
    assert_eq!(
        ConversationNotification::decode(
            "item/reasoning/textDelta",
            json!({
                "threadId": "thread-1", "turnId": "turn-1", "itemId": "item-1",
                "delta": "detail", "contentIndex": 1
            })
        )
        .unwrap(),
        Some(ConversationNotification::ReasoningContentDelta {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "item-1".to_string(),
            delta: "detail".to_string(),
            content_index: 1,
        })
    );
}

#[test]
fn turn_snapshots_preserve_public_timing_metadata() {
    let snapshot: ThreadSnapshot = serde_json::from_value(json!({
        "id": "thread-1",
        "turns": [{
            "id": "turn-1",
            "items": [],
            "status": "completed",
            "startedAt": 1700000000,
            "completedAt": 1700000006,
            "durationMs": 6123
        }]
    }))
    .unwrap();

    assert_eq!(snapshot.turns[0].started_at, Some(1_700_000_000));
    assert_eq!(snapshot.turns[0].completed_at, Some(1_700_000_006));
    assert_eq!(snapshot.turns[0].duration_ms, Some(6_123));
}

#[test]
fn common_codexia_items_do_not_fall_back_to_unknown() {
    let snapshot: ThreadSnapshot = serde_json::from_value(json!({
        "id": "thread-1",
        "turns": [{
            "id": "turn-1",
            "status": "completed",
            "items": [
                {"type": "plan", "id": "plan-1", "text": "1. Inspect\n2. Implement"},
                {"type": "imageView", "id": "image-1", "path": "D:\\workspace\\shot.png"},
                {"type": "sleep", "id": "sleep-1", "durationMs": 1500},
                {"type": "imageGeneration", "id": "gen-1", "status": "completed", "revisedPrompt": "safe prompt", "result": "large-private-result", "savedPath": "D:\\workspace\\generated.png"},
                {"type": "enteredReviewMode", "id": "review-1", "review": "Review changes"},
                {"type": "exitedReviewMode", "id": "review-2", "review": "Review changes"},
                {"type": "contextCompaction", "id": "compact-1"}
            ]
        }]
    }))
    .unwrap();

    let items = &snapshot.turns[0].items;
    assert!(matches!(&items[0].body, ItemBody::Plan { text } if text.contains("Inspect")));
    assert!(matches!(&items[1].body, ItemBody::ImageView { path } if path.ends_with("shot.png")));
    assert!(matches!(
        &items[2].body,
        ItemBody::Sleep { duration_ms: 1500 }
    ));
    assert!(matches!(
        &items[3].body,
        ItemBody::ImageGeneration {
            result_available: true,
            ..
        }
    ));
    assert!(matches!(&items[4].body, ItemBody::EnteredReviewMode { .. }));
    assert!(matches!(&items[5].body, ItemBody::ExitedReviewMode { .. }));
    assert!(matches!(&items[6].body, ItemBody::ContextCompaction));
    assert!(!format!("{items:?}").contains("large-private-result"));
}

#[test]
fn native_items_decode_with_typed_safe_tool_details() {
    let snapshot: ThreadSnapshot = serde_json::from_value(json!({
        "id": "thread-native",
        "turns": [{
            "id": "turn-native",
            "status": "completed",
            "items": [
                {
                    "type": "hookPrompt",
                    "id": "hook-1",
                    "fragments": [
                        {"text": "Run workspace checks", "hookRunId": "hook-run-1"},
                        {"text": "Keep output concise", "hookRunId": "hook-run-2"}
                    ]
                },
                {
                    "type": "commandExecution",
                    "id": "command-1",
                    "command": "cargo test",
                    "cwd": "D:\\workspace",
                    "processId": "process-1",
                    "source": "agent",
                    "status": "failed",
                    "commandActions": [{"type": "search", "command": "rg TODO", "query": "TODO", "path": "src"}],
                    "aggregatedOutput": "one failure",
                    "exitCode": 101,
                    "durationMs": 2500
                },
                {
                    "type": "fileChange",
                    "id": "file-1",
                    "status": "completed",
                    "changes": [
                        {"path": "src/new.rs", "kind": {"type": "add"}, "diff": "+pub fn added() {}"},
                        {"path": "src/old.rs", "kind": {"type": "update", "move_path": "src/moved.rs"}, "diff": "-old\n+new"}
                    ]
                },
                {
                    "type": "mcpToolCall",
                    "id": "mcp-1",
                    "server": "drive",
                    "tool": "search_files",
                    "status": "failed",
                    "arguments": {
                        "query": "quarterly report",
                        "apiToken": "argument-secret",
                        "api key": "spaced-api-secret",
                        "pass.word": "dotted-password-secret",
                        "auth-key": "hyphen-auth-secret",
                        "nested": {"secret token": "nested-token-secret", "visible": "keep me"}
                    },
                    "appContext": {
                        "connectorId": "connector-1",
                        "linkId": null,
                        "resourceUri": "drive://reports",
                        "appName": "Drive",
                        "templateId": null,
                        "actionName": "Search files"
                    },
                    "pluginId": "plugin-drive",
                    "result": {
                        "content": [
                            {"type": "text", "text": "partial result"},
                            {"type": "text", "text": "test"},
                            {"type": "image", "data": "mcp-image-base64-secret", "mimeType": "image/png"},
                            {"type": "audio", "data": "mcp-audio-base64-secret", "mimeType": "audio/wav"},
                            {"type": "blob", "blob": "mcp-blob-secret"},
                            {"type": "text", "text": "data:image/png;base64,mcp-data-url-secret"},
                            {"type": "text", "text": "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB\r\nQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB"}
                        ],
                        "structuredContent": {
                            "count": 1,
                            "accessToken": "result-secret",
                            "nested": {
                                "_meta": {"private": "nested-meta-secret"},
                                "safeText": "keep structured text",
                                "imageUrl": "IMAGE_URL_SENTINEL_DO_NOT_LEAK",
                                "data": "c2VjcmV0",
                                "bytes": "BYTES_MIME_SENTINEL_BEGIN_c2Vj\r\ncmV0_BYTES_MIME_SENTINEL_END",
                                "base64": "c2VjcmV0",
                                "blob": "short-blob-secret",
                                "image": "short-image-secret",
                                "audio": "short-audio-secret",
                                "media": {"type": "image", "data": "nested-image-secret"}
                            }
                        },
                        "_meta": {"private": "meta-secret"}
                    },
                    "error": {"message": "request failed"},
                    "durationMs": 420
                },
                {
                    "type": "dynamicToolCall",
                    "id": "dynamic-1",
                    "namespace": "workspace",
                    "tool": "inspect",
                    "arguments": {"path": "src/lib.rs", "password": "dynamic-secret"},
                    "status": "completed",
                    "contentItems": [
                        {"type": "inputText", "text": "inspection complete"},
                        {"type": "inputImage", "imageUrl": "data:image/png;base64,private-image"}
                    ],
                    "success": true,
                    "durationMs": 19
                },
                {
                    "type": "collabAgentToolCall",
                    "id": "collab-1",
                    "tool": "spawnAgent",
                    "status": "completed",
                    "senderThreadId": "thread-native",
                    "receiverThreadIds": ["thread-child"],
                    "prompt": "Review the change",
                    "model": "deepseek/deepseek-v4-pro",
                    "reasoningEffort": "high",
                    "agentsStates": {
                        "thread-child": {"status": "completed", "message": "No blocking findings"}
                    }
                },
                {
                    "type": "subAgentActivity",
                    "id": "subagent-1",
                    "kind": "interacted",
                    "agentThreadId": "thread-child",
                    "agentPath": "/root/reviewer"
                }
            ]
        }]
    }))
    .unwrap();

    let items = &snapshot.turns[0].items;
    assert!(matches!(
        &items[0].body,
        ItemBody::HookPrompt { text, hook_run_ids }
            if text == "Run workspace checks\nKeep output concise"
                && hook_run_ids == &["hook-run-1", "hook-run-2"]
    ));
    assert!(matches!(
        &items[1].body,
        ItemBody::CommandExecution {
            status: ItemExecutionStatus::Failed,
            process_id: Some(process_id),
            source,
            command_actions,
            duration_ms: Some(2500),
            ..
        } if process_id == "process-1" && source == "agent"
            && command_actions == &["search TODO in src"]
    ));
    assert!(matches!(
        &items[2].body,
        ItemBody::FileChange { changes, status: ItemExecutionStatus::Completed }
            if changes.len() == 2
                && changes[0].kind == FileChangeKindSnapshot::Add
                && changes[1].kind == FileChangeKindSnapshot::Update
                && changes[1].move_path.as_deref() == Some("src/moved.rs")
    ));
    assert!(matches!(
        &items[3].body,
        ItemBody::McpToolCall {
            server,
            tool,
            status: ItemExecutionStatus::Failed,
            plugin_id: Some(plugin_id),
            arguments: Some(arguments),
            result: Some(result),
            error: Some(error),
            ..
        } if server == "drive" && tool == "search_files" && plugin_id == "plugin-drive"
            && arguments.contains("quarterly report") && arguments.contains("[REDACTED]")
            && arguments.contains("keep me")
            && result.contains("partial result") && result.contains("[REDACTED]")
            && result.lines().any(|line| line == "test")
            && result.contains("keep structured text")
            && error == "request failed"
    ));
    assert!(matches!(
        &items[4].body,
        ItemBody::DynamicToolCall {
            status: ItemExecutionStatus::Completed,
            arguments: Some(arguments),
            result: Some(result),
            success: Some(true),
            duration_ms: Some(19),
            ..
        } if arguments == "password, path"
            && result == "inspection complete\n[image output]"
    ));
    assert!(matches!(
        &items[5].body,
        ItemBody::CollabAgentToolCall { receiver_thread_ids, agent_states, .. }
            if receiver_thread_ids == &["thread-child"]
                && agent_states[0].thread_id == "thread-child"
                && agent_states[0].status == "completed"
    ));
    assert!(matches!(
        &items[6].body,
        ItemBody::SubAgentActivity { kind, agent_thread_id, agent_path }
            if kind == "interacted" && agent_thread_id == "thread-child"
                && agent_path == "/root/reviewer"
    ));

    let debug = format!("{items:?}");
    assert!(!debug.contains("argument-secret"));
    assert!(!debug.contains("spaced-api-secret"));
    assert!(!debug.contains("dotted-password-secret"));
    assert!(!debug.contains("hyphen-auth-secret"));
    assert!(!debug.contains("nested-token-secret"));
    assert!(!debug.contains("result-secret"));
    assert!(!debug.contains("meta-secret"));
    assert!(!debug.contains("nested-meta-secret"));
    assert!(!debug.contains("mcp-image-base64-secret"));
    assert!(!debug.contains("mcp-audio-base64-secret"));
    assert!(!debug.contains("mcp-blob-secret"));
    assert!(!debug.contains("mcp-data-url-secret"));
    assert!(!debug.contains("nested-image-secret"));
    assert!(!debug.contains("IMAGE_URL_SENTINEL_DO_NOT_LEAK"));
    assert!(!debug.contains("BYTES_MIME_SENTINEL_BEGIN"));
    assert!(!debug.contains("BYTES_MIME_SENTINEL_END"));
    assert!(!debug.contains("c2VjcmV0"));
    assert!(!debug.contains("short-blob-secret"));
    assert!(!debug.contains("short-image-secret"));
    assert!(!debug.contains("short-audio-secret"));
    assert!(!debug.contains("QUFBQUFBQUFBQUFBQUFBQUFB"));
    assert!(!debug.contains("dynamic-secret"));
    assert!(!debug.contains("private-image"));
}

#[test]
fn notification_decoder_projects_native_item_updates_without_terminal_input() {
    assert_eq!(
        ConversationNotification::decode(
            "item/plan/delta",
            json!({"threadId": "thread-1", "turnId": "turn-1", "itemId": "plan-1", "delta": "Inspect"})
        )
        .unwrap(),
        Some(ConversationNotification::PlanDelta {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "plan-1".to_string(),
            delta: "Inspect".to_string(),
        })
    );
    assert_eq!(
        ConversationNotification::decode(
            "item/commandExecution/outputDelta",
            json!({"threadId": "thread-1", "turnId": "turn-1", "itemId": "command-1", "delta": "running\n"})
        )
        .unwrap(),
        Some(ConversationNotification::CommandOutputDelta {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "command-1".to_string(),
            delta: "running\n".to_string(),
        })
    );
    let terminal = ConversationNotification::decode(
        "item/commandExecution/terminalInteraction",
        json!({
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "command-1",
            "processId": "process-1", "stdin": "terminal-secret"
        }),
    )
    .unwrap();
    assert_eq!(
        terminal,
        Some(ConversationNotification::TerminalInteraction {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "command-1".to_string(),
            process_id: "process-1".to_string(),
        })
    );
    assert!(!format!("{terminal:?}").contains("terminal-secret"));
    assert_eq!(
        ConversationNotification::decode(
            "item/fileChange/patchUpdated",
            json!({
                "threadId": "thread-1", "turnId": "turn-1", "itemId": "file-1",
                "changes": [{"path": "src/lib.rs", "kind": {"type": "update", "move_path": null}, "diff": "+change"}]
            })
        )
        .unwrap(),
        Some(ConversationNotification::FilePatchUpdated {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "file-1".to_string(),
            changes: vec![catalyst_protocol::FileUpdateSnapshot {
                path: "src/lib.rs".to_string(),
                kind: FileChangeKindSnapshot::Update,
                diff: "+change".to_string(),
                move_path: None,
            }],
        })
    );
    assert_eq!(
        ConversationNotification::decode(
            "item/mcpToolCall/progress",
            json!({"threadId": "thread-1", "turnId": "turn-1", "itemId": "mcp-1", "message": "Connecting"})
        )
        .unwrap(),
        Some(ConversationNotification::McpProgress {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "mcp-1".to_string(),
            message: "Connecting".to_string(),
        })
    );

    let long_progress = ConversationNotification::decode(
        "item/mcpToolCall/progress",
        json!({
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "mcp-1",
            "message": "x".repeat(9_000)
        }),
    )
    .unwrap()
    .expect("known progress notification");
    let ConversationNotification::McpProgress { message, .. } = long_progress else {
        panic!("expected MCP progress")
    };
    assert_eq!(message.chars().count(), 8_000);
    assert!(message.ends_with("\n[truncated]"));
}

#[test]
fn interaction_decoder_recognizes_safe_request_shapes() {
    let command = InteractionRequest::decode(
        "item/commandExecution/requestApproval",
        json!({
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "item-1",
            "startedAtMs": 1, "command": "cargo test", "cwd": "D:\\workspace",
            "reason": "run tests", "future": "ignored",
            "availableDecisions": [
                "decline", "cancel",
                {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": ["cargo", "test"]}},
                {"applyNetworkPolicyAmendment": {"network_policy_amendment": {"host": "example.com", "action": "allow"}}}
            ],
            "additionalPermissions": {
                "network": {"enabled": true},
                "fileSystem": {"read": null, "write": ["D:\\reports"], "entries": null}
            }
        }),
    )
    .unwrap();
    assert!(matches!(
        &command,
        Some(InteractionRequest::CommandApproval(_))
    ));
    let Some(InteractionRequest::CommandApproval(command)) = command else {
        unreachable!()
    };
    assert_eq!(
        command
            .approval_choices
            .iter()
            .map(|choice| choice.id.as_str())
            .collect::<Vec<_>>(),
        vec![
            "decline",
            "cancel",
            "acceptWithExecpolicyAmendment",
            "applyNetworkPolicyAmendment"
        ]
    );
    assert_eq!(command.additional_permissions.requested_network, Some(true));
    assert_eq!(
        command.additional_permissions.write_paths,
        vec![r"D:\reports"]
    );
    assert_eq!(
        command.approval_choices[2].persistence_match,
        Some(ApprovalPersistenceMatch::ExecPolicy {
            pattern: vec!["cargo".to_string(), "test".to_string()],
        })
    );
    assert_eq!(
        command.approval_choices[3].persistence_match,
        Some(ApprovalPersistenceMatch::NetworkPolicy {
            host: "example.com".to_string(),
            action: NetworkPolicyAction::Allow,
        })
    );
    assert!(
        InteractionRequest::decode(
            "item/commandExecution/requestApproval",
            json!({
                "threadId": "thread-1", "turnId": "turn-1", "itemId": "item-1",
                "startedAtMs": 1,
                "availableDecisions": [{
                    "acceptWithExecpolicyAmendment": {
                        "execpolicyAmendment": {"command": ["wrong-shape"]}
                    }
                }]
            }),
        )
        .is_err()
    );

    let user_input = InteractionRequest::decode(
        "item/tool/requestUserInput",
        json!({
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "item-2",
            "autoResolutionMs": 60000,
            "questions": [{
                "id": "choice", "header": "Choice", "question": "Pick one",
                "isOther": false, "isSecret": false,
                "options": [{"label": "A", "description": "first"}]
            }]
        }),
    )
    .unwrap();
    assert!(matches!(user_input, Some(InteractionRequest::UserInput(_))));
    assert_eq!(
        InteractionRequest::decode("future/request", json!({})).unwrap(),
        None
    );
}

#[test]
fn interaction_decoder_covers_remaining_pinned_ui_requests_and_legacy_approvals() {
    let permission = InteractionRequest::decode(
        "item/permissions/requestApproval",
        json!({
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "permission-1",
            "startedAtMs": 1000, "cwd": "D:\\workspace", "reason": "needs access",
            "permissions": {
                "network": {"enabled": true},
                "fileSystem": {
                    "read": ["D:\\shared"], "write": null,
                    "entries": [
                        {"path": {"type": "path", "path": "D:\\reports"}, "access": "write"},
                        {"path": {"type": "glob_pattern", "pattern": "**/*.csv"}, "access": "read"}
                    ]
                }
            },
            "privateField": "never-retain"
        }),
    )
    .unwrap()
    .unwrap();
    let InteractionRequest::PermissionApproval(permission) = permission else {
        panic!("expected permission approval")
    };
    assert_eq!(permission.requested_network, Some(true));
    assert!(permission.read_paths.contains(&r"D:\shared".to_string()));
    assert!(permission.read_paths.contains(&"glob:**/*.csv".to_string()));
    assert!(permission.write_paths.contains(&r"D:\reports".to_string()));
    assert!(!format!("{permission:?}").contains("never-retain"));

    let elicitation = InteractionRequest::decode(
        "mcpServer/elicitation/request",
        json!({
            "threadId": "thread-1", "turnId": "turn-1", "serverName": "calendar",
            "mode": "form", "message": "Choose a date",
            "requestedSchema": {
                "type": "object", "required": ["date"],
                "properties": {
                    "date": {
                        "type": "string", "title": "Date", "format": "date",
                        "minLength": 10, "maxLength": 10, "default": "2026-07-10"
                    },
                    "count": {
                        "type": "integer", "minimum": 1, "maximum": 5, "default": 3
                    },
                    "ratio": {
                        "type": "number", "minimum": 0.25, "maximum": 0.75,
                        "default": 0.5
                    },
                    "choice": {
                        "type": "string", "enum": ["allow", "deny"],
                        "enumNames": ["Allow", "Deny"], "default": "allow"
                    },
                    "tags": {
                        "type": "array", "minItems": 1, "maxItems": 2,
                        "items": {"type": "string", "enum": ["a", "b", "c"]},
                        "default": ["a"]
                    },
                    "titledTags": {
                        "type": "array", "minItems": 1, "maxItems": 1,
                        "items": {"anyOf": [{"const": "x", "title": "Tag X"}]},
                        "default": ["x"]
                    },
                    "notify": {"type": "boolean", "title": "Notify", "default": true}
                }
            },
            "_meta": {"secret": "never-retain"}
        }),
    )
    .unwrap()
    .unwrap();
    let InteractionRequest::McpElicitation(elicitation) = elicitation else {
        panic!("expected MCP elicitation")
    };
    assert_eq!(elicitation.fields.len(), 7);
    let date = elicitation
        .fields
        .iter()
        .find(|field| field.id == "date")
        .unwrap();
    assert!(date.required);
    assert_eq!(date.min_length, Some(10));
    assert_eq!(date.max_length, Some(10));
    assert_eq!(
        date.format.as_ref().map(|format| format.as_str()),
        Some("date")
    );
    assert_eq!(date.default_value, Some(json!("2026-07-10")));
    let count = elicitation
        .fields
        .iter()
        .find(|field| field.id == "count")
        .unwrap();
    assert_eq!(count.minimum, Some(json!(1)));
    assert_eq!(count.maximum, Some(json!(5)));
    assert_eq!(count.default_value, Some(json!(3)));
    let ratio = elicitation
        .fields
        .iter()
        .find(|field| field.id == "ratio")
        .unwrap();
    assert_eq!(ratio.minimum, Some(json!(0.25)));
    assert_eq!(ratio.maximum, Some(json!(0.75)));
    assert_eq!(ratio.default_value, Some(json!(0.5)));
    let choice = elicitation
        .fields
        .iter()
        .find(|field| field.id == "choice")
        .unwrap();
    assert_eq!(choice.options[0].label, "Allow");
    assert_eq!(choice.default_value, Some(json!("allow")));
    let tags = elicitation
        .fields
        .iter()
        .find(|field| field.id == "tags")
        .unwrap();
    assert_eq!(tags.min_items, Some(1));
    assert_eq!(tags.max_items, Some(2));
    assert_eq!(tags.default_value, Some(json!(["a"])));
    let titled_tags = elicitation
        .fields
        .iter()
        .find(|field| field.id == "titledTags")
        .unwrap();
    assert_eq!(titled_tags.options[0].label, "Tag X");
    assert_eq!(titled_tags.default_value, Some(json!(["x"])));
    assert!(!format!("{elicitation:?}").contains("never-retain"));

    let unsupported_openai = InteractionRequest::decode(
        "mcpServer/elicitation/request",
        json!({
            "threadId": "thread-1", "turnId": null, "serverName": "custom",
            "mode": "openai/form", "message": "Unsupported form",
            "requestedSchema": {"type": "object", "properties": {"file": {"type": "object"}}}
        }),
    )
    .unwrap()
    .unwrap();
    let InteractionRequest::McpElicitation(unsupported_openai) = unsupported_openai else {
        panic!("expected OpenAI elicitation")
    };
    assert!(!unsupported_openai.renderable);
    assert!(unsupported_openai.fields.is_empty());

    let unsafe_url = InteractionRequest::decode(
        "mcpServer/elicitation/request",
        json!({
            "threadId": "thread-1", "turnId": null, "serverName": "custom",
            "mode": "url", "message": "Open page", "url": "javascript:alert(1)",
            "elicitationId": "elicit-1"
        }),
    )
    .unwrap()
    .unwrap();
    let InteractionRequest::McpElicitation(unsafe_url) = unsafe_url else {
        panic!("expected URL elicitation")
    };
    assert!(!unsafe_url.renderable);

    assert_eq!(
        InteractionRequest::decode(
            "item/tool/call",
            json!({
                "threadId": "thread-1", "turnId": "turn-1", "callId": "call-1",
                "namespace": "workspace", "tool": "summarize",
                "arguments": {"document": "secret-body", "style": "short"}
            }),
        )
        .unwrap(),
        None,
        "dynamic tools are programmatic callbacks and none are advertised"
    );

    assert!(matches!(
        InteractionRequest::decode(
            "execCommandApproval",
            json!({
                "conversationId": "thread-legacy", "callId": "call-legacy",
                "command": ["cargo", "test"], "cwd": "D:\\workspace",
                "reason": "legacy", "parsedCmd": []
            })
        )
        .unwrap(),
        Some(InteractionRequest::LegacyCommandApproval(_))
    ));
    assert!(matches!(
        InteractionRequest::decode(
            "applyPatchApproval",
            json!({
                "conversationId": "thread-legacy", "callId": "patch-legacy",
                "fileChanges": {}, "reason": "legacy patch", "grantRoot": null
            })
        )
        .unwrap(),
        Some(InteractionRequest::LegacyFileApproval(_))
    ));
}

#[test]
fn thread_settings_updates_are_recognized_and_fail_closed() {
    let settings = json!({
        "cwd": "D:\\workspace",
        "approvalPolicy": "on-request",
        "approvalsReviewer": "user",
        "sandboxPolicy": {"type": "readOnly"},
        "activePermissionProfile": null,
        "model": "deepseek/deepseek-v4-pro",
        "modelProvider": "catalyst",
        "serviceTier": null,
        "effort": "high",
        "summary": "auto",
        "collaborationMode": {"mode": "default", "settings": {}},
        "multiAgentMode": "explicitRequestOnly",
        "personality": null
    });
    let decoded = ConversationNotification::decode(
        "thread/settings/updated",
        json!({"threadId": "thread-1", "threadSettings": settings}),
    )
    .unwrap();
    assert_eq!(
        decoded,
        Some(ConversationNotification::ThreadSettingsUpdated {
            thread_id: "thread-1".to_string(),
            model: "deepseek/deepseek-v4-pro".to_string(),
            model_provider: "catalyst".to_string(),
            reasoning_effort: Some("high".to_string()),
        }),
        "native exact model settings must be projected",
    );

    let malformed = ConversationNotification::decode(
        "thread/settings/updated",
        json!({
            "threadId": "thread-1",
            "threadSettings": {
                "cwd": "D:\\workspace",
                "approvalPolicy": "on-request",
                "approvalsReviewer": "user",
                "sandboxPolicy": {"type": "readOnly"},
                "activePermissionProfile": null,
                "model": "deepseek/deepseek-v4-pro",
                "modelProvider": "catalyst",
                "serviceTier": null,
                "effort": "high",
                "summary": "auto",
                "collaborationMode": {"mode": "default", "settings": {}},
                "multiAgentMode": "explicitRequestOnly",
                "personality": null,
                "secretPrefix": "must-not-be-accepted"
            }
        }),
    );
    assert!(
        malformed.is_err(),
        "unknown settings fields must fail closed"
    );
}

#[test]
fn turn_input_history_decodes_nested_attachments_and_legacy_defaults() {
    let response: TurnInputsListResponse = serde_json::from_value(json!({
        "inputs": [{
            "clientRequestId": "request-1",
            "threadId": "thread-1",
            "turnId": "turn-1",
            "attachments": [{
                "name": "research", "path": "/tmp/research", "kind": "file",
                "entryKind": "directory",
                "files": [{"name": "brief.pdf", "path": "/tmp/research/brief.pdf", "kind": "file"}]
            }]
        }]
    }))
    .unwrap();

    assert_eq!(response.inputs[0].attachments[0].files.len(), 1);
    assert!(
        serde_json::from_value::<TurnInputsListResponse>(json!({
            "inputs": [], "unknown": true
        }))
        .is_err()
    );
}
