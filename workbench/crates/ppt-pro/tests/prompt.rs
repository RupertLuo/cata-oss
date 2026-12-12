// Boundary: PPT Pro intake validation and visible prompt projection tests.

use std::path::PathBuf;

use catalyst_ppt_pro::{
    MaterializedInput, MaterializedInputRole, PptProFocus, PptProPagePlan, PptProPageRange,
    PptProScenario, PptProStartInput, PptProValidationError, ResolvedPptProFile,
    SmartDesignSurface, TemplateSelection, ValidatedPptProIntake, validate_resolved_intake_files,
};

fn valid_input() -> PptProStartInput {
    PptProStartInput::Create {
        scenario: Some(PptProScenario::InvestmentCommittee),
        other_scenario: None,
        focuses: vec![
            PptProFocus::TechnicalDetails,
            PptProFocus::CompetitiveLandscape,
        ],
        custom_focus: None,
        pages: PptProPagePlan::Adaptive,
        template: TemplateSelection::SmartDesign {
            surface: SmartDesignSurface::Auto,
        },
        reference_file_ids: vec![file_id('a')],
        other_requirements: String::new(),
    }
}

#[test]
fn validation_enforces_required_and_conditional_fields() {
    let mut missing_scenario = valid_input();
    let PptProStartInput::Create { scenario, .. } = &mut missing_scenario else {
        unreachable!()
    };
    *scenario = None;
    assert_eq!(
        ValidatedPptProIntake::try_from(missing_scenario).unwrap_err(),
        PptProValidationError::ScenarioRequired
    );

    let mut other = valid_input();
    let PptProStartInput::Create {
        scenario,
        other_scenario,
        ..
    } = &mut other
    else {
        unreachable!()
    };
    *scenario = Some(PptProScenario::Other);
    *other_scenario = Some("   ".to_owned());
    assert_eq!(
        ValidatedPptProIntake::try_from(other).unwrap_err(),
        PptProValidationError::OtherScenarioRequired
    );

    let mut custom = valid_input();
    let PptProStartInput::Create { focuses, .. } = &mut custom else {
        unreachable!()
    };
    focuses.push(PptProFocus::Custom);
    assert_eq!(
        ValidatedPptProIntake::try_from(custom).unwrap_err(),
        PptProValidationError::CustomFocusRequired
    );

    for pages in [0, 201] {
        let mut exact = valid_input();
        let PptProStartInput::Create { pages: plan, .. } = &mut exact else {
            unreachable!()
        };
        *plan = PptProPagePlan::Exact { pages };
        assert_eq!(
            ValidatedPptProIntake::try_from(exact).unwrap_err(),
            PptProValidationError::InvalidPageCount
        );
    }

    let mut no_task = valid_input();
    let PptProStartInput::Create {
        reference_file_ids,
        other_requirements,
        ..
    } = &mut no_task
    else {
        unreachable!()
    };
    reference_file_ids.clear();
    *other_requirements = "  ".to_owned();
    assert_eq!(
        ValidatedPptProIntake::try_from(no_task).unwrap_err(),
        PptProValidationError::MissingTaskInput
    );
}

#[test]
fn validation_rejects_excessive_or_reused_file_handles() {
    let mut too_many = valid_input();
    let PptProStartInput::Create {
        reference_file_ids, ..
    } = &mut too_many
    else {
        unreachable!()
    };
    *reference_file_ids = (0..33).map(|index| format!("file-{index:064x}")).collect();
    assert!(ValidatedPptProIntake::try_from(too_many).is_err());

    let mut duplicate = valid_input();
    let PptProStartInput::Create {
        reference_file_ids, ..
    } = &mut duplicate
    else {
        unreachable!()
    };
    *reference_file_ids = vec![file_id('a'), file_id('a')];
    assert!(ValidatedPptProIntake::try_from(duplicate).is_err());

    let source_is_reference = PptProStartInput::ReviseExisting {
        source_pptx_file_id: file_id('a'),
        reference_file_ids: vec![file_id('a')],
        other_requirements: "修改结论页".to_owned(),
    };
    assert!(ValidatedPptProIntake::try_from(source_is_reference).is_err());
}

