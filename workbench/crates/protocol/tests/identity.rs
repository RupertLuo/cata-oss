use catalyst_protocol::ProtocolIdentity;
use std::path::Path;

#[cfg(any(
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "macos", target_arch = "x86_64")
))]
#[test]
fn pinned_identity_is_derived_from_the_runtime_release_lock() {
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let lock: serde_json::Value = serde_json::from_slice(
        &std::fs::read(repository.join("runtime/runtime-release.lock.json")).unwrap(),
    )
    .unwrap();
    let platform = if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "windows-x64"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-arm64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "darwin-x64"
    } else {
        panic!("unsupported test target")
    };
    let lock = &lock["platforms"][platform];
    let identity = ProtocolIdentity::pinned();
    assert_eq!(
        identity.catalyst_package_version,
        lock["catalystPackageVersion"].as_str().unwrap()
    );
    assert_eq!(
        identity.codex_revision,
        lock["codexRevision"].as_str().unwrap()
    );
    assert_eq!(
        identity.private_protocol_version,
        lock["privateProtocolVersion"].as_u64().unwrap() as u32
    );
    assert_eq!(
        identity.schema_digest,
        lock["protocolSchemaDigest"].as_str().unwrap()
    );
}

#[test]
fn matching_manifest_is_accepted() {
    let identity = ProtocolIdentity::pinned();
    let manifest = serde_json::json!({
        "catalystPackageVersion": identity.catalyst_package_version,
        "codexRevision": identity.codex_revision,
        "privateProtocolVersion": identity.private_protocol_version,
        "schemaDigest": identity.schema_digest
    });

    identity
        .validate_manifest(&manifest)
        .expect("matching protocol manifest must be accepted");
}

#[test]
fn committed_runtime_manifests_match_the_pinned_identity() {
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    for relative in [
        "runtime/protocol-lock.json",
        "runtime/protocol/json/manifest.json",
        "runtime/protocol/typescript/manifest.json",
    ] {
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(repository.join(relative)).unwrap()).unwrap();
        ProtocolIdentity::pinned()
            .validate_manifest(&manifest)
            .unwrap_or_else(|error| panic!("{relative} does not match the runtime: {error}"));
    }
}

#[test]
fn changed_schema_digest_is_rejected() {
    let identity = ProtocolIdentity::pinned();
    let manifest = serde_json::json!({
        "catalystPackageVersion": identity.catalyst_package_version,
        "codexRevision": identity.codex_revision,
        "privateProtocolVersion": identity.private_protocol_version,
        "schemaDigest": "wrong"
    });

    let error = identity
        .validate_manifest(&manifest)
        .expect_err("changed schema digest must be rejected");
    assert_eq!(
        error.to_string(),
        "protocol manifest field schemaDigest does not match the pinned runtime"
    );
}
