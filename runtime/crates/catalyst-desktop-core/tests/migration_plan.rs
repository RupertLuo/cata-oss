use std::fs;

use catalyst_desktop_core::migration::{
    IbToolsSource, MigrationAction, MigrationEntityKind, MigrationPayload, build_migration_plan,
};

#[test]
fn builds_a_deterministic_read_only_plan_and_skips_all_evidencefs_data() {
    let fixture = Fixture::new();
    let source = IbToolsSource::new(fixture.source.path());
    let before = snapshot(fixture.source.path());

    let first = build_migration_plan(&source);
    let second = build_migration_plan(&source);

    assert_eq!(first, second);
    assert_eq!(
        snapshot(fixture.source.path()),
        before,
        "analysis must be read-only"
    );
    assert!(
        first
            .items
            .windows(2)
            .all(|pair| pair[0].import_key <= pair[1].import_key)
    );

    let project = first.item("project:ws-project");
    assert_eq!(project.action, MigrationAction::Migrate);
    assert!(matches!(
        project.payload,
        Some(MigrationPayload::Project(_))
    ));
    assert_eq!(
        first.item("task:task-child").action,
        MigrationAction::Migrate
    );

    let evidence = first.item("evidencefs:file:evidence-file-1");
    assert_eq!(evidence.entity_kind, MigrationEntityKind::EvidenceFs);
    assert_eq!(evidence.action, MigrationAction::Skip);
    assert_eq!(
        evidence.reason_code.as_deref(),
        Some("EVIDENCE_FS_UNSUPPORTED")
    );
    assert_eq!(
        first.item("evidencefs:store").reason_code.as_deref(),
        Some("EVIDENCE_FS_UNSUPPORTED")
    );
    assert_eq!(
        first
            .item("evidencefs:task:task-parent")
            .reason_code
            .as_deref(),
        Some("EVIDENCE_FS_UNSUPPORTED")
    );
    assert_eq!(
        first
            .item("evidencefs:context:session-fallback:0")
            .reason_code
            .as_deref(),
        Some("EVIDENCE_FS_UNSUPPORTED")
    );
    assert!(
        first
            .items
            .iter()
            .filter(|item| item.entity_kind == MigrationEntityKind::EvidenceFs)
            .all(|item| item.payload.is_none()),
        "legacy evidence links are never converted into atoms or imported payloads"
    );

    assert_eq!(
        first.item("session:session-compatible").action,
        MigrationAction::Migrate
    );
    assert_eq!(
        first.item("session:session-fallback").action,
        MigrationAction::Fallback
    );
    assert_eq!(
        first
            .item("session:session-fallback")
            .reason_code
            .as_deref(),
        Some("THREAD_FALLBACK_AND_CONTEXT_RESELECT_REQUIRED")
    );
    assert_eq!(
        first.item("session:session-quickstart").action,
        MigrationAction::Fallback
    );
    assert!(matches!(
        first.item("session:session-quickstart").payload,
        Some(MigrationPayload::Session(ref session)) if session.quickstart_id.as_deref() == Some("market-research-report")
    ));

    assert_eq!(first.item("setting:theme").action, MigrationAction::Migrate);
    for key in ["deepseek_api_key", "siliconflow_api_key", "tavily_api_key"] {
        let item = first.item(&format!("setting:{key}"));
        assert_eq!(item.action, MigrationAction::Skip);
        assert_eq!(
            item.reason_code.as_deref(),
            Some("CREDENTIALS_MANAGED_BY_SERVER")
        );
        assert!(!format!("{first:?}").contains("fixture-secret-never-export"));
    }
}

