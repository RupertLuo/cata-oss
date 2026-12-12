// Boundary: PPT Pro private template-store tests.
mod support;

use std::{fs, time::Duration};

use catalyst_ppt_pro::{
    FRAME_PACK_COMPILER_VERSION, ImportLease, PptOwnerContext, PptProStore, validate_frame_pack,
};
use catalyst_ppt_pro::{
    PptProError, TemplateCompilationFailureReason, TemplateCompilationStage, TemplateRole,
    TemplateStatus,
};
use tempfile::tempdir;

fn owner() -> PptOwnerContext {
    PptOwnerContext::new("account-a", "owner_a").unwrap()
}

fn owner_b() -> PptOwnerContext {
    PptOwnerContext::new("account-b", "owner_b").unwrap()
}

#[tokio::test]
async fn delimited_references_preserve_original_bytes_digest_and_missing_values() {
    use sha2::{Digest, Sha256};
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    for (name, bytes) in [
        ("facts.csv", "metric,value\nRevenue,100\nPeerProfit,\n"),
        ("假设.tsv", "metric\tvalue\nMargin\t0.12\nPeerProfit\t\n"),
    ] {
        let imported = store.import_file(name, bytes.as_bytes()).await.unwrap();
        let resolved = store.resolve_import(&imported.id).unwrap();
        assert_eq!(
            resolved.sha256,
            format!("{:x}", Sha256::digest(bytes.as_bytes()))
        );
        assert_eq!(resolved.size_bytes, bytes.len() as u64);
        assert_eq!(fs::read_to_string(&resolved.path).unwrap(), bytes);
    }
}

fn copy_tree(source: &std::path::Path, target: &std::path::Path) {
    fs::create_dir_all(target).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = target.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[tokio::test]
async fn imported_template_survives_original_file_removal() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let source = temp.path().join("用户模板.pptx");
    support::write_valid_pptx(&source);

    let stored = store.import_template(&source, "我的模板").await.unwrap();
    fs::remove_file(source).unwrap();

    assert!(
        store
            .managed_source_path(&stored.record.id)
            .unwrap()
            .is_file()
    );
    assert_eq!(store.list_templates().unwrap()[0].record, stored.record);
    assert!(
        !temp
            .path()
            .join("library/owners/owner_a/templates/previews")
            .exists()
    );
}

#[tokio::test]
async fn retry_replaces_an_unpublished_source_orphan_for_the_same_template() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let source = temp.path().join("用户模板.pptx");
    support::write_valid_pptx(&source);
    let sha256 = support::valid_pptx_sha256();
    let orphan = root
        .join("owners/owner_a/templates/sources")
        .join(format!("personal-{sha256}.pptx"));
    fs::write(&orphan, b"incomplete prior attempt").unwrap();

    let stored = store.import_template(&source, "我的模板").await.unwrap();

    assert_eq!(stored.record.source_sha256, sha256);
    assert!(stored.source_path.is_file());
    assert!(!root.join("owners/owner_a/templates/previews").exists());
    assert_eq!(store.list_templates().unwrap().len(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn imported_file_is_private_opaque_and_separate_from_templates() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let imported = store
        .import_file("研究资料.pdf", b"evidence")
        .await
        .unwrap();

    assert!(imported.id.starts_with("file-"));
    assert!(!imported.id.contains("研究资料"));
    assert_eq!(
        store.resolve_import(&imported.id).unwrap().name,
        "研究资料.pdf"
    );
    assert_eq!(
        fs::metadata(&imported.path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(root.join("owners/owner_a/templates/index.json").is_file());
    assert!(root.join("owners/owner_a/imports").is_dir());
    assert!(store.list_templates().unwrap().is_empty());

    store.remove_import(&imported.id).await.unwrap();
    assert!(store.resolve_import(&imported.id).is_err());
    assert!(root.join("owners/owner_a/templates/index.json").is_file());
}

#[tokio::test]
async fn supported_document_reference_context_files_are_importable() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();

    for name in [
        "brief.pdf",
        "legacy.ppt",
        "report.doc",
        "report.docx",
        "model.xls",
        "model.xlsx",
        "research.html",
        "appendix.htm",
        "notes.md",
        "evidence.zip",
    ] {
        let imported = store.import_file(name, name.as_bytes()).await.unwrap();
        assert_eq!(store.resolve_import(&imported.id).unwrap().name, name);
    }

    let presentation = store
        .import_file("presentation.pptx", support::valid_pptx_bytes())
        .await
        .unwrap();
    assert_eq!(
        store.resolve_import(&presentation.id).unwrap().name,
        "presentation.pptx"
    );
}

#[tokio::test]
async fn same_content_has_independent_handles_and_release_is_reference_safe() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root, owner()).unwrap();
    let first = store.import_file("brief.pdf", b"evidence").await.unwrap();
    let second = store.import_file("copy.pdf", b"evidence").await.unwrap();

    assert_ne!(first.id, second.id);
    assert_eq!(first.sha256, second.sha256);
    store.remove_import(&first.id).await.unwrap();
    assert!(store.resolve_import(&first.id).is_err());
    assert_eq!(store.resolve_import(&second.id).unwrap().name, "copy.pdf");
}

