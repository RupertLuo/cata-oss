pub mod desktop;
pub mod export;
pub mod methods;
pub mod types;

pub use desktop::*;
pub use methods::*;
pub use types::*;

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use serde_json::json;

    use super::*;

    #[test]
    fn unknown_operation_outcome_is_additive_and_exported() {
        let legacy = json!({"code": "artifact_storage_unavailable", "action": null});
        let decoded: CatalystRpcErrorData = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(decoded.outcome, None);
        assert_eq!(serde_json::to_value(decoded).unwrap(), legacy);
        let current =
            json!({"code": "artifact_storage_unavailable", "action": null, "outcome": "unknown"});
        let decoded: CatalystRpcErrorData = serde_json::from_value(current.clone()).unwrap();
        assert_eq!(decoded.outcome, Some(OperationOutcome::Unknown));
        assert_eq!(serde_json::to_value(decoded).unwrap(), current);
        let output = tempfile::tempdir().unwrap();
        export::export_all(output.path()).unwrap();
        let ts = std::fs::read_to_string(output.path().join("catalyst/ts/CatalystRpcErrorData.ts"))
            .unwrap();
        assert!(ts.contains("outcome?: OperationOutcome"));
        assert!(
            output
                .path()
                .join("catalyst/ts/OperationOutcome.ts")
                .exists()
        );
        let schema: serde_json::Value = serde_json::from_slice(
            &std::fs::read(
                output
                    .path()
                    .join("catalyst/json/CatalystRpcErrorData.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(schema["properties"]["outcome"].is_object());
        assert!(
            !schema["required"]
                .as_array()
                .unwrap()
                .iter()
                .any(|value| value == "outcome")
        );
    }

    #[test]
    fn catalyst_methods_are_unique_and_namespaced() {
        let unique = CATALYST_METHODS.iter().copied().collect::<HashSet<_>>();

        assert_eq!(unique.len(), CATALYST_METHODS.len());
        assert!(
            CATALYST_METHODS
                .iter()
                .all(|method| method.starts_with("catalyst/"))
        );
        assert!(
            !CATALYST_METHODS
                .iter()
                .any(|method| method.starts_with("catalyst/expert-team/"))
        );
    }

    #[test]
    fn schedule_parse_contract_is_strict_and_registered() {
        let params: ScheduleParseParams = serde_json::from_value(json!({
            "text": "明天下午两点产品评审",
            "imageDataUrl": null,
            "now": "2026-09-02T09:00:00+08:00",
            "timezone": "Asia/Shanghai"
        }))
        .unwrap();
        assert_eq!(params.timezone, "Asia/Shanghai");
        assert!(CATALYST_METHODS.contains(&SCHEDULE_PARSE_METHOD));
        assert!(
            serde_json::from_value::<ScheduleParseParams>(json!({
                "text": "开会",
                "imageDataUrl": null,
                "now": "2026-09-02T09:00:00+08:00",
                "timezone": "Asia/Shanghai",
                "threadId": "must-not-exist"
            }))
            .is_err()
        );
    }

    #[test]
    fn schedule_update_fields_are_optional_and_omitted_for_legacy_desktops() {
        let params: ScheduleParseParams = serde_json::from_value(json!({
            "text": "把产品评审改到后天",
            "imageDataUrl": null,
            "now": "2026-09-02T09:00:00+08:00",
            "timezone": "Asia/Shanghai",
            "existingItems": [{
                "id": "todo-1",
                "title": "产品评审",
                "startAt": null,
                "endAt": null,
                "dueAt": null,
                "allDay": false,
                "priority": "high"
            }]
        }))
        .unwrap();
        assert_eq!(params.existing_items.unwrap()[0].id, "todo-1");

        let item = |target_id: Option<&str>| ParsedScheduleItemSnapshot {
            title: "产品评审".to_string(),
            notes: None,
            start_at: None,
            end_at: None,
            due_at: None,
            all_day: false,
            priority: SchedulePrioritySnapshot::High,
            target_id: target_id.map(str::to_string),
        };
        let created = serde_json::to_value(item(None)).unwrap();
        assert!(created.get("targetId").is_none());
        let updated = serde_json::to_value(item(Some("todo-1"))).unwrap();
        assert_eq!(updated["targetId"], "todo-1");
    }

    #[test]
    fn account_quota_contract_is_private_and_stable() {
        assert!(CATALYST_METHODS.contains(&ACCOUNT_QUOTA_METHOD));
        assert_eq!(
            serde_json::to_value(AccountQuotaResponse::Available {
                remaining_points: 6_820.0,
                granted_points: 10_000.0,
                resets_at: Some(1_787_587_200_000),
            })
            .unwrap(),
            json!({
                "status": "available",
                "remainingPoints": 6820.0,
                "grantedPoints": 10000.0,
                "resetsAt": 1_787_587_200_000_i64,
            })
        );
        assert_eq!(
            serde_json::to_value(AccountQuotaResponse::Unavailable).unwrap(),
            json!({"status": "unavailable"})
        );
    }

    #[test]
    fn artifact_content_contract_is_strict_and_bounded_by_method() {
        let response: ArtifactContentResponse = serde_json::from_value(json!({
            "artifactId": "artifact-1",
            "digest": "a".repeat(64),
            "mimeType": "text/markdown",
            "contentBase64": "aGVsbG8="
        }))
        .unwrap();
        assert_eq!(response.artifact_id, "artifact-1");
        assert!(CATALYST_METHODS.contains(&ARTIFACT_CONTENT_METHOD));
        assert!(
            serde_json::from_value::<ArtifactContentResponse>(json!({
                "artifactId": "artifact-1",
                "digest": "a".repeat(64),
                "mimeType": "text/markdown",
                "contentBase64": "aGVsbG8=",
                "path": "/private/artifacts/object"
            }))
            .is_err()
        );
    }

    #[test]
    fn artifact_snapshot_includes_capture_metadata_without_a_database_schema_change() {
        let snapshot: ArtifactSnapshot = serde_json::from_value(json!({
            "id": "artifact-1",
            "digest": "a".repeat(64),
            "name": "report.docx",
            "size": 5,
            "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "materializedPath": "/app-data/artifacts/conversations/thread-1/turn-1/artifact-1/report.docx",
            "sourceRelativePath": "reports/report.docx",
            "captureKind": "autoCreated",
            "completionStatus": "complete",
            "finalizedAt": 11,
            "provenance": {
                "threadId": "thread-1",
                "turnId": "turn-1",
                "quickstartId": null,
                "configVersion": null,
                "skillReleases": []
            },
            "createdAt": 10
        }))
        .unwrap();
        assert!(snapshot.materialized_path.ends_with("report.docx"));
        assert_eq!(snapshot.source_relative_path, "reports/report.docx");
        assert_eq!(
            snapshot.capture_kind,
            ArtifactCaptureKindSnapshot::AutoCreated
        );
        assert_eq!(
            snapshot.completion_status,
            ArtifactCompletionStatusSnapshot::Complete
        );
        assert_eq!(snapshot.finalized_at, 11);
    }

    #[test]
    fn plugin_contract_keeps_catalog_metadata_separate_from_exact_grants() {
        let catalog = PluginCatalogEntrySnapshot {
            id: "drive".into(),
            version: Some("1.2.3".into()),
            available_version: Some("1.3.0".into()),
            update_available: true,
            display_name: "Drive".into(),
            description: Some("Files".into()),
            trust: PluginTrustSnapshot::Reviewed,
            installed: true,
            enabled: true,
            permissions: vec!["Read".into()],
            capability_roots: vec![PluginCapabilityRootSnapshot {
                id: "drive.read".into(),
                display_name: "drive.read".into(),
            }],
        };
        let value = serde_json::to_value(catalog).unwrap();
        assert_eq!(value["trust"], "reviewed");
        assert!(value.get("prompt").is_none());
        assert!(value.get("credential").is_none());

        for method in [
            PLUGIN_CATALOG_LIST_METHOD,
            THREAD_PLUGIN_GRANTS_READ_METHOD,
            THREAD_PLUGIN_GRANTS_UPDATE_METHOD,
        ] {
            assert!(CATALYST_METHODS.contains(&method));
        }
    }

    #[test]
    fn plugin_grant_contract_has_no_member_assignment() {
        let grant = PluginGrantSnapshot {
            plugin_id: "drive".to_string(),
            version: "1.2.3".to_string(),
            capability_root_id: "drive.read".to_string(),
            scope: PluginGrantScopeSnapshot::ThreadDefault,
        };

        assert_eq!(
            serde_json::to_value(grant).unwrap(),
            json!({
                "pluginId": "drive",
                "version": "1.2.3",
                "capabilityRootId": "drive.read",
                "scope": "threadDefault"
            })
        );
        assert!(
            serde_json::from_value::<PluginGrantSnapshot>(json!({
                "pluginId": "drive",
                "version": "1.2.3",
                "capabilityRootId": "drive.read",
                "scope": "threadDefault",
                "memberId": "reviewer"
            }))
            .is_err()
        );
    }

    #[test]
    fn runtime_payload_uses_camel_case() {
        let response = RuntimeReadResponse {
            product: "Catalyst".to_string(),
            version: "0.1.0".to_string(),
            private_protocol_version: PRIVATE_PROTOCOL_VERSION,
            capabilities: RuntimeCapabilities {
                provider_registry: true,
                credential_management: true,
                tavily_web_run: true,
                document_runtime: DocumentRuntimeReadinessSnapshot::Ready,
                private_skills: PrivateSkillReadinessSnapshot::Ready {
                    release_id: "skills-v1".to_string(),
                    release_sequence: 1,
                },
            },
        };

        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({
                "product": "Catalyst",
                "version": "0.1.0",
                "privateProtocolVersion": PRIVATE_PROTOCOL_VERSION,
                "capabilities": {
                    "providerRegistry": true,
                    "credentialManagement": true,
                    "tavilyWebRun": true,
                    "documentRuntime": "ready",
                    "privateSkills": {
                        "status": "ready",
                        "releaseId": "skills-v1",
                        "releaseSequence": 1
                    }
                }
            })
        );
    }

    #[test]
    fn credential_status_round_trips() {
        for (status, encoded) in [
            (CredentialStatus::Missing, "missing"),
            (CredentialStatus::Verified, "verified"),
            (CredentialStatus::Unverified, "unverified"),
            (CredentialStatus::Managed, "managed"),
            (CredentialStatus::EnvironmentOverride, "environmentOverride"),
        ] {
            let json = serde_json::to_string(&status).unwrap();
            assert_eq!(json, format!("\"{encoded}\""));
            assert_eq!(
                serde_json::from_str::<CredentialStatus>(&json).unwrap(),
                status
            );
        }
    }

    #[test]
    fn capability_catalog_contract_exposes_metadata_without_private_source_fields() {
        let response = CapabilityCatalogListResponse {
            packages: vec![CapabilityPackageSnapshot {
                id: "research-analyst".to_string(),
                version: "1.0.0".to_string(),
                kind: CapabilityPackageKindSnapshot::Skill,
                delivery: CapabilityDeliverySnapshot::PrivateEncrypted,
                origin: "catalyst".to_string(),
                exposure: CapabilityExposureSnapshot::User,
                metadata: CapabilityMetadataSnapshot {
                    display_name: "研究分析专家".to_string(),
                    description: "Research profile".to_string(),
                    short_description: None,
                },
                invocation_policy: CapabilityInvocationPolicySnapshot::Implicit,
            }],
        };

        let value = serde_json::to_value(response).unwrap();
        assert_eq!(value["packages"][0]["kind"], "skill");
        assert_eq!(value["packages"][0]["delivery"], "privateEncrypted");
        assert_eq!(value["packages"][0]["invocationPolicy"], "implicit");
        let encoded = value.to_string();
        for forbidden in ["path", "body", "prompt", "ciphertext", "key"] {
            assert!(!encoded.to_ascii_lowercase().contains(forbidden));
        }
        assert!(CATALYST_METHODS.contains(&CAPABILITY_CATALOG_LIST_METHOD));
    }

    #[test]
    fn capability_prewarm_contract_exposes_only_public_release_references() {
        let params = CapabilityPrewarmParams {
            releases: vec![SkillReferenceSnapshot {
                id: "research".to_string(),
                version: "1.0.0".to_string(),
            }],
        };
        let response = CapabilityPrewarmResponse {
            ready: params.releases.clone(),
        };

        assert_eq!(
            serde_json::to_value(params).unwrap(),
            json!({"releases": [{"id": "research", "version": "1.0.0"}]})
        );
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({"ready": [{"id": "research", "version": "1.0.0"}]})
        );
        assert_eq!(PRIVATE_PROTOCOL_VERSION, 43);
        assert_eq!(MINIMUM_SKILL_PRIVATE_PROTOCOL_VERSION, 40);
        assert!(CATALYST_METHODS.contains(&CAPABILITY_PREWARM_METHOD));
    }

    #[test]
    fn turn_start_contract_is_typed_and_rejects_unknown_fields() {
        let params: CatalystTurnStartParams = serde_json::from_value(json!({
            "clientRequestId": "request-1",
            "threadId": "thread-1",
            "placementRevision": 4,
            "prompt": "hello",
            "explicitSkills": [],
            "externalCapabilities": []
        }))
        .unwrap();
        assert_eq!(params.thread_id, "thread-1");
        assert!(
            serde_json::from_value::<CatalystTurnStartParams>(json!({
                "clientRequestId": "request-1",
                "threadId": "thread-1",
                "placementRevision": 4,
                "prompt": "hello",
                "explicitSkills": [],
                "externalCapabilities": [],
                "effectivePrompt": "must never cross this boundary"
            }))
            .is_err()
        );
        assert_eq!(PRIVATE_PROTOCOL_VERSION, 43);
        assert!(CATALYST_METHODS.contains(&CATALYST_TURN_START_METHOD));
    }

    #[test]
    fn turn_start_contract_round_trips_immutable_capability_selections() {
        let value = json!({
            "clientRequestId": "request-1",
            "threadId": "thread-1",
            "placementRevision": 4,
            "prompt": "hello",
            "attachments": [
                {
                    "name": "brief.pdf",
                    "path": "/tmp/brief.pdf",
                    "kind": "file"
                },
                {
                    "name": "chart.png",
                    "path": "/tmp/chart.png",
                    "kind": "image"
                }
            ],
            "explicitSkills": [{"id": "web-search", "version": "1.0.0"}],
            "externalCapabilities": [{
                "pluginId": "workspace-tools",
                "version": "2.1.0",
                "capabilityRootId": "drive.read"
            }]
        });

        let params: CatalystTurnStartParams = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(params.attachments.len(), 2);
        assert_eq!(params.attachments[0].kind, TurnAttachmentKindSnapshot::File);
        assert_eq!(
            params.attachments[1].kind,
            TurnAttachmentKindSnapshot::Image
        );
        assert_eq!(serde_json::to_value(params).unwrap(), value);

        assert!(
            serde_json::from_value::<TurnAttachmentSnapshot>(json!({
                "name": "brief.pdf",
                "path": "/tmp/brief.pdf",
                "kind": "file",
                "contents": "must never cross this boundary"
            }))
            .is_err()
        );

        let _compatible: CatalystTurnStartParams = serde_json::from_value(json!({
            "clientRequestId": "request-2",
            "threadId": "thread-2",
            "placementRevision": 0,
            "prompt": "hello",
            "explicitSkills": [],
            "externalCapabilities": []
        }))
        .unwrap();
    }

    #[test]
    fn turn_input_contract_round_trips_nested_display_attachments() {
        let directory = TurnAttachmentSnapshot {
            name: "research".to_string(),
            path: "/workspace/research".to_string(),
            kind: TurnAttachmentKindSnapshot::File,
            entry_kind: TurnAttachmentEntryKindSnapshot::Directory,
            files: vec![TurnAttachmentSnapshot {
                name: "brief.pdf".to_string(),
                path: "/workspace/research/brief.pdf".to_string(),
                kind: TurnAttachmentKindSnapshot::File,
                entry_kind: TurnAttachmentEntryKindSnapshot::File,
                files: Vec::new(),
            }],
        };
        let response = TurnInputsListResponse {
            inputs: vec![TurnInputSnapshot {
                client_request_id: "request-1".to_string(),
                thread_id: "thread-1".to_string(),
                turn_id: "turn-1".to_string(),
                attachments: vec![directory],
            }],
        };

        let encoded = serde_json::to_value(&response).unwrap();
        assert_eq!(
            encoded["inputs"][0]["attachments"][0]["entryKind"],
            "directory"
        );
        assert_eq!(
            serde_json::from_value::<TurnInputsListResponse>(encoded).unwrap(),
            response
        );
        assert!(CATALYST_METHODS.contains(&TURN_INPUTS_LIST_METHOD));
    }

    #[test]
    fn turn_input_contract_defaults_legacy_attachment_presentation_fields() {
        let attachment: TurnAttachmentSnapshot = serde_json::from_value(json!({
            "name": "brief.pdf",
            "path": "/tmp/brief.pdf",
            "kind": "file"
        }))
        .unwrap();
        assert_eq!(attachment.entry_kind, TurnAttachmentEntryKindSnapshot::File);
        assert!(attachment.files.is_empty());

        assert!(
            serde_json::from_value::<TurnInputsListParams>(json!({
                "threadId": "thread-1",
                "turnIds": ["turn-1"],
                "unexpected": true
            }))
            .is_err()
        );
    }

    #[test]
    fn turn_presentation_contract_separates_visible_and_selected_skills() {
        let presentation = TurnPresentationSnapshot {
            turn_id: "turn-1".to_string(),
            profile: TurnPresentationProfileSnapshot::Default,
            visible_skills: vec![TurnPresentationVisibleSkillSnapshot {
                id: "research".to_string(),
                version: "1.0.0".to_string(),
                display_name: "Research".to_string(),
            }],
            selected_skills: vec![
                TurnPresentationSelectedSkillSnapshot {
                    id: "evidence".to_string(),
                    version: "1.0.0".to_string(),
                    display_name: "Evidence".to_string(),
                    source: TurnPresentationSkillSourceSnapshot::Explicit,
                },
                TurnPresentationSelectedSkillSnapshot {
                    id: "research".to_string(),
                    version: "1.0.0".to_string(),
                    display_name: "Research".to_string(),
                    source: TurnPresentationSkillSourceSnapshot::QuickStart,
                },
            ],
        };
        let encoded = serde_json::to_value(TurnPresentationsListResponse {
            presentations: vec![presentation.clone()],
        })
        .unwrap();
        assert_eq!(
            encoded["presentations"][0]["visibleSkills"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            encoded["presentations"][0]["selectedSkills"][0]["source"],
            "explicit"
        );
        assert_eq!(
            encoded["presentations"][0]["selectedSkills"][1]["source"],
            "quickStart"
        );
        let serialized = encoded.to_string();
        for forbidden in ["prompt", "ciphertext", "decrypted"] {
            assert!(!serialized.to_ascii_lowercase().contains(forbidden));
        }
        assert_eq!(
            serde_json::from_value::<TurnPresentationsListResponse>(encoded)
                .unwrap()
                .presentations,
            [presentation]
        );
        assert!(CATALYST_METHODS.contains(&TURN_PRESENTATIONS_LIST_METHOD));
    }

    #[test]
    fn skill_defaults_contract_exposes_only_exact_atomic_references() {
        let response = ThreadSkillDefaultsSnapshotResponse {
            thread_id: "thread-1".to_string(),
            revision: 2,
            skills: vec![SkillReferenceSnapshot {
                id: "research".to_string(),
                version: "1.0.0".to_string(),
            }],
        };
        let encoded = serde_json::to_value(response).unwrap();
        assert_eq!(encoded["skills"][0]["id"], "research");
        assert!(encoded.get("ciphertextSha256").is_none());
        assert!(CATALYST_METHODS.contains(&THREAD_SKILL_DEFAULTS_READ_METHOD));
        assert!(CATALYST_METHODS.contains(&THREAD_SKILL_DEFAULTS_UPDATE_METHOD));
        assert!(!CATALYST_METHODS.iter().any(|method| {
            matches!(
                *method,
                "catalyst/skills/catalog/list"
                    | "catalyst/skills/selection/read"
                    | "catalyst/skills/draft/replace"
                    | "catalyst/skills/pin/update"
                    | "catalyst/skills/quickstart/disable"
            )
        }));
    }

    #[test]
    fn quickstart_contract_is_public_metadata_only_and_has_one_run_method() {
        let value = serde_json::to_value(QuickStartListResponse {
            quickstarts: vec![QuickStartSnapshot {
                id: "market-research".to_string(),
                version: "1.0.0".to_string(),
                label: "市场研究".to_string(),
                description: "描述".to_string(),
                prompt_template: "模板".to_string(),
                input_fields: Vec::new(),
                default_skill: Some(SkillReferenceSnapshot {
                    id: "market-research-report".to_string(),
                    version: "1.0.0".to_string(),
                }),
                allowed_artifact_kinds: vec!["document".to_string()],
                output_format: "Word".to_string(),
                available: true,
                unavailable_code: None,
            }],
        })
        .unwrap();
        assert_eq!(
            value["quickstarts"][0]["defaultSkill"],
            json!({"id": "market-research-report", "version": "1.0.0"})
        );
        let encoded = value.to_string();
        assert!(!encoded.contains("atomic"));
        assert!(!encoded.contains("ciphertext"));
        assert!(CATALYST_METHODS.contains(&QUICKSTART_LIST_METHOD));
        assert!(CATALYST_METHODS.contains(&QUICKSTART_RUN_METHOD));
        assert_eq!(PRIVATE_PROTOCOL_VERSION, 43);
    }

    #[test]
    fn credential_status_response_has_no_value_field() {
        let response = CredentialListResponse {
            credentials: vec![CredentialEntry {
                provider_id: "deepseek".to_string(),
                display_name: "DeepSeek".to_string(),
                group: CredentialGroup::ModelProviders,
                environment_variable: "DEEPSEEK_API_KEY".to_string(),
                status: CredentialStatus::Verified,
                base_url: None,
                default_base_url: Some("https://api.deepseek.com".to_string()),
            }],
        };

        let value = serde_json::to_value(response).unwrap();
        let encoded = serde_json::to_string(&value).unwrap();
        assert!(value["credentials"][0].get("value").is_none());
        assert!(!encoded.contains("secret-value"));
    }

    #[test]
    fn desktop_update_contract_keeps_feed_credentials_out_of_status() {
        let status = UpdateStatusResponse {
            current_version: "1.1.0".to_string(),
            state: UpdateLifecycleStateSnapshot::Available,
            release: Some(UpdateReleaseSnapshot {
                release_id: "release-1".to_string(),
                version: "1.2.0".to_string(),
                mandatory: false,
                minimum_supported_version: "1.0.0".to_string(),
                release_notes: "notes".to_string(),
                asset_length: 42,
                asset_sha512: "a".repeat(128),
                asset_sha256: "b".repeat(64),
                signing_subject: "CN=Catalyst Software".to_string(),
                release_status: "windows-complete".to_string(),
                source_commit: "c".repeat(40),
                manifest_length: 512,
                manifest_sha256: "d".repeat(64),
                manifest_key_id: "windows-release-v1".to_string(),
                manifest_signature: "signature".to_string(),
                signing_policy: "unsigned-internal".to_string(),
            }),
            error_code: None,
            recovery: Some(UpdateRecoverySnapshot {
                release_id: "release-0".to_string(),
                version: "1.1.0".to_string(),
                outcome: UpdateRecoveryOutcome::RolledBack,
                occurred_at: 1_999,
            }),
        };
        let encoded = serde_json::to_string(&status).unwrap();
        assert!(!encoded.contains("feed"));
        assert!(!encoded.contains("token"));

        let credential = UpdateDownloadCredentialResponse::new(
            "release-1".to_string(),
            "https://updates.example.test/feed?token=secret-marker".to_string(),
            2_000,
        );
        assert!(
            serde_json::to_string(&credential)
                .unwrap()
                .contains("secret-marker")
        );
        assert!(!format!("{credential:?}").contains("secret-marker"));
        for method in [
            UPDATE_CHECK_METHOD,
            UPDATE_STATUS_METHOD,
            UPDATE_DOWNLOAD_CREDENTIAL_METHOD,
            UPDATE_DOWNLOADED_METHOD,
            UPDATE_PREPARE_INSTALL_METHOD,
        ] {
            assert!(CATALYST_METHODS.contains(&method));
        }
    }

    #[test]
    fn account_status_payloads_are_minimal_and_secret_free() {
        let signed_out = AccountStatusResponse::signed_out("AUTH_REQUIRED");
        assert_eq!(
            serde_json::to_value(signed_out).unwrap(),
            json!({
                "authenticated": false,
                "code": "AUTH_REQUIRED"
            })
        );

        let signed_in = AccountStatusResponse::signed_in(
            AccountUserSnapshot {
                id: "user-1".to_string(),
                email: "user@example.com".to_string(),
                name: "Research User".to_string(),
                role: AccountRoleSnapshot::Admin,
            },
            "device-1".to_string(),
            AccountAccessState::Active,
            vec!["catalyst.access".to_string()],
        );
        let value = serde_json::to_value(signed_in).unwrap();
        assert_eq!(value["authenticated"], true);
        assert_eq!(value["user"]["id"], "user-1");
        assert_eq!(value["user"]["email"], "user@example.com");
        assert_eq!(value["user"]["name"], "Research User");
        assert_eq!(value["user"]["role"], "admin");
        assert_eq!(value["access"], "active");
        let encoded = value.to_string();
        for forbidden in ["token", "privateKey", "publicKey", "password"] {
            assert!(!encoded.contains(forbidden));
        }

        let better_auth = AccountStatusResponse::signed_in_without_device(
            AccountUserSnapshot {
                id: "canonical-user".to_string(),
                email: "verified@example.com".to_string(),
                name: "Verified User".to_string(),
                role: AccountRoleSnapshot::User,
            },
            AccountAccessState::Active,
            Vec::new(),
        );
        assert_eq!(
            serde_json::to_value(better_auth).unwrap(),
            json!({
                "authenticated": true,
                "user": {
                    "id": "canonical-user",
                    "email": "verified@example.com",
                    "name": "Verified User",
                    "role": "user"
                },
                "access": "active",
                "capabilities": []
            })
        );
    }

    #[test]
    fn account_mutation_contract_is_typed_and_registered() {
        assert_eq!(
            serde_json::to_value(AccountLoginParams {
                email: "user@example.com".to_string(),
                password: "password-marker".to_string(),
            })
            .unwrap(),
            json!({
                "email": "user@example.com",
                "password": "password-marker"
            })
        );
        assert_eq!(
            serde_json::to_value(AccountRegisterParams {
                name: "Research User".to_string(),
                email: "user@example.com".to_string(),
                password: "password-marker".to_string(),
                invite_code: "invite-marker".to_string(),
            })
            .unwrap(),
            json!({
                "name": "Research User",
                "email": "user@example.com",
                "password": "password-marker",
                "inviteCode": "invite-marker"
            })
        );
        assert_eq!(
            serde_json::to_value(AccountRedeemParams {
                invite_code: "invite-marker".to_string(),
            })
            .unwrap(),
            json!({"inviteCode": "invite-marker"})
        );
        for method in [
            ACCOUNT_LOGIN_METHOD,
            ACCOUNT_REGISTER_METHOD,
            ACCOUNT_REDEEM_METHOD,
            ACCOUNT_LOGOUT_METHOD,
        ] {
            assert!(CATALYST_METHODS.contains(&method));
        }
        assert_eq!(PRIVATE_PROTOCOL_VERSION, 43);
    }

    #[test]
    fn better_auth_account_contract_is_strict_registered_and_redacted() {
        let requests = [
            serde_json::to_value(AccountRegisterStartParams {
                name: "Research User".to_string(),
                email: "user@example.com".to_string(),
                password: "register-password-marker".to_string(),
            })
            .unwrap(),
            serde_json::to_value(AccountRegisterVerifyParams {
                email: "user@example.com".to_string(),
                otp: "register-otp-marker".to_string(),
            })
            .unwrap(),
            serde_json::to_value(AccountPasswordResetStartParams {
                email: "user@example.com".to_string(),
            })
            .unwrap(),
            serde_json::to_value(AccountPasswordResetCompleteParams {
                email: "user@example.com".to_string(),
                otp: "reset-otp-marker".to_string(),
                password: "reset-password-marker".to_string(),
            })
            .unwrap(),
            serde_json::to_value(AccountLoginV2Params {
                email: "user@example.com".to_string(),
                password: "login-password-marker".to_string(),
            })
            .unwrap(),
        ];
        assert_eq!(
            requests,
            [
                json!({
                    "name": "Research User",
                    "email": "user@example.com",
                    "password": "register-password-marker"
                }),
                json!({"email": "user@example.com", "otp": "register-otp-marker"}),
                json!({"email": "user@example.com"}),
                json!({
                    "email": "user@example.com",
                    "otp": "reset-otp-marker",
                    "password": "reset-password-marker"
                }),
                json!({"email": "user@example.com", "password": "login-password-marker"}),
            ]
        );

        for forbidden in [
            "invite",
            "inviteCode",
            "attemptId",
            "deviceId",
            "deviceLabel",
            "devicePublicKey",
            "devicePrivateKey",
        ] {
            let mut value = requests[0].clone();
            value[forbidden] = json!("forbidden-marker");
            assert!(serde_json::from_value::<AccountRegisterStartParams>(value).is_err());
        }
        assert!(
            serde_json::from_value::<AccountRegisterVerifyParams>(json!({
                "email": "user@example.com",
                "otp": "123456",
                "unexpected": true
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<AccountPasswordResetStartParams>(json!({
                "email": "user@example.com",
                "unexpected": true
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<AccountPasswordResetCompleteParams>(json!({
                "email": "user@example.com",
                "otp": "123456",
                "password": "secret",
                "unexpected": true
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<AccountLoginV2Params>(json!({
                "email": "user@example.com",
                "password": "secret",
                "unexpected": true
            }))
            .is_err()
        );

        let debug = format!(
            "{:?}{:?}{:?}{:?}{:?}",
            AccountRegisterStartParams {
                name: "Research User".to_string(),
                email: "user@example.com".to_string(),
                password: "register-password-marker".to_string(),
            },
            AccountRegisterVerifyParams {
                email: "user@example.com".to_string(),
                otp: "register-otp-marker".to_string(),
            },
            AccountPasswordResetStartParams {
                email: "reset-start@example.com".to_string(),
            },
            AccountPasswordResetCompleteParams {
                email: "user@example.com".to_string(),
                otp: "reset-otp-marker".to_string(),
                password: "reset-password-marker".to_string(),
            },
            AccountLoginV2Params {
                email: "user@example.com".to_string(),
                password: "login-password-marker".to_string(),
            }
        );
        for sensitive in [
            "Research User",
            "user@example.com",
            "reset-start@example.com",
            "register-password-marker",
            "register-otp-marker",
            "reset-otp-marker",
            "reset-password-marker",
            "login-password-marker",
        ] {
            assert!(!debug.contains(sensitive));
        }
        assert_eq!(debug.matches("[REDACTED]").count(), 11);

        for method in [
            ACCOUNT_REGISTER_START_METHOD,
            ACCOUNT_REGISTER_VERIFY_METHOD,
            ACCOUNT_PASSWORD_RESET_START_METHOD,
            ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD,
            ACCOUNT_LOGIN_V2_METHOD,
        ] {
            assert!(CATALYST_METHODS.contains(&method));
        }
        assert_eq!(
            serde_json::to_value(AccountLoginV2Response {
                authenticated: true
            })
            .unwrap(),
            json!({"authenticated": true})
        );
        assert_eq!(PRIVATE_PROTOCOL_VERSION, 43);
    }

    #[test]
    fn exporter_writes_complete_private_schema_tree() {
        let output = tempfile::tempdir().unwrap();

        export::export_all(output.path()).unwrap();

        assert!(
            output
                .path()
                .join("catalyst/ts/ProviderListResponse.ts")
                .exists()
        );
        assert!(
            output
                .path()
                .join("catalyst/json/ProviderListResponse.json")
                .exists()
        );
        for file in [
            "SkillReferenceSnapshot.ts",
            "ExternalCapabilitySnapshot.ts",
            "FileDeleteParams.ts",
            "FileDeleteResponse.ts",
            "QuickStartInputOptionSnapshot.ts",
            "AccountRegisterStartParams.ts",
            "AccountRegisterVerifyParams.ts",
            "AccountPasswordResetStartParams.ts",
            "AccountPasswordResetCompleteParams.ts",
            "AccountLoginV2Params.ts",
            "AccountLoginV2Response.ts",
        ] {
            assert!(output.path().join("catalyst/ts").join(file).exists());
        }
        let manifest: serde_json::Value = serde_json::from_slice(
            &std::fs::read(output.path().join("catalyst/manifest.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["privateProtocolVersion"], PRIVATE_PROTOCOL_VERSION);

        let methods = manifest["methods"].as_array().unwrap();
        assert!(
            methods
                .windows(2)
                .all(|pair| { pair[0].as_str().unwrap() <= pair[1].as_str().unwrap() })
        );
    }
}
