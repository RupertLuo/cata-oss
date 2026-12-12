#![cfg(unix)]

// Boundary: acceptance tests for PPT Pro thread-owned input copies and manifest roles.
mod support;

use std::fs;

use catalyst_ppt_pro::{
    MaterializedInputRole, PptMaterializationContext, PptOwnerContext, PptProError,
    PptProInputSources, PptProStore, SmartDesignSurface, TemplateKind, TemplateSelection,
    materialize_inputs_for_owner,
};
use tempfile::tempdir;

fn owner() -> PptOwnerContext {
    PptOwnerContext::new("account-a", "owner_a").unwrap()
}

fn materialization_context() -> PptMaterializationContext {
    PptMaterializationContext::account_thread(owner())
}

#[tokio::test]
async fn chat_template_snapshot_is_reused_and_tampering_is_rejected() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let cwd = temp.path().join("conversation");
    fs::create_dir(&cwd).unwrap();
    let source = temp.path().join("template.pptx");
    support::write_valid_pptx(&source);
    let pack = temp.path().join("pack");
    support::write_valid_frame_pack(&pack, &source);
    let template = store
        .publish_compiled_template(&source, &pack, "Template")
        .await
        .unwrap();
    let prepare = || catalyst_ppt_pro::prepare_template_snapshot(&store, &cwd, &template.record.id);
    let first = prepare().unwrap();
    let modified = fs::metadata(cwd.join(&first)).unwrap().modified().unwrap();
    assert_eq!(prepare().unwrap(), first);
    assert_eq!(
        fs::metadata(cwd.join(&first)).unwrap().modified().unwrap(),
        modified
    );
    assert_eq!(fs::read_dir(cwd.join("ppt-templates")).unwrap().count(), 1);
    fs::write(
        cwd.join(&first).parent().unwrap().join("frames/body.svg"),
        "modified",
    )
    .unwrap();
    assert!(
        prepare().is_err(),
        "never overwrite a modified snapshot to hide corruption"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn materialization_separates_template_and_references_without_overwriting() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let cwd = temp.path().join("conversation").join("w");
    fs::create_dir_all(&cwd).unwrap();

    let first_dir = temp.path().join("first");
    let second_dir = temp.path().join("second");
    fs::create_dir(&first_dir).unwrap();
    fs::create_dir(&second_dir).unwrap();
    let first = first_dir.join("同名资料.pdf");
    let second = second_dir.join("同名资料.pdf");
    fs::write(&first, b"first reference").unwrap();
    fs::write(&second, b"second reference").unwrap();

    let template_source = temp.path().join("template.pptx");
    support::write_valid_pptx(&template_source);
    let frame_pack = temp.path().join("frame-pack");
    support::write_valid_frame_pack(&frame_pack, &template_source);
    let stored = store
        .publish_compiled_template(&template_source, &frame_pack, "机构模板")
        .await
        .unwrap();
    let template = TemplateSelection::Template {
        template_id: stored.record.id.clone(),
    };
    let references = [first, second];
    let inputs = materialize_inputs_for_owner(
        &store,
        &materialization_context(),
        &cwd,
        PptProInputSources::Create {
            template: &template,
            references: &references,
        },
    )
    .unwrap();

    assert_eq!(inputs.len(), 3);
    assert!(
        inputs[0]
            .relative_path
            .starts_with("ppt-pro-inputs/template")
    );
    assert_eq!(
        inputs[1].relative_path,
        std::path::PathBuf::from("ppt-pro-inputs/references/001-同名资料.pdf")
    );
    assert_eq!(
        inputs[2].relative_path,
        std::path::PathBuf::from("ppt-pro-inputs/references/002-同名资料.pdf")
    );
    for input in &inputs {
        assert!(cwd.join(&input.relative_path).is_file());
        assert_eq!(input.sha256.len(), 64);
    }
    assert!(cwd.join("ppt-pro-inputs/manifest.json").is_file());
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(cwd.join("ppt-pro-inputs/manifest.json")).unwrap())
            .unwrap();
    assert_eq!(
        manifest["inputs"][0]["templateIdentity"]["templateId"],
        stored.record.id
    );
    assert_eq!(
        manifest["inputs"][0]["templateIdentity"]["kind"],
        "personal"
    );
    assert_eq!(
        manifest["inputs"][0]["framePackIdentity"]["compilerVersion"],
        catalyst_ppt_pro::FRAME_PACK_COMPILER_VERSION
    );
    assert!(manifest["inputs"][1].get("templateIdentity").is_none());

    assert!(matches!(
        materialize_inputs_for_owner(
            &store,
            &materialization_context(),
            &cwd,
            PptProInputSources::Create {
                template: &TemplateSelection::SmartDesign {
                    surface: SmartDesignSurface::Auto,
                },
                references: &[],
            },
        ),
        Err(PptProError::InputCopyFailed)
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn core_managed_personal_template_materializes_without_a_skill_global_registry() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("core-library"), owner()).unwrap();
    let source = temp.path().join("selected-template.pptx");
    support::write_valid_pptx(&source);
    let frame_pack = temp.path().join("frame-pack");
    support::write_valid_frame_pack(&frame_pack, &source);
    let stored = store
        .publish_compiled_template(&source, &frame_pack, "Selected template")
        .await
        .unwrap();
    let cwd = temp.path().join("conversation").join("w");
    fs::create_dir_all(&cwd).unwrap();
    let unrelated_skill_registry = temp.path().join("skill-global-library");

    let inputs = materialize_inputs_for_owner(
        &store,
        &materialization_context(),
        &cwd,
        PptProInputSources::Create {
            template: &TemplateSelection::Template {
                template_id: stored.record.id.clone(),
            },
            references: &[],
        },
    )
    .unwrap();

    assert_eq!(inputs.len(), 1);
    assert_eq!(inputs[0].role, MaterializedInputRole::Template);
    assert_eq!(inputs[0].sha256, stored.record.source_sha256);
    let identity = inputs[0].template_identity.as_ref().unwrap();
    assert_eq!(identity.template_id, stored.record.id);
    assert_eq!(identity.kind, TemplateKind::Personal);
    assert!(cwd.join(&inputs[0].relative_path).is_file());
    assert!(
        !cwd.join("ppt-pro-inputs/template")
            .join(format!("{}.pptx", stored.record.id))
            .exists()
    );
    assert!(cwd.join("ppt-pro-inputs/manifest.json").is_file());
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(cwd.join("ppt-pro-inputs/manifest.json")).unwrap())
            .unwrap();
    assert_eq!(
        manifest["inputs"][0]["templateIdentity"]["templateId"],
        stored.record.id
    );
    assert_eq!(
        manifest["inputs"][0]["templateIdentity"]["kind"],
        "personal"
    );
    assert_eq!(
        manifest["inputs"][0]["framePackIdentity"]["sourceSha256"],
        stored.record.source_sha256
    );
    assert!(!unrelated_skill_registry.exists());
}