#[tokio::test]
async fn accounts_keep_same_source_templates_and_import_handles_independent() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let source = temp.path().join("shared.pptx");
    support::write_valid_pptx(&source);
    let a = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let b = PptProStore::open_for_owner(root.clone(), owner_b()).unwrap();

    let a_template = a.import_template(&source, "A template").await.unwrap();
    let b_template = b.import_template(&source, "B template").await.unwrap();
    assert_eq!(a_template.record.id, b_template.record.id);
    assert_ne!(a_template.source_path, b_template.source_path);
    let a_file = a.import_file("same.pdf", b"same source").await.unwrap();
    let b_file = b.import_file("same.pdf", b"same source").await.unwrap();
    assert_eq!(a_file.sha256, b_file.sha256);
    assert_ne!(a_file.id, b_file.id);

    b.remove_template(&b_template.record.id).await.unwrap();
    b.remove_import(&b_file.id).await.unwrap();
    assert!(b.list_templates().unwrap().is_empty());
    assert!(b.resolve_import(&b_file.id).is_err());
    assert_eq!(
        a.list_templates().unwrap()[0].record.id,
        a_template.record.id
    );
    assert_eq!(a.resolve_import(&a_file.id).unwrap().sha256, a_file.sha256);

    drop(a);
    let a = PptProStore::open_for_owner(root, owner()).unwrap();
    assert_eq!(
        a.list_templates().unwrap()[0].record.id,
        a_template.record.id
    );
    assert!(a.resolve_import(&a_file.id).is_ok());
}

