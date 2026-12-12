#[path = "../build_support.rs"]
mod build_support;

use std::ffi::OsStr;
use std::path::Path;

fn real_runtime_lock() -> serde_json::Value {
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    serde_json::from_slice(
        &std::fs::read(repository.join("runtime/runtime-release.lock.json")).unwrap(),
    )
    .unwrap()
}

#[test]
fn explicit_local_identity_source_wins_without_changing_the_production_lock() {
    assert_eq!(
        build_support::identity_source(
            Path::new("/workspace/crates/protocol"),
            Some(OsStr::new("/tmp/local-runtime-identity.json")),
        ),
        Path::new("/tmp/local-runtime-identity.json"),
    );
}

#[test]
fn production_lock_remains_the_default_identity_source() {
    assert_eq!(
        build_support::identity_source(Path::new("/workspace/crates/protocol"), None),
        Path::new("/workspace/crates/protocol/../../runtime/runtime-release.lock.json"),
    );
}

#[test]
fn production_identity_requires_the_complete_exact_schema_v3_lock() {
    let lock = real_runtime_lock();
    let identity =
        build_support::production_identity(&serde_json::to_vec(&lock).unwrap(), "windows-x64")
            .unwrap();
    assert_eq!(identity.catalyst_package_version, "0.1.0");
    assert_eq!(
        identity.codex_revision,
        lock["platforms"]["windows-x64"]["codexRevision"]
            .as_str()
            .unwrap()
    );
    assert_eq!(identity.private_protocol_version, 41);
    assert_eq!(
        identity.protocol_schema_digest,
        lock["platforms"]["windows-x64"]["protocolSchemaDigest"]
            .as_str()
            .unwrap()
    );

    let mut cases = Vec::new();
    let mut schema_two = lock.clone();
    schema_two["schemaVersion"] = 2.into();
    cases.push(schema_two);
    let mut global_identity = lock.clone();
    global_identity["runtimeVersion"] = "0.1.0-dev.19".into();
    cases.push(global_identity);
    let mut nested_unknown = lock.clone();
    nested_unknown["platforms"]["windows-x64"]["unexpected"] = true.into();
    cases.push(nested_unknown);
    let mut missing_asset = lock.clone();
    missing_asset["platforms"]["windows-x64"]
        .as_object_mut()
        .unwrap()
        .remove("signature");
    cases.push(missing_asset);
    let mut empty_platforms = lock.clone();
    empty_platforms["platforms"] = serde_json::json!({});
    cases.push(empty_platforms);
    let mut illegal_version = lock.clone();
    illegal_version["platforms"]["windows-x64"]["releaseTag"] = "runtime-vbad".into();
    illegal_version["platforms"]["windows-x64"]["runtimeVersion"] = "bad".into();
    cases.push(illegal_version);
    let mut empty_signing_root = lock.clone();
    empty_signing_root["signingKeyId"] = "".into();
    cases.push(empty_signing_root);

    for candidate in cases {
        assert!(
            build_support::production_identity(
                &serde_json::to_vec(&candidate).unwrap(),
                "windows-x64"
            )
            .is_err()
        );
    }
    assert!(
        build_support::production_identity(&serde_json::to_vec(&lock).unwrap(), "darwin-x64")
            .is_err()
    );
}

#[test]
fn local_identity_requires_the_complete_protocol_identity() {
    let document = serde_json::json!({
        "catalystPackageVersion": "0.1.0",
        "codexRevision": "b".repeat(40),
        "privateProtocolVersion": 40,
        "protocolSchemaDigest": "c".repeat(64),
    });
    let identity = build_support::local_identity(&serde_json::to_vec(&document).unwrap()).unwrap();
    assert_eq!(identity.catalyst_package_version, "0.1.0");
    assert_eq!(identity.codex_revision, "b".repeat(40));
    assert_eq!(identity.private_protocol_version, 40);
    assert_eq!(identity.protocol_schema_digest, "c".repeat(64));

    let tracked_protocol_lock = serde_json::json!({
        "catalystPackageVersion": "0.1.0",
        "codexRevision": "b".repeat(40),
        "privateProtocolVersion": 40,
        "schemaDigest": "c".repeat(64),
    });
    assert_eq!(
        build_support::local_identity(&serde_json::to_vec(&tracked_protocol_lock).unwrap())
            .unwrap()
            .protocol_schema_digest,
        "c".repeat(64)
    );

    let mut invalid = document;
    invalid["codexRevision"] = "not-a-commit".into();
    assert!(build_support::local_identity(&serde_json::to_vec(&invalid).unwrap()).is_err());
}