#[test]
fn resolved_intake_enforces_blob_uniqueness_and_byte_quotas_without_loading_files() {
    let source = resolved_file('a', '1', 100 * 1024 * 1024);
    let same_blob = resolved_file('b', '1', 1);
    assert_eq!(
        validate_resolved_intake_files(Some(&source), &[same_blob]).unwrap_err(),
        PptProValidationError::DuplicateFileContent
    );

    let oversized = resolved_file('c', '2', 100 * 1024 * 1024 + 1);
    assert_eq!(
        validate_resolved_intake_files(None, &[oversized]).unwrap_err(),
        PptProValidationError::FileTooLarge
    );

    let aggregate = (0..6)
        .map(|index| ResolvedPptProFile {
            handle_id: format!("file-{index:064x}"),
            blob_sha256: format!("{index:064x}"),
            size_bytes: 100 * 1024 * 1024,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        validate_resolved_intake_files(None, &aggregate).unwrap_err(),
        PptProValidationError::IntakeTooLarge
    );
}

#[test]
fn visible_prompt_projects_only_user_intake_and_leaves_workflow_routing_to_the_skill() {
    let mut input = valid_input();
    let PptProStartInput::Create {
        pages,
        template,
        other_requirements,
        ..
    } = &mut input
    else {
        unreachable!()
    };
    *pages = PptProPagePlan::Range {
        range: PptProPageRange::From10To20,
    };
    *template = TemplateSelection::Template {
        template_id: "builtin-white-light-v1".to_owned(),
    };
    *other_requirements = "强调结论先行".to_owned();
    let intake = ValidatedPptProIntake::try_from(input).unwrap();
    let materialized = vec![
        MaterializedInput {
            role: MaterializedInputRole::Template,
            original_name: "builtin-white-light-v1.pptx".to_owned(),
            relative_path: PathBuf::from(r"ppt-pro-inputs/template\builtin-white-light-v1.pptx"),
            sha256: "a".repeat(64),
            size_bytes: 1,
            template_identity: None,
            frame_pack_identity: None,
        },
        MaterializedInput {
            role: MaterializedInputRole::Reference,
            original_name: "reference.pdf".to_owned(),
            relative_path: PathBuf::from(r"ppt-pro-inputs/references\001-reference.pdf"),
            sha256: "b".repeat(64),
            size_bytes: 2,
            template_identity: None,
            frame_pack_identity: None,
        },
    ];

    let prompt = intake.to_visible_prompt(&materialized);
    assert!(prompt.contains("应用场景：投委会汇报材料"));
    assert!(prompt.contains("突出重点：技术细节、竞争格局"));
    assert!(prompt.contains("页数：10–20 页"));
    assert!(prompt.contains("模板文件：ppt-pro-inputs/template/builtin-white-light-v1.pptx"));
    assert!(prompt.contains("参考资料：ppt-pro-inputs/references/001-reference.pdf"));
    assert!(!prompt.contains('\\'));
    assert!(prompt.contains("PPT 任务参数（由 Workbench 根据表单生成）："));
    assert!(!prompt.contains("九组前置偏好确认"));
    assert!(!prompt.contains("请用户确认"));
    assert!(!prompt.contains("确认前不得开始制作 PPT"));
    assert!(!prompt.contains("以上项目已经由用户确认，请勿重复询问。"));
    assert!(!prompt.contains("仅补问完成任务确实缺少且无法自行判断的信息。"));
    assert!(!prompt.contains("/tmp/reference.pdf"));
}

#[test]
fn revise_existing_requires_source_and_instructions_and_projects_workspace_paths() {
    let missing_source = PptProStartInput::ReviseExisting {
        source_pptx_file_id: String::new(),
        reference_file_ids: vec![],
        other_requirements: "修改第 8 页".to_owned(),
    };
    assert_eq!(
        ValidatedPptProIntake::try_from(missing_source).unwrap_err(),
        PptProValidationError::SourcePresentationRequired
    );
    let missing_instructions = PptProStartInput::ReviseExisting {
        source_pptx_file_id: file_id('a'),
        reference_file_ids: vec![],
        other_requirements: "  ".to_owned(),
    };
    assert_eq!(
        ValidatedPptProIntake::try_from(missing_instructions).unwrap_err(),
        PptProValidationError::ModificationRequirementsRequired
    );

    let intake = ValidatedPptProIntake::try_from(PptProStartInput::ReviseExisting {
        source_pptx_file_id: file_id('a'),
        reference_file_ids: vec![file_id('b')],
        other_requirements: "只修改第 8–9 页并补一页".to_owned(),
    })
    .unwrap();
    let prompt = intake.to_visible_prompt(&[
        MaterializedInput {
            role: MaterializedInputRole::SourcePresentation,
            original_name: "source.pptx".to_owned(),
            relative_path: PathBuf::from(r"ppt-pro-inputs/source\source.pptx"),
            sha256: "c".repeat(64),
            size_bytes: 3,
            template_identity: None,
            frame_pack_identity: None,
        },
        MaterializedInput {
            role: MaterializedInputRole::Reference,
            original_name: "reference.pdf".to_owned(),
            relative_path: PathBuf::from(r"ppt-pro-inputs/references\001-reference.pdf"),
            sha256: "d".repeat(64),
            size_bytes: 4,
            template_identity: None,
            frame_pack_identity: None,
        },
    ]);
    assert!(prompt.contains("工作模式：修改现有 PPT（reviseExisting）"));
    assert!(prompt.contains("原始 PPT：ppt-pro-inputs/source/source.pptx"));
    assert!(prompt.contains("补充资料：ppt-pro-inputs/references/001-reference.pdf"));
    assert!(!prompt.contains('\\'));
    assert!(prompt.contains("只修改第 8–9 页并补一页"));
    assert!(prompt.contains("PPT 修改任务参数（由 Workbench 根据表单生成）："));
    assert!(!prompt.contains("以上项目已经由用户确认，请勿重复询问。"));
    assert!(!prompt.contains("九组前置偏好确认"));
    assert!(!prompt.contains("/Users/private"));
}

fn file_id(digit: char) -> String {
    format!("file-{}", digit.to_string().repeat(64))
}

fn resolved_file(handle: char, blob: char, size_bytes: u64) -> ResolvedPptProFile {
    ResolvedPptProFile {
        handle_id: file_id(handle),
        blob_sha256: blob.to_string().repeat(64),
        size_bytes,
    }
}

#[test]
fn smart_design_prompt_explicitly_attaches_no_fixed_template() {
    let intake = ValidatedPptProIntake::try_from(valid_input()).unwrap();
    let prompt = intake.to_visible_prompt(&[]);

    assert!(prompt.contains("模板：智能设计（自动选择正文基调；无固定模板）"));
    assert!(prompt.contains("页数：自适应"));
}

#[test]
fn smart_design_surface_only_constrains_regular_content_pages() {
    for (surface, label) in [
        (SmartDesignSurface::Light, "正文白底"),
        (SmartDesignSurface::Dark, "正文深底"),
    ] {
        let mut input = valid_input();
        let PptProStartInput::Create { template, .. } = &mut input else {
            unreachable!()
        };
        *template = TemplateSelection::SmartDesign { surface };

        let prompt = ValidatedPptProIntake::try_from(input)
            .unwrap()
            .to_visible_prompt(&[]);
        assert!(prompt.contains(&format!("模板：智能设计（{label}；无固定模板）")));
        assert!(!prompt.contains("所有页面"));
    }
}
