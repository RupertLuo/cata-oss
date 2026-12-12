use std::fs;
use std::path::Path;

use catalyst_document_runtime::DocumentRuntimeCode;
use catalyst_document_runtime::DocumentRuntimePaths;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn expected_test_platform() -> &'static str {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "windows-x64"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-arm64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "darwin-x64"
    } else {
        "unsupported"
    }
}

fn write_runtime(root: &Path) -> serde_json::Value {
    fs::create_dir_all(root.join("node")).unwrap();
    fs::create_dir_all(root.join("pandoc")).unwrap();
    fs::write(root.join("node/node.exe"), b"node-runtime").unwrap();
    fs::write(root.join("pandoc/pandoc.exe"), b"pandoc-runtime").unwrap();
    let manifest = json!({
        "schema_version": 1,
        "platform": expected_test_platform(),
        "node": {
            "version": "24.14.0",
            "entrypoint": "node/node.exe",
            "sha256": sha256(b"node-runtime")
        },
        "pandoc": {
            "version": "3.10",
            "entrypoint": "pandoc/pandoc.exe",
            "sha256": sha256(b"pandoc-runtime")
        }
    });
    fs::write(
        root.join("runtime-manifest.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    manifest
}

#[test]
fn rejects_a_runtime_manifest_without_pandoc() {
    let temp = tempfile::tempdir().unwrap();
    let mut manifest = write_runtime(temp.path());
    manifest
        .as_object_mut()
        .expect("runtime manifest must be an object")
        .remove("pandoc");
    fs::write(
        temp.path().join("runtime-manifest.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();

    let error = DocumentRuntimePaths::load(temp.path()).unwrap_err();

    assert_eq!(
        error.code(),
        DocumentRuntimeCode::DocumentRuntimeManifestInvalid
    );
}

#[test]
fn loads_verified_runtime_paths_on_supported_targets() {
    if expected_test_platform() == "unsupported" {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    write_runtime(temp.path());

    let paths = DocumentRuntimePaths::load(temp.path()).unwrap();

    assert_eq!(paths.node_exe(), temp.path().join("node/node.exe"));
    assert_eq!(paths.pandoc_exe(), temp.path().join("pandoc/pandoc.exe"));
    assert_eq!(paths.node_version(), "24.14.0");
    assert_eq!(paths.pandoc_version(), "3.10");
}

#[test]
fn loads_runtime_paths_without_rehashing_packaged_executables() {
    let temp = tempfile::tempdir().unwrap();
    let mut manifest = write_runtime(temp.path());
    manifest["node"]["sha256"] = json!("0".repeat(64));
    fs::write(
        temp.path().join("runtime-manifest.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();

    let paths = DocumentRuntimePaths::load(temp.path()).unwrap();

    assert_eq!(paths.node_exe(), temp.path().join("node/node.exe"));
}

#[test]
fn rejects_traversal_and_unknown_manifest_fields() {
    for mutation in ["traversal", "unknown"] {
        let temp = tempfile::tempdir().unwrap();
        let mut manifest = write_runtime(temp.path());
        match mutation {
            "traversal" => manifest["node"]["entrypoint"] = json!("../node.exe"),
            "unknown" => manifest["unexpected"] = json!(true),
            _ => unreachable!(),
        }
        fs::write(
            temp.path().join("runtime-manifest.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let error = DocumentRuntimePaths::load(temp.path()).unwrap_err();
        assert_eq!(
            error.code(),
            DocumentRuntimeCode::DocumentRuntimeManifestInvalid,
            "mutation {mutation}"
        );
        assert_eq!(error.to_string(), "DOCUMENT_RUNTIME_MANIFEST_INVALID");
    }
}

#[test]
fn rejects_wrong_platform() {
    let temp = tempfile::tempdir().unwrap();
    let mut manifest = write_runtime(temp.path());
    manifest["platform"] = json!("linux-x64");
    fs::write(
        temp.path().join("runtime-manifest.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();

    let error = DocumentRuntimePaths::load(temp.path()).unwrap_err();

    assert_eq!(
        error.code(),
        DocumentRuntimeCode::DocumentRuntimeManifestInvalid
    );
}
