// Boundary: PPT Pro deterministic input-ingest tests; owns only filesystem fixtures.

#![cfg(unix)]

mod support;

use std::{fs, io::Write};

use catalyst_ppt_pro::{PptOwnerContext, PptProError, PptProStore};
use tempfile::tempdir;

fn owner() -> PptOwnerContext {
    PptOwnerContext::new("account-a", "owner_a").unwrap()
}

#[cfg(unix)]
#[tokio::test]
async fn import_rejects_unsafe_or_invalid_sources() {
    use std::os::unix::fs::symlink;

    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();

    let directory = temp.path().join("folder.pptx");
    fs::create_dir(&directory).unwrap();
    assert!(matches!(
        store.import_template(&directory, "目录").await,
        Err(PptProError::InvalidSource)
    ));

    let invalid = temp.path().join("invalid.pptx");
    fs::write(&invalid, b"not a presentation").unwrap();
    assert!(matches!(
        store.import_template(&invalid, "损坏文件").await,
        Err(PptProError::InvalidSource)
    ));

    let valid = temp.path().join("valid.pptx");
    support::write_valid_pptx(&valid);
    let linked = temp.path().join("linked.pptx");
    symlink(&valid, &linked).unwrap();
    assert!(matches!(
        store.import_template(&linked, "链接").await,
        Err(PptProError::InvalidSource)
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn same_content_is_idempotent_and_different_content_has_a_different_id() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();

    let first = temp.path().join("第一份.pptx");
    support::write_valid_pptx(&first);
    let original = store.import_template(&first, "中文模板").await.unwrap();
    let duplicate = store.import_template(&first, "改名也不重复").await.unwrap();
    assert_eq!(original.record.id, duplicate.record.id);

    let second = temp.path().join("第二份.pptx");
    let mut bytes = support::valid_pptx_bytes().to_vec();
    bytes.extend_from_slice(b"different trailing ZIP bytes");
    fs::write(&second, bytes).unwrap();
    let distinct = store.import_template(&second, "中文模板").await.unwrap();
    assert_ne!(original.record.id, distinct.record.id);
}

#[tokio::test]
async fn pptx_ingress_rejects_unsafe_zip_paths_and_extreme_compression() {
    let temp = tempdir().unwrap();
    let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();

    let traversing = pptx_with_extra_entry("../escape.xml", b"escape");
    assert!(matches!(
        store.import_file("unsafe.pptx", &traversing).await,
        Err(PptProError::InvalidSource)
    ));

    let compressed = pptx_with_extra_entry("ppt/media/bomb.bin", &vec![0_u8; 2 * 1024 * 1024]);
    assert!(matches!(
        store.import_file("bomb.pptx", &compressed).await,
        Err(PptProError::InvalidSource)
    ));
}

fn pptx_with_extra_entry(name: &str, bytes: &[u8]) -> Vec<u8> {
    let mut output = std::io::Cursor::new(Vec::new());
    {
        let mut archive = zip::ZipWriter::new(&mut output);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (entry, payload) in [
            ("[Content_Types].xml", b"<Types/>".as_slice()),
            ("ppt/presentation.xml", b"<p:presentation/>".as_slice()),
            (name, bytes),
        ] {
            archive.start_file(entry, options).unwrap();
            archive.write_all(payload).unwrap();
        }
        archive.finish().unwrap();
    }
    output.into_inner()
}