#[tokio::test]
async fn legacy_backfill_is_receipt_bound_and_does_not_touch_b_scoped_data_or_old_sources() {
    let temp = tempdir().unwrap();
    let target = temp.path().join("library");
    let seed_root = temp.path().join("legacy-seed");
    let seed = PptProStore::open_for_owner(seed_root.clone(), owner()).unwrap();
    let legacy_source = temp.path().join("legacy.pptx");
    support::write_valid_pptx(&legacy_source);
    let legacy_template = seed
        .import_template(&legacy_source, "Legacy template")
        .await
        .unwrap();
    let legacy_file = seed
        .import_file("legacy.pdf", b"legacy evidence")
        .await
        .unwrap();
    let seed_owner = seed_root.join("owners/owner_a");
    copy_tree(&seed_owner.join("templates"), &target.join("templates"));
    copy_tree(&seed_owner.join("imports"), &target.join("imports"));
    let index_path = target.join("templates/index.json");
    let owned_index: serde_json::Value =
        serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    fs::write(
        &index_path,
        serde_json::to_vec(&serde_json::json!({
            "templates": owned_index["templates"].clone()
        }))
        .unwrap(),
    )
    .unwrap();

    let b = PptProStore::open_for_owner(target.clone(), owner_b()).unwrap();
    let b_source = temp.path().join("b.pptx");
    let mut b_bytes = support::valid_pptx_bytes().to_vec();
    b_bytes.extend_from_slice(b"account-b");
    fs::write(&b_source, b_bytes).unwrap();
    let b_template = b.import_template(&b_source, "B template").await.unwrap();
    let b_file = b.import_file("b.pdf", b"b evidence").await.unwrap();

    let a = PptProStore::open_for_owner(target.clone(), owner()).unwrap();
    assert!(a.list_templates().unwrap().is_empty());
    assert!(a.resolve_import(&legacy_file.id).is_err());
    let outcome = a.backfill_legacy_owner().await.unwrap();
    assert_eq!(outcome.templates, 1);
    assert_eq!(outcome.import_handles, 1);
    assert_eq!(
        a.list_templates().unwrap()[0].record.id,
        legacy_template.record.id
    );
    assert!(a.resolve_import(&legacy_file.id).is_ok());
    assert_eq!(a.backfill_legacy_owner().await.unwrap().templates, 0);

    assert_eq!(
        b.list_templates().unwrap()[0].record.id,
        b_template.record.id
    );
    assert!(b.resolve_import(&b_file.id).is_ok());
    assert!(matches!(
        b.backfill_legacy_owner().await,
        Err(PptProError::OwnerConflict)
    ));
    assert!(target.join("templates/index.json").is_file());
    assert!(
        target
            .join("templates/sources")
            .join(format!("{}.pptx", legacy_template.record.id))
            .is_file()
    );
    assert!(target.join("imports/handles").join(legacy_file.id).is_dir());
}

#[test]
fn owner_index_rejects_schema_too_new_and_recovers_crash_previous() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    drop(store);
    let templates = root.join("owners/owner_a/templates");
    let index = templates.join("index.json");
    let previous = templates.join("index.json.previous");
    fs::copy(&index, &previous).unwrap();
    fs::remove_file(&index).unwrap();
    assert!(PptProStore::open_for_owner(root.clone(), owner()).is_ok());

    let mut value: serde_json::Value = serde_json::from_slice(&fs::read(&index).unwrap()).unwrap();
    value["schemaVersion"] = serde_json::json!(99);
    fs::write(&index, serde_json::to_vec(&value).unwrap()).unwrap();
    assert!(matches!(
        PptProStore::open_for_owner(root, owner()),
        Err(PptProError::SchemaTooNew)
    ));
}

#[test]
fn unscoped_store_open_fails_closed_without_creating_personal_storage() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    assert!(matches!(
        PptProStore::open(root.clone()),
        Err(PptProError::OwnerRequired)
    ));
    assert!(!root.exists());
}

#[tokio::test]
async fn reopening_store_retains_final_handles_for_safe_retry() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let imported = store.import_file("brief.pdf", b"evidence").await.unwrap();
    drop(store);

    let reopened = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    assert_eq!(
        reopened.resolve_import(&imported.id).unwrap().name,
        "brief.pdf"
    );
    assert!(root.join("owners/owner_a/templates/index.json").is_file());
}

#[tokio::test]
async fn materialization_lease_survives_restart_and_only_reconciliation_changes_it() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let imported = store.import_file("brief.pdf", b"evidence").await.unwrap();
    store
        .claim_imports_for_materialization(std::slice::from_ref(&imported.id), "thread-lease")
        .await
        .unwrap();
    drop(store);

    let reopened = PptProStore::open_for_owner(root, owner()).unwrap();
    assert!(matches!(
        reopened.resolve_import(&imported.id).unwrap().lease,
        ImportLease::Materialized { ref thread_id, .. } if thread_id == "thread-lease"
    ));
    assert_eq!(
        reopened
            .materialized_import_leases_older_than(Duration::ZERO)
            .unwrap()[0]
            .file_ids,
        vec![imported.id.clone()]
    );
    reopened
        .reset_imports_available(std::slice::from_ref(&imported.id), "thread-lease")
        .await
        .unwrap();
    assert_eq!(
        reopened.resolve_import(&imported.id).unwrap().lease,
        ImportLease::Available
    );
}

