// Boundary: strict Local API PPT Pro DTO tests.

use catalyst_local_api::ppt_pro::{
    PptProConversationStartRequest, PptProStartRequest, PptProTemplateResource,
};

#[test]
fn start_request_rejects_client_controlled_runtime_fields() {
    let base = serde_json::json!({
        "mode": "create",
        "scenario": "investmentCommittee",
        "otherScenario": null,
        "focuses": [],
        "customFocus": null,
        "pages": {"type": "adaptive"},
        "template": {"type": "template", "templateId": "personal-1"},
        "referenceFileIds": [format!("file-{}", "a".repeat(64))],
        "otherRequirements": ""
    });

    for (field, value) in [
        ("model", serde_json::json!("openai/another-model")),
        ("modelProvider", serde_json::json!("another-provider")),
        ("skills", serde_json::json!([])),
        ("threadSource", serde_json::json!("forged")),
        ("prompt", serde_json::json!("hidden override")),
    ] {
        let mut injected = base.clone();
        injected[field] = value;
        assert!(
            serde_json::from_value::<PptProStartRequest>(injected).is_err(),
            "{field} must be rejected"
        );
    }
}

#[test]
fn conversation_start_accepts_optional_model_selection_and_rejects_runtime_overrides() {
    let request: PptProConversationStartRequest = serde_json::from_value(serde_json::json!({
        "intake": {
            "mode": "create",
            "scenario": "investmentCommittee",
            "focuses": [],
            "pages": {"type": "adaptive"},
            "template": {"type": "template", "templateId": "personal-1"},
            "referenceFileIds": [],
            "otherRequirements": ""
        }
    }))
    .unwrap();
    assert!(matches!(request.intake, PptProStartRequest::Create { .. }));

    assert!(request.model.is_none());
    assert!(request.reasoning_effort.is_none());
    let mut selected = serde_json::to_value(&request).unwrap();
    selected["model"] = serde_json::json!("deepseek/deepseek-flash");
    selected["reasoningEffort"] = serde_json::json!("max");
    let decoded: PptProConversationStartRequest = serde_json::from_value(selected.clone()).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), selected);

    for forbidden in [
        "modelProvider",
        "skills",
        "threadSource",
        "prompt",
        "reasoningEffort",
        "approvalPolicy",
        "approvalsReviewer",
        "sandbox",
    ] {
        let mut injected = serde_json::to_value(&request).unwrap();
        injected[forbidden] = serde_json::json!("forged");
        assert!(
            serde_json::from_value::<PptProConversationStartRequest>(injected).is_err(),
            "{forbidden} must be rejected"
        );
    }
}

#[test]
fn template_resource_has_no_processing_or_registry_status() {
    let resource = PptProTemplateResource {
        id: "personal-a".to_owned(),
        kind: catalyst_ppt_pro::TemplateKind::Personal,
        display_name: "我的模板".to_owned(),
        source_sha256: "a".repeat(64),
        size_bytes: 42,
        preview_base64: None,
        preview_media_type: None,
        created_at: Some("2026-07-27T00:00:00Z".to_owned()),
        status: catalyst_ppt_pro::TemplateStatus::Ready,
        compiler_version: Some("1".to_owned()),
        available_roles: vec![
            catalyst_ppt_pro::TemplateRole::Cover,
            catalyst_ppt_pro::TemplateRole::Body,
        ],
        compiled_at: Some("2026-07-27T00:01:00Z".to_owned()),
    };
    let object = serde_json::to_value(resource).unwrap();

    for forbidden in [
        "parseStatus",
        "compiler",
        "registry",
        "previewBase64",
        "previewMediaType",
    ] {
        assert!(object.get(forbidden).is_none());
    }
    assert_eq!(object["status"], "ready");
}

#[test]
fn revision_request_is_discriminated_and_rejects_create_only_fields() {
    let request: PptProStartRequest = serde_json::from_value(serde_json::json!({
        "mode": "reviseExisting",
        "sourcePptxFileId": format!("file-{}", "a".repeat(64)),
        "referenceFileIds": [],
        "otherRequirements": "修改第 3 页"
    }))
    .unwrap();
    assert!(matches!(request, PptProStartRequest::ReviseExisting { .. }));
    assert!(
        serde_json::from_value::<PptProStartRequest>(serde_json::json!({
            "mode": "reviseExisting",
            "sourcePptxFileId": format!("file-{}", "a".repeat(64)),
            "referenceFileIds": [],
            "otherRequirements": "修改第 3 页",
            "pages": {"type": "adaptive"}
        }))
        .is_err()
    );
}
