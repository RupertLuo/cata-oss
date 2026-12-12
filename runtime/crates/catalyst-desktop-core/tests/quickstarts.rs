use catalyst_desktop_core::application::quickstart_service::QuickStartService;
use catalyst_desktop_core::domain::quickstarts::{
    QuickStartDefinition, QuickStartId, QuickStartRunSnapshot,
};
use catalyst_desktop_core::domain::skills::AtomicSkillRef;

const CONFIGS: &[(&str, &str)] = &[
    (
        "comparable-cases.json",
        include_str!("../../catalyst-app-server/resources/quickstarts/comparable-cases.json"),
    ),
    (
        "professional-memo.json",
        include_str!("../../catalyst-app-server/resources/quickstarts/professional-memo.json"),
    ),
    (
        "market-research.json",
        include_str!("../../catalyst-app-server/resources/quickstarts/market-research.json"),
    ),
];

fn release(id: &str, digest: char) -> AtomicSkillRef {
    AtomicSkillRef::new(id, "1.0.9", digest.to_string().repeat(64)).unwrap()
}

fn production_release(id: &str, version: &str, digest: char) -> AtomicSkillRef {
    AtomicSkillRef::new(id, version, digest.to_string().repeat(64)).unwrap()
}

#[test]
fn exactly_three_non_meeting_quickstarts_bind_by_skill_id_to_the_active_release() {
    // Versions are owned by the active bundle: QuickStarts bind by skill ID
    // only, so arbitrary release versions must bind and flow through.
    let releases = vec![
        production_release("finding-market-comparable-cases", "9.9.9", 'b'),
        production_release("professional-memo-writing", "1.0.4", 'c'),
        production_release("market-research-report", "1.0.99", 'd'),
    ];
    let service = QuickStartService::load(CONFIGS, &releases);

    assert!(service.diagnostics().is_empty());
    assert_eq!(
        service.catalog()[2].default_skill,
        Some(production_release("market-research-report", "1.0.99", 'd'))
    );
    let definitions = service.available();
    assert_eq!(definitions.len(), 3);
    assert_eq!(
        definitions
            .iter()
            .map(|definition| definition.id.as_str())
            .collect::<Vec<_>>(),
        ["comparable-cases", "professional-memo", "market-research"]
    );
    for definition in definitions {
        assert_eq!(definition.version, "1.1.0");
        assert!(!definition.label.trim().is_empty());
        assert!(!definition.description.trim().is_empty());
        assert!(!definition.prompt_template.trim().is_empty());
        assert!(!definition.allowed_artifact_kinds.is_empty());
        assert!(!definition.id.as_str().contains("meeting"));
        assert!(!definition.label.contains("会议纪要"));
    }
    assert_eq!(
        definitions
            .iter()
            .map(|item| item.label.as_str())
            .collect::<Vec<_>>(),
        ["案例检索", "专业备忘录及文档撰写", "行业研究报告撰写"]
    );
    assert!(definitions[1].input_fields.is_empty());
    assert_eq!(
        definitions[0].input_fields[0].default_value.as_deref(),
        Some("case-statistics")
    );
    assert_eq!(definitions[2].input_fields.len(), 3);
    assert_eq!(
        definitions[2].input_fields[1].default_value.as_deref(),
        Some("professional")
    );
    let market = definitions
        .iter()
        .find(|definition| definition.id.as_str() == "market-research")
        .unwrap();
    assert_eq!(
        market.atomic_skill,
        Some(production_release("market-research-report", "1.0.99", 'd'))
    );
}

#[test]
fn unknown_fields_and_missing_exact_releases_disable_only_the_invalid_item() {
    let invalid = r#"{
      "schemaVersion": 1,
      "id": "invalid",
      "version": "1.0.0",
      "label": "无效",
      "description": "无效配置",
      "promptTemplate": "test",
      "inputFields": [{"id":"goal","label":"目标","kind":"text","required":true}],
      "atomicSkill": null,
      "allowedArtifactKinds": ["document"],
      "unexpected": true
    }"#;
    let valid = CONFIGS
        .iter()
        .find(|(name, _)| *name == "comparable-cases.json")
        .unwrap();
    let requires_release = CONFIGS
        .iter()
        .find(|(name, _)| *name == "professional-memo.json")
        .unwrap();
    let service = QuickStartService::load(
        &[("invalid.json", invalid), *valid, *requires_release],
        &[production_release(
            "finding-market-comparable-cases",
            "1.0.2",
            'a',
        )],
    );

    assert_eq!(service.available().len(), 1);
    assert_eq!(service.catalog().len(), 2);
    assert!(
        !service
            .catalog()
            .iter()
            .find(|item| item.id.as_str() == "professional-memo")
            .unwrap()
            .available
    );
    assert_eq!(service.available()[0].id.as_str(), "comparable-cases");
    assert_eq!(service.diagnostics().len(), 2);
    let encoded = format!("{:?}", service.diagnostics());
    assert!(!encoded.contains("promptTemplate"));
    assert!(!encoded.contains("evidence-draft"));
}

#[test]
fn run_snapshot_keeps_the_original_configuration_when_catalog_changes() {
    let definition = QuickStartDefinition {
        id: QuickStartId::new("memo").unwrap(),
        version: "1.0.0".to_string(),
        label: "专业备忘录".to_string(),
        description: "描述".to_string(),
        prompt_template: "原始模板 {{goal}}".to_string(),
        input_fields: Vec::new(),
        atomic_skill: Some(release("evidence-draft", 'c')),
        allowed_artifact_kinds: vec!["document".to_string()],
        output_format: "Word".to_string(),
    };
    let snapshot = QuickStartRunSnapshot::new("run-1", definition.clone());

    assert_eq!(snapshot.definition, definition);
    assert_eq!(snapshot.definition.version, "1.0.0");
}