#[tokio::test]
async fn materialized_import_cannot_be_removed_by_an_obsolete_ui_owner() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root, owner()).unwrap();
    let imported = store.import_file("brief.pdf", b"evidence").await.unwrap();
    store
        .claim_imports_for_materialization(std::slice::from_ref(&imported.id), "thread-lease")
        .await
        .unwrap();

    assert!(store.remove_import(&imported.id).await.is_err());
    assert!(matches!(
        store.resolve_import(&imported.id).unwrap().lease,
        ImportLease::Materialized { ref thread_id, .. } if thread_id == "thread-lease"
    ));
}

#[tokio::test]
async fn import_contract_rejects_bmp_and_gif_before_creating_handles() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();

    assert!(store.import_file("legacy.bmp", b"image").await.is_err());
    assert!(store.import_file("animated.gif", b"image").await.is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn storage_is_private_and_removal_updates_the_catalog() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let source = temp.path().join("template.pptx");
    support::write_valid_pptx(&source);
    let stored = store.import_template(&source, "私有模板").await.unwrap();

    assert_eq!(
        fs::metadata(root.join("owners/owner_a/templates"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&stored.source_path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );

    store.remove_template(&stored.record.id).await.unwrap();
    assert!(store.list_templates().unwrap().is_empty());
    assert!(!stored.source_path.exists());
}

#[test]
fn frame_pack_consumer_tracks_the_v7_producer_contract() {
    assert_eq!(FRAME_PACK_COMPILER_VERSION, "7");
}

#[tokio::test]
async fn removing_a_claimed_template_prevents_late_background_publication() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let source = temp.path().join("template.pptx");
    support::write_valid_pptx(&source);
    let stored = store.import_template(&source, "待解析模板").await.unwrap();
    let pack = temp.path().join("compiled");
    support::write_valid_frame_pack(&pack, &source);
    let managed_source = stored.source_path.clone();

    let (_, claimed) = store
        .claim_template_compilation(&stored.record.id)
        .await
        .unwrap();
    assert!(claimed);
    store.remove_template(&stored.record.id).await.unwrap();

    assert!(
        store
            .publish_compiled_template(&managed_source, &pack, "待解析模板")
            .await
            .is_err()
    );
    assert!(store.list_templates().unwrap().is_empty());
    assert!(!managed_source.exists());
}

#[tokio::test]
async fn concurrent_imports_preserve_every_catalog_entry() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let first = temp.path().join("first.pptx");
    let second = temp.path().join("second.pptx");
    support::write_valid_pptx(&first);
    let mut distinct = support::valid_pptx_bytes().to_vec();
    distinct.extend_from_slice(b"second valid ZIP identity");
    fs::write(&second, distinct).unwrap();

    let (first_result, second_result) = tokio::join!(
        store.import_template(&first, "第一份"),
        store.import_template(&second, "第二份")
    );

    assert!(first_result.is_ok());
    assert!(second_result.is_ok());
    assert_eq!(store.list_templates().unwrap().len(), 2);
}

#[test]
fn missing_primary_index_recovers_from_previous_but_malformed_primary_fails_closed() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    drop(store);

    let templates = root.join("owners/owner_a/templates");
    fs::copy(
        templates.join("index.json"),
        templates.join("index.json.previous"),
    )
    .unwrap();
    fs::remove_file(templates.join("index.json")).unwrap();
    assert!(PptProStore::open_for_owner(root.clone(), owner()).is_ok());

    fs::write(templates.join("index.json"), b"{broken").unwrap();
    assert!(PptProStore::open_for_owner(root, owner()).is_err());
}