#[test]
fn reports_missing_paths_corrupt_json_and_unknown_session_schemas_without_guessing() {
    let fixture = Fixture::new();
    let state_path = fixture.source.path().join("runtime/catalyst-state.json");
    let current_root = fixture
        .project
        .path()
        .to_string_lossy()
        .replace('\\', "\\\\");
    let missing_root = fixture
        .source
        .path()
        .join("missing-project")
        .to_string_lossy()
        .replace('\\', "\\\\");
    let state = fs::read_to_string(&state_path)
        .unwrap()
        .replace(&current_root, &missing_root);
    fs::write(&state_path, state).unwrap();
    let plan = build_migration_plan(&IbToolsSource::new(fixture.source.path()));
    assert_eq!(
        plan.item("project:ws-project").action,
        MigrationAction::Error
    );
    assert_eq!(
        plan.item("project:ws-project").reason_code.as_deref(),
        Some("SOURCE_PATH_MISSING")
    );

    fs::write(
        fixture.source.path().join("runtime/agent-session.json"),
        r#"{"schema_version":99,"sessions":[]}"#,
    )
    .unwrap();
    let unknown = build_migration_plan(&IbToolsSource::new(fixture.source.path()));
    assert_eq!(
        unknown.item("source:sessions").action,
        MigrationAction::Error
    );
    assert_eq!(
        unknown.item("source:sessions").reason_code.as_deref(),
        Some("UNSUPPORTED_SESSION_SCHEMA")
    );

    fs::write(state_path, "{not-json").unwrap();
    let corrupt = build_migration_plan(&IbToolsSource::new(fixture.source.path()));
    assert_eq!(
        corrupt.item("source:state").reason_code.as_deref(),
        Some("CORRUPT_JSON")
    );
}

struct Fixture {
    source: tempfile::TempDir,
    project: tempfile::TempDir,
    _quickstart: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let source = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let quickstart = tempfile::tempdir().unwrap();
        fs::create_dir_all(source.path().join("runtime")).unwrap();
        fs::create_dir_all(source.path().join("runtime/evidencefs")).unwrap();
        fs::write(
            source.path().join("runtime/evidencefs/evidence.sqlite"),
            b"fixture",
        )
        .unwrap();

        let rollout_path = source.path().join("compatible-rollout.jsonl");
        let missing_rollout_path = source.path().join("missing.jsonl");
        write_template(
            source.path().join("runtime/catalyst-state.json"),
            include_str!("fixtures/ib-tools/catalyst-state.json"),
            &[
                ("${PROJECT_ROOT}", project.path()),
                ("${QUICKSTART_ROOT}", quickstart.path()),
            ],
        );
        write_template(
            source.path().join("runtime/agent-session.json"),
            include_str!("fixtures/ib-tools/agent-session.json"),
            &[
                ("${ROLLOUT_PATH}", rollout_path.as_path()),
                ("${MISSING_ROLLOUT_PATH}", missing_rollout_path.as_path()),
            ],
        );
        write_template(
            rollout_path,
            include_str!("fixtures/ib-tools/compatible-rollout.jsonl"),
            &[("${PROJECT_ROOT}", project.path())],
        );
        fs::write(
            source.path().join("settings.json"),
            include_str!("fixtures/ib-tools/settings.json"),
        )
        .unwrap();
        Self {
            source,
            project,
            _quickstart: quickstart,
        }
    }
}

fn write_template(
    path: impl AsRef<std::path::Path>,
    template: &str,
    values: &[(&str, &std::path::Path)],
) {
    let mut rendered = template.to_string();
    for (marker, value) in values {
        rendered = rendered.replace(marker, &value.to_string_lossy().replace('\\', "\\\\"));
    }
    fs::write(path, rendered).unwrap();
}

fn snapshot(root: &std::path::Path) -> Vec<(String, Vec<u8>)> {
    fn visit(root: &std::path::Path, current: &std::path::Path, out: &mut Vec<(String, Vec<u8>)>) {
        let mut entries = fs::read_dir(current)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            if path.is_dir() {
                visit(root, &path, out);
            } else {
                out.push((
                    path.strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .into_owned(),
                    fs::read(path).unwrap(),
                ));
            }
        }
    }
    let mut out = Vec::new();
    visit(root, root, &mut out);
    out
}
