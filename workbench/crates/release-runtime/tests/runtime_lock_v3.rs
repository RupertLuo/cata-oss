use catalyst_release_runtime::{RuntimePlatform, RuntimeReleaseLock};
use serde_json::json;

fn asset(id: u64) -> serde_json::Value {
    json!({
        "url": format!("https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/{id}"),
        "length": 1,
        "sha256": "a".repeat(64),
    })
}

fn platform(release: &str, protocol: u32, source: &str, id: u64) -> serde_json::Value {
    json!({
        "releaseTag": format!("runtime-v{release}"),
        "runtimeVersion": release,
        "catalystPackageVersion": "0.1.0",
        "codexRevision": "b".repeat(40),
        "privateSkillBundleFormat": 3,
        "privateProtocolVersion": protocol,
        "protocolSchemaDigest": if protocol == 40 { "c".repeat(64) } else { "d".repeat(64) },
        "sourceCommit": source,
        "archive": asset(id),
        "manifest": asset(id + 1),
        "signature": asset(id + 2),
    })
}

#[test]
fn schema_v3_keeps_complete_platform_identities_independent() {
    let value = json!({
        "schemaVersion": 3,
        "signingKeyId": "runtime-release-root-2026-01",
        "signingPublicKeyPem": "-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n",
        "platforms": {
            "windows-x64": platform("0.1.0-dev.20", 40, &"e".repeat(40), 100),
            "darwin-arm64": platform("0.1.0-dev.19", 39, &"f".repeat(40), 200),
        }
    });

    let lock: RuntimeReleaseLock = serde_json::from_value(value).expect("schema v3 lock");
    let windows = lock
        .platform(RuntimePlatform::WindowsX64)
        .expect("Windows identity");
    let darwin = lock
        .platform(RuntimePlatform::DarwinArm64)
        .expect("Darwin identity");
    assert_eq!(windows.runtime_version, "0.1.0-dev.20");
    assert_eq!(windows.private_protocol_version, 40);
    assert_eq!(darwin.runtime_version, "0.1.0-dev.19");
    assert_eq!(darwin.private_protocol_version, 39);
}

#[test]
fn schema_v3_rejects_global_runtime_identity_fields() {
    let mut value = json!({
        "schemaVersion": 3,
        "signingKeyId": "runtime-release-root-2026-01",
        "signingPublicKeyPem": "-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n",
        "platforms": {
            "windows-x64": platform("0.1.0-dev.20", 40, &"e".repeat(40), 100),
        }
    });
    value["runtimeVersion"] = json!("0.1.0-dev.20");
    assert!(serde_json::from_value::<RuntimeReleaseLock>(value).is_err());
}