#[tokio::test]
async fn compiled_frame_pack_is_durable_reusable_and_fails_closed_after_drift() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let source = temp.path().join("客户模板.pptx");
    support::write_valid_pptx(&source);
    let pack = temp.path().join("compiled");
    support::write_valid_frame_pack(&pack, &source);

    let stored = store
        .publish_compiled_template(&source, &pack, "客户模板")
        .await
        .unwrap();
    assert_eq!(stored.record.status, TemplateStatus::Ready);
    assert_eq!(
        stored.record.available_roles,
        vec![TemplateRole::Cover, TemplateRole::Body]
    );
    let durable_pack = stored.frame_pack_path.clone().unwrap();
    fs::remove_file(&source).unwrap();
    fs::remove_dir_all(&pack).unwrap();

    assert!(
        store
            .ready_frame_pack_path(&stored.record.id)
            .unwrap()
            .is_dir()
    );
    fs::write(durable_pack.join("frames/body.svg"), b"drift").unwrap();
    let listed = store.list_templates().unwrap();
    assert_eq!(listed[0].record.status, TemplateStatus::Invalid);
    assert!(matches!(
        store.ready_frame_pack_path(&stored.record.id),
        Err(PptProError::TemplateNeedsCompile)
    ));
}

#[tokio::test]
async fn compiled_frame_pack_rejects_internal_converter_metadata_even_with_valid_hashes() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let source = temp.path().join("客户模板.pptx");
    support::write_valid_pptx(&source);
    let pack = temp.path().join("compiled");
    support::write_valid_frame_pack(&pack, &source);
    support::rewrite_frame_pack_file(
        &pack,
        "frames/body.svg",
        br#"<svg xmlns="http://www.w3.org/2000/svg" data-catalyst-frame-clean="true" data-catalyst-frame-role="body" data-pptx-master="master_01" data-pptx-layout="layout_body"><rect data-pptx-layer="layout" data-pptx-part="geometry-detail" width="1280" height="20"/></svg>"#,
    );

    assert!(matches!(
        store
            .publish_compiled_template(&source, &pack, "客户模板")
            .await,
        Err(PptProError::FramePackInvalid)
    ));
}

#[test]
fn compiled_frame_pack_allows_only_explicit_static_brand_text() {
    let temp = tempdir().unwrap();
    let source = temp.path().join("客户模板.pptx");
    support::write_valid_pptx(&source);
    let pack = temp.path().join("compiled");
    support::write_valid_frame_pack(&pack, &source);
    let marked = r#"<svg xmlns="http://www.w3.org/2000/svg" data-catalyst-frame-clean="true" data-catalyst-frame-role="body" data-catalyst-title-safe-area="10,10,500,80" data-catalyst-content-safe-area="10,110,1200,560" data-catalyst-header-bottom="100" data-pptx-master="master_01" data-pptx-layout="layout_body"><path data-pptx-layer="layout" d="M0 0L10 0L10 10Z"/><text data-catalyst-static-brand-label="true" data-pptx-layer="layout">国泰海通  投资银行</text></svg>"#.as_bytes();
    support::rewrite_frame_pack_file(&pack, "frames/body.svg", marked);

    assert!(validate_frame_pack(&pack, None, None).is_ok());

    let unmarked = marked
        .windows(b" data-catalyst-static-brand-label=\"true\"".len())
        .position(|window| window == b" data-catalyst-static-brand-label=\"true\"")
        .map(|start| {
            let marker = b" data-catalyst-static-brand-label=\"true\"";
            [&marked[..start], &marked[start + marker.len()..]].concat()
        })
        .unwrap();
    support::rewrite_frame_pack_file(&pack, "frames/body.svg", &unmarked);

    assert!(matches!(
        validate_frame_pack(&pack, None, None),
        Err(PptProError::FramePackInvalid)
    ));
}

