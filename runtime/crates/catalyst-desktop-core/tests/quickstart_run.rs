use catalyst_desktop_core::application::prompt_assembly::PromptProvenance;
use catalyst_desktop_core::application::quickstart_contributor::{
    QuickStartContributionError, QuickStartContributor, QuickStartInput,
};
use catalyst_desktop_core::domain::quickstarts::{
    QuickStartDefinition, QuickStartId, QuickStartInputField, QuickStartInputKind,
};
use catalyst_desktop_core::domain::quickstarts::{QuickStartHistoryStatus, QuickStartRunSnapshot};
use catalyst_desktop_core::domain::skills::AtomicSkillRef;
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::infrastructure::sqlite::quickstart_run_repository::SqliteQuickStartRunRepository;

fn definition() -> QuickStartDefinition {
    QuickStartDefinition {
        id: QuickStartId::new("memo").unwrap(),
        version: "1.0.0".to_string(),
        label: "专业备忘录".to_string(),
        description: "形成备忘录".to_string(),
        prompt_template: "主题：{{topic}}\n事实：{{facts}}".to_string(),
        input_fields: vec![
            QuickStartInputField {
                id: "topic".to_string(),
                label: "主题".to_string(),
                kind: QuickStartInputKind::Text,
                required: true,
                placeholder: None,
                help_text: None,
                default_value: None,
                options: Vec::new(),
                minimum: None,
                maximum: None,
            },
            QuickStartInputField {
                id: "facts".to_string(),
                label: "事实".to_string(),
                kind: QuickStartInputKind::LongText,
                required: true,
                placeholder: None,
                help_text: None,
                default_value: None,
                options: Vec::new(),
                minimum: None,
                maximum: None,
            },
        ],
        atomic_skill: Some(AtomicSkillRef::new("evidence-draft", "1.0.9", "a".repeat(64)).unwrap()),
        allowed_artifact_kinds: vec!["document".to_string()],
        output_format: "Word".to_string(),
    }
}

#[test]
fn contributor_renders_structured_input_and_returns_exact_atomic_release() {
    let contribution = QuickStartContributor::new(definition())
        .contribute(QuickStartInput {
            edited_prompt: None,
            values: vec![
                ("topic".to_string(), "并购建议".to_string()),
                ("facts".to_string(), "收入增长但客户集中".to_string()),
            ],
        })
        .unwrap();

    assert_eq!(
        contribution.block.provenance(),
        PromptProvenance::QuickStart
    );
    assert_eq!(
        contribution.block.expose_for_gateway(),
        "主题：并购建议\n事实：收入增长但客户集中"
    );
    assert_eq!(contribution.atomic_skill, definition().atomic_skill);
    assert_eq!(contribution.config_version, "1.0.0");
}

#[test]
fn edited_prompt_is_honored_but_missing_required_or_unknown_inputs_fail_closed() {
    let contributor = QuickStartContributor::new(definition());
    let edited = contributor
        .contribute(QuickStartInput {
            edited_prompt: Some("用户编辑后的完整 prompt".to_string()),
            values: vec![
                ("topic".to_string(), "主题".to_string()),
                ("facts".to_string(), "事实".to_string()),
            ],
        })
        .unwrap();
    assert_eq!(edited.block.expose_for_gateway(), "用户编辑后的完整 prompt");

    let missing = contributor.contribute(QuickStartInput {
        edited_prompt: None,
        values: vec![("topic".to_string(), "主题".to_string())],
    });
    assert_eq!(
        missing.unwrap_err(),
        QuickStartContributionError::MissingRequiredInput
    );
    let unknown = contributor.contribute(QuickStartInput {
        edited_prompt: None,
        values: vec![
            ("topic".to_string(), "主题".to_string()),
            ("facts".to_string(), "事实".to_string()),
            ("secret".to_string(), "no".to_string()),
        ],
    });
    assert_eq!(
        unknown.unwrap_err(),
        QuickStartContributionError::UnknownInput
    );
}

#[test]
fn sqlite_round_trips_old_config_without_effective_prompt() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite3");
    let database = WorkspaceDatabase::open(&path).unwrap();
    let snapshot = QuickStartRunSnapshot::new("request-1", definition());
    let repository = SqliteQuickStartRunRepository::new(database.connection());
    repository.save(&snapshot).unwrap();
    assert_eq!(
        repository.read("request-1").unwrap(),
        Some(snapshot.clone())
    );
    drop(database);

    let reopened = WorkspaceDatabase::open(&path).unwrap();
    assert_eq!(
        SqliteQuickStartRunRepository::new(reopened.connection())
            .read("request-1")
            .unwrap(),
        Some(snapshot)
    );
    let bytes = std::fs::read(path).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("EDITED EFFECTIVE PROMPT"));
}

#[test]
fn history_lists_only_safe_accepted_and_failed_summaries() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqliteQuickStartRunRepository::new(database.connection());
    repository
        .save(&QuickStartRunSnapshot::new("accepted-run", definition()))
        .unwrap();
    repository
        .mark_accepted("accepted-run", "thread-1", "turn-1", "专业备忘录", 20)
        .unwrap();
    repository
        .save(&QuickStartRunSnapshot::new("failed-run", definition()))
        .unwrap();
    repository
        .mark_failed("failed-run", "专业备忘录", 30)
        .unwrap();

    let history = repository.list_history(30).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].status, QuickStartHistoryStatus::Failed);
    assert_eq!(history[1].status, QuickStartHistoryStatus::Accepted);
    assert_eq!(history[1].thread_id.as_deref(), Some("thread-1"));
    assert_eq!(history[1].turn_id.as_deref(), Some("turn-1"));
    let encoded = serde_json::to_string(&history).unwrap();
    assert!(!encoded.contains("prompt_template"));
    assert!(!encoded.contains("edited_prompt"));
    assert!(!encoded.contains("reference.pdf"));
    assert!(!encoded.contains("definition_json"));
}