#[cfg(unix)]
#[test]
fn references_reject_symlinks_and_paths_outside_regular_absolute_files() {
    use std::os::unix::fs::symlink;

    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let cwd = temp.path().join("conversation").join("w");
    fs::create_dir_all(&cwd).unwrap();
    let target = temp.path().join("target.pdf");
    let linked = temp.path().join("linked.pdf");
    fs::write(&target, b"reference").unwrap();
    symlink(&target, &linked).unwrap();

    assert!(matches!(
        materialize_inputs_for_owner(
            &store,
            &materialization_context(),
            &cwd,
            PptProInputSources::Create {
                template: &TemplateSelection::SmartDesign {
                    surface: SmartDesignSurface::Auto,
                },
                references: &[linked],
            },
        ),
        Err(PptProError::InputCopyFailed)
    ));
    assert!(!cwd.join("ppt-pro-inputs").exists());
}

#[test]
fn materialization_requires_matching_thread_owner_and_rejects_external_project_placement() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let cwd = temp.path().join("conversation").join("w");
    fs::create_dir_all(&cwd).unwrap();
    let smart = TemplateSelection::SmartDesign {
        surface: SmartDesignSurface::Auto,
    };
    let foreign = PptMaterializationContext::account_thread(
        PptOwnerContext::new("account-b", "owner_b").unwrap(),
    );
    assert!(matches!(
        materialize_inputs_for_owner(
            &store,
            &foreign,
            &cwd,
            PptProInputSources::Create {
                template: &smart,
                references: &[],
            },
        ),
        Err(PptProError::InputCopyFailed)
    ));
    let external = PptMaterializationContext::external_project(owner(), "project-1");
    assert!(matches!(
        materialize_inputs_for_owner(
            &store,
            &external,
            &cwd,
            PptProInputSources::Create {
                template: &smart,
                references: &[],
            },
        ),
        Err(PptProError::InputCopyFailed)
    ));
    assert!(!cwd.join("ppt-pro-inputs").exists());
}