#[tokio::test]
async fn compiled_frame_pack_rejects_a_body_without_the_header_boundary() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let source = temp.path().join("客户模板.pptx");
    support::write_valid_pptx(&source);
    let pack = temp.path().join("compiled");
    support::write_valid_frame_pack(&pack, &source);
    let manifest_path = pack.join("frame-pack.json");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
    manifest["roles"]["body"]["header_bottom"] = serde_json::Value::Null;
    fs::write(manifest_path, serde_json::to_vec_pretty(&manifest).unwrap()).unwrap();

    assert!(matches!(
        store
            .publish_compiled_template(&source, &pack, "客户模板")
            .await,
        Err(PptProError::FramePackInvalid)
    ));
}

#[tokio::test]
async fn reopening_store_recovers_previous_frame_pack_and_clears_staging_pack() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let source = temp.path().join("客户模板.pptx");
    support::write_valid_pptx(&source);
    let pack = temp.path().join("compiled");
    support::write_valid_frame_pack(&pack, &source);
    let stored = store
        .publish_compiled_template(&source, &pack, "客户模板")
        .await
        .unwrap();
    drop(store);

    let packs = root.join("owners/owner_a/templates/frame-packs");
    let final_pack = packs.join(&stored.record.id);
    let previous_pack = packs.join(format!(".{}.previous", stored.record.id));
    let staging_pack = packs.join(format!(".{}.part", stored.record.id));
    fs::rename(&final_pack, &previous_pack).unwrap();
    fs::create_dir(&staging_pack).unwrap();
    fs::write(staging_pack.join("partial"), b"interrupted").unwrap();

    let reopened = PptProStore::open_for_owner(root, owner()).unwrap();

    assert!(
        reopened
            .ready_frame_pack_path(&stored.record.id)
            .unwrap()
            .is_dir()
    );
    assert!(!previous_pack.exists());
    assert!(!staging_pack.exists());
}

#[tokio::test]
async fn source_only_historical_template_is_explicitly_marked_for_compilation() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let source = temp.path().join("历史模板.pptx");
    support::write_valid_pptx(&source);
    let stored = store.import_template(&source, "历史模板").await.unwrap();

    assert_eq!(stored.record.status, TemplateStatus::NeedsCompile);
    assert!(matches!(
        store.ready_frame_pack_path(&stored.record.id),
        Err(PptProError::TemplateNeedsCompile)
    ));
}

#[tokio::test]
async fn a_background_compilation_claim_is_single_owner_and_failure_is_retryable() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("library");
    let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
    let source = temp.path().join("客户模板.pptx");
    support::write_valid_pptx(&source);
    let stored = store.import_template(&source, "客户模板").await.unwrap();

    let (compiling, claimed) = store
        .claim_template_compilation(&stored.record.id)
        .await
        .unwrap();
    assert!(claimed);
    assert_eq!(compiling.record.status, TemplateStatus::Compiling);
    let first_attempt = compiling.record.compilation.as_ref().unwrap().clone();
    assert_eq!(first_attempt.generation, 1);
    assert_eq!(first_attempt.stage, TemplateCompilationStage::Claimed);
    assert!(first_attempt.failure_reason.is_none());
    let started_at = chrono::DateTime::parse_from_rfc3339(&first_attempt.started_at).unwrap();
    let deadline_at = chrono::DateTime::parse_from_rfc3339(&first_attempt.deadline_at).unwrap();
    assert_eq!((deadline_at - started_at).num_seconds(), 180);
    let (_, duplicate_claimed) = store
        .claim_template_compilation(&stored.record.id)
        .await
        .unwrap();
    assert!(!duplicate_claimed);

    store
        .fail_template_compilation(
            &stored.record.id,
            first_attempt.generation,
            TemplateCompilationFailureReason::WorkerFailed,
        )
        .await
        .unwrap();
    assert_eq!(
        store.list_templates().unwrap()[0].record.status,
        TemplateStatus::NeedsCompile
    );
    let (retrying, retry_claimed) = store
        .claim_template_compilation(&stored.record.id)
        .await
        .unwrap();
    assert!(retry_claimed);
    assert_eq!(retrying.record.compilation.as_ref().unwrap().generation, 2);

    drop(store);
    let reopened = PptProStore::open_for_owner(root, owner()).unwrap();
    assert_eq!(
        reopened.list_templates().unwrap()[0].record.status,
        TemplateStatus::Compiling
    );
}

#[tokio::test]
async fn expired_compilation_reconciles_once_and_old_attempts_cannot_overwrite_retry() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let source = temp.path().join("客户模板.pptx");
    support::write_valid_pptx(&source);
    let pack = temp.path().join("compiled");
    support::write_valid_frame_pack(&pack, &source);
    let stored = store.import_template(&source, "客户模板").await.unwrap();
    let (first, claimed) = store
        .claim_template_compilation(&stored.record.id)
        .await
        .unwrap();
    assert!(claimed);
    let first_attempt = first.record.compilation.as_ref().unwrap().clone();
    let deadline = chrono::DateTime::parse_from_rfc3339(&first_attempt.deadline_at)
        .unwrap()
        .with_timezone(&chrono::Utc);

    let reconciled = store
        .reconcile_template_compilations_at(deadline)
        .await
        .unwrap();
    assert_eq!(reconciled.len(), 1);
    assert_eq!(reconciled[0].record.status, TemplateStatus::NeedsCompile);
    assert_eq!(
        reconciled[0]
            .record
            .compilation
            .as_ref()
            .unwrap()
            .failure_reason,
        Some(TemplateCompilationFailureReason::DeadlineExceeded)
    );
    assert!(
        store
            .reconcile_template_compilations_at(deadline)
            .await
            .unwrap()
            .is_empty()
    );

    let (second, claimed) = store
        .claim_template_compilation(&stored.record.id)
        .await
        .unwrap();
    assert!(claimed);
    let second_generation = second.record.compilation.as_ref().unwrap().generation;
    assert_eq!(second_generation, first_attempt.generation + 1);

    assert!(
        !store
            .fail_template_compilation(
                &stored.record.id,
                first_attempt.generation,
                TemplateCompilationFailureReason::WorkerFailed,
            )
            .await
            .unwrap()
    );
    assert!(
        store
            .complete_template_compilation(&source, &pack, "客户模板", first_attempt.generation,)
            .await
            .unwrap()
            .is_none()
    );
    let current = store.list_templates().unwrap().remove(0);
    assert_eq!(current.record.status, TemplateStatus::Compiling);
    assert_eq!(
        current.record.compilation.unwrap().generation,
        second_generation
    );

    assert!(
        store
            .update_template_compilation_stage(
                &stored.record.id,
                second_generation,
                TemplateCompilationStage::Publishing,
            )
            .await
            .unwrap()
    );
    let published = store
        .complete_template_compilation(&source, &pack, "客户模板", second_generation)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(published.record.status, TemplateStatus::Ready);
    assert_eq!(
        published.record.compilation.as_ref().unwrap().stage,
        TemplateCompilationStage::Published
    );
}

#[tokio::test]
async fn rename_is_metadata_only_and_survives_background_publication() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
    let source = temp.path().join("原文件名.pptx");
    support::write_valid_pptx(&source);
    let pack = temp.path().join("compiled");
    support::write_valid_frame_pack(&pack, &source);
    let imported = store.import_template(&source, "原文件名").await.unwrap();
    let (compiling, claimed) = store
        .claim_template_compilation(&imported.record.id)
        .await
        .unwrap();
    assert!(claimed);

    let renamed = store
        .rename_template(&compiling.record.id, "投行蓝模板")
        .await
        .unwrap();
    assert_eq!(renamed.record.display_name, "投行蓝模板");
    assert_eq!(renamed.record.id, compiling.record.id);
    assert_eq!(renamed.source_path, compiling.source_path);

    let published = store
        .complete_template_compilation(
            &source,
            &pack,
            &compiling.record.display_name,
            compiling.record.compilation.as_ref().unwrap().generation,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(published.record.display_name, "投行蓝模板");
    assert_eq!(published.record.status, TemplateStatus::Ready);
}