#[cfg(unix)]
#[test]
fn revise_existing_copies_source_separately_and_records_explicit_roles() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let cwd = temp.path().join("conversation").join("w");
    fs::create_dir_all(&cwd).unwrap();
    let source = temp.path().join("需要微调的原稿.pptx");
    support::write_valid_pptx(&source);
    let before = fs::read(&source).unwrap();
    let untouched_slide = support::read_pptx_member(&source, "ppt/slides/slide4.xml");
    let untouched_relationships =
        support::read_pptx_member(&source, "ppt/slides/_rels/slide4.xml.rels");
    let reference = temp.path().join("数字依据.pdf");
    fs::write(&reference, b"reference").unwrap();

    let inputs = materialize_inputs_for_owner(
        &store,
        &materialization_context(),
        &cwd,
        PptProInputSources::ReviseExisting {
            source_pptx: &source,
            references: &[reference],
        },
    )
    .unwrap();

    assert_eq!(inputs[0].role, MaterializedInputRole::SourcePresentation);
    assert!(inputs[0].relative_path.starts_with("ppt-pro-inputs/source"));
    let copied_source = cwd.join(&inputs[0].relative_path);
    assert_eq!(
        support::read_pptx_member(&copied_source, "ppt/slides/slide4.xml"),
        untouched_slide,
        "an unaffected slide XML part must remain byte-identical"
    );
    assert_eq!(
        support::read_pptx_member(&copied_source, "ppt/slides/_rels/slide4.xml.rels"),
        untouched_relationships,
        "an unaffected slide relationship part must remain byte-identical"
    );
    assert_eq!(inputs[1].role, MaterializedInputRole::Reference);
    assert_eq!(
        fs::read(&source).unwrap(),
        before,
        "the original must stay byte-identical"
    );
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(cwd.join("ppt-pro-inputs/manifest.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["inputs"][0]["role"], "sourcePresentation");
    assert_eq!(manifest["inputs"][1]["role"], "reference");
}

#[cfg(unix)]
#[test]
fn revise_existing_rejects_empty_and_damaged_presentations_without_publishing_inputs() {
    for (name, bytes) in [
        ("empty.pptx", b"".as_slice()),
        ("damaged.pptx", b"not a pptx"),
    ] {
        let temp = tempdir().unwrap();
        let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
        let cwd = temp.path().join("conversation").join("w");
        fs::create_dir_all(&cwd).unwrap();
        let source = temp.path().join(name);
        fs::write(&source, bytes).unwrap();

        assert!(matches!(
            materialize_inputs_for_owner(
                &store,
                &materialization_context(),
                &cwd,
                PptProInputSources::ReviseExisting {
                    source_pptx: &source,
                    references: &[],
                },
            ),
            Err(PptProError::InvalidSource)
        ));
        assert!(!cwd.join("ppt-pro-inputs").exists());
        assert!(!cwd.join(".ppt-pro-inputs.part").exists());
    }
}
