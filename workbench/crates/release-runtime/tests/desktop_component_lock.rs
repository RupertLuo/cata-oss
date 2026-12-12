use std::fs;

use catalyst_release_runtime::{
    DesktopComponentName, DesktopRuntimeComponent, DesktopRuntimeLock, RuntimePlatform,
    desktop_component_set_id_v2, load_desktop_runtime_lock,
};
use serde_json::{Value, json};
use tempfile::TempDir;

fn component(name: &str, platform: &str, seed: char) -> Value {
    let content_id = seed.to_string().repeat(64);
    json!({
        "name": name,
        "contentId": content_id,
        "url": format!(
            "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v1/{platform}/{name}/{content_id}/{content_id}.zip"
        ),
        "length": 1024,
        "sha256": seed.to_ascii_uppercase().to_string().repeat(64).to_ascii_lowercase(),
        "manifestSha256": seed.to_string().repeat(64),
        "fileCount": 4,
        "unpackedLength": 4096,
    })
}

fn platform(platform: &str) -> Value {
    let components = vec![component("funasr", platform, 'f')];
    let component_set_id = if platform == "windows-x64" {
        "eabe1533e5c5eb318d4c26e7e35e07f941fa000001cda508998bc86bbb40ad79"
    } else {
        "df844ca68e33ffe12851e214409637aa4a335f42219678196a60ef8a4d094d57"
    };
    json!({
        "componentSetId": component_set_id,
        "manifestDigest": "5".repeat(64),
        "components": components,
    })
}

fn valid_lock() -> Value {
    json!({
        "schemaVersion": 2,
        "published": true,
        "signingKeyId": "runtime-release-root-2026-01",
        "signingPublicKeyPem": "-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n",
        "platforms": {
            "darwin-arm64": platform("darwin-arm64"),
            "windows-x64": platform("windows-x64")
        }
    })
}

fn valid_lock_v3() -> Value {
    let mut value = valid_lock();
    value["schemaVersion"] = json!(3);
    for (platform, runtime_platform) in [
        ("darwin-arm64", RuntimePlatform::DarwinArm64),
        ("windows-x64", RuntimePlatform::WindowsX64),
    ] {
        let selected = value["platforms"][platform].as_object_mut().unwrap();
        selected.remove("manifestDigest");
        let component = selected["components"][0].as_object_mut().unwrap();
        let content_id = component["contentId"].as_str().unwrap().to_string();
        let archive_sha256 = "a".repeat(64);
        component.insert("sha256".into(), json!(archive_sha256.clone()));
        component.insert(
            "url".into(),
            json!(format!(
                "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v3/{platform}/funasr/{content_id}/{archive_sha256}.zip"
            )),
        );
        let components: Vec<DesktopRuntimeComponent> =
            serde_json::from_value(selected["components"].clone()).unwrap();
        selected.insert(
            "componentSetId".into(),
            json!(desktop_component_set_id_v2(runtime_platform, &components)),
        );
    }
    value
}

fn load(
    value: &Value,
    platform: RuntimePlatform,
) -> catalyst_release_runtime::DesktopRuntimeSelection {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("desktop-runtime.lock.json");
    fs::write(&path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
    load_desktop_runtime_lock(&path, platform).expect("valid desktop Runtime lock")
}

fn rejected(value: &Value, platform: RuntimePlatform) {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("desktop-runtime.lock.json");
    fs::write(&path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
    assert!(
        load_desktop_runtime_lock(&path, platform).is_err(),
        "mutated lock should fail closed: {}",
        serde_json::to_string_pretty(value).unwrap()
    );
}

#[test]
fn selects_exact_components_and_preserves_component_set_identity() {
    let darwin = load(&valid_lock(), RuntimePlatform::DarwinArm64);
    assert_eq!(darwin.platform, RuntimePlatform::DarwinArm64);
    assert_eq!(
        darwin.component_set_id,
        "df844ca68e33ffe12851e214409637aa4a335f42219678196a60ef8a4d094d57"
    );
    assert_eq!(darwin.lock_digest.len(), 64);
    assert_eq!(darwin.signing_key_id, "runtime-release-root-2026-01");
    assert_eq!(
        darwin
            .components
            .iter()
            .map(|component| component.name)
            .collect::<Vec<_>>(),
        vec![DesktopComponentName::Funasr]
    );

    let windows = load(&valid_lock(), RuntimePlatform::WindowsX64);
    assert_eq!(windows.components.len(), 1);
    assert_eq!(windows.components[0].name, DesktopComponentName::Funasr);
}

#[test]
fn accepts_schema_v3_archive_identity_and_rejects_mixed_generation_shapes() {
    let darwin = load(&valid_lock_v3(), RuntimePlatform::DarwinArm64);
    assert_eq!(darwin.components[0].sha256, "a".repeat(64));
    assert_eq!(
        darwin.component_set_id,
        "2c833f728121436d426f5bfc51b7c19eabee124292d6e085f42eb46fcd2d0762"
    );

    let mut v3_with_legacy_manifest = valid_lock_v3();
    v3_with_legacy_manifest["platforms"]["darwin-arm64"]["manifestDigest"] = json!("5".repeat(64));
    rejected(&v3_with_legacy_manifest, RuntimePlatform::DarwinArm64);

    let mut v2_without_manifest = valid_lock();
    v2_without_manifest["platforms"]["darwin-arm64"]
        .as_object_mut()
        .unwrap()
        .remove("manifestDigest");
    rejected(&v2_without_manifest, RuntimePlatform::DarwinArm64);

    let mut v3_with_legacy_url = valid_lock_v3();
    v3_with_legacy_url["platforms"]["darwin-arm64"]["components"][0]["url"] =
        valid_lock()["platforms"]["darwin-arm64"]["components"][0]["url"].clone();
    rejected(&v3_with_legacy_url, RuntimePlatform::DarwinArm64);
}

#[test]
fn rejects_inactive_unknown_or_incomplete_locks() {
    let mut inactive = valid_lock();
    inactive["published"] = json!(false);
    rejected(&inactive, RuntimePlatform::DarwinArm64);

    let mut unknown = valid_lock();
    unknown["platforms"]["darwin-arm64"]["components"][0]["name"] = json!("chromium");
    rejected(&unknown, RuntimePlatform::DarwinArm64);

    let mut duplicate = valid_lock();
    let duplicate_component = duplicate["platforms"]["darwin-arm64"]["components"][0].clone();
    duplicate["platforms"]["darwin-arm64"]["components"]
        .as_array_mut()
        .unwrap()
        .push(duplicate_component);
    rejected(&duplicate, RuntimePlatform::DarwinArm64);

    let mut missing = valid_lock();
    missing["platforms"]["windows-x64"]["components"]
        .as_array_mut()
        .unwrap()
        .retain(|component| component["name"] != "funasr");
    rejected(&missing, RuntimePlatform::WindowsX64);

    rejected(&valid_lock(), RuntimePlatform::DarwinX64);
}

#[test]
fn rejects_retired_office_execution_component_names_before_runtime_download() {
    for retired_name in [
        "officecli",
        "cata-office",
        "cata-office-runtime",
        "cata-office-mcp",
    ] {
        assert!(
            serde_json::from_value::<DesktopComponentName>(json!(retired_name)).is_err(),
            "{retired_name} must not be representable in a desktop Runtime lock"
        );

        let mut lock = valid_lock();
        lock["platforms"]["windows-x64"]["components"][0]["name"] = json!(retired_name);
        rejected(&lock, RuntimePlatform::WindowsX64);
    }
}

#[test]
fn rejects_mutable_or_credentialed_urls_and_noncanonical_paths() {
    for invalid_url in [
        "http://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v1/darwin-arm64/python/a/a.zip",
        "https://evil.example/desktop-runtime/v1/darwin-arm64/python/a/a.zip",
        "https://user:secret@catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v1/darwin-arm64/python/a/a.zip",
        "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com:444/desktop-runtime/v1/darwin-arm64/python/a/a.zip",
        "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v1/darwin-arm64/python/a/a.zip?token=secret",
        "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v1/darwin-arm64/python/a/a.zip#fragment",
        "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/latest/darwin-arm64/python/a/a.zip",
    ] {
        let mut value = valid_lock();
        value["platforms"]["darwin-arm64"]["components"][0]["url"] = json!(invalid_url);
        rejected(&value, RuntimePlatform::DarwinArm64);
    }
}

#[test]
fn rejects_bad_digests_ids_and_resource_bounds() {
    let mutations = [
        ("sha256", json!("A".repeat(64))),
        ("sha256", json!("a".repeat(63))),
        ("manifestSha256", json!("not-a-digest")),
        ("contentId", json!("F".repeat(64))),
        ("length", json!(0)),
        ("length", json!(3_u64 * 1024 * 1024 * 1024)),
        ("fileCount", json!(0)),
        ("fileCount", json!(100_001)),
        ("unpackedLength", json!(0)),
        ("unpackedLength", json!(5_u64 * 1024 * 1024 * 1024)),
    ];
    for (field, replacement) in mutations {
        let mut value = valid_lock();
        value["platforms"]["darwin-arm64"]["components"][0][field] = replacement;
        rejected(&value, RuntimePlatform::DarwinArm64);
    }

    let mut content_manifest_mismatch = valid_lock();
    let replacement = "0".repeat(64);
    content_manifest_mismatch["platforms"]["darwin-arm64"]["components"][0]["contentId"] =
        json!(replacement.clone());
    content_manifest_mismatch["platforms"]["darwin-arm64"]["components"][0]["url"] = json!(
        format!(
            "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v1/darwin-arm64/python/{replacement}/{replacement}.zip"
        )
    );
    rejected(&content_manifest_mismatch, RuntimePlatform::DarwinArm64);
}

#[test]
fn rejects_component_set_identity_or_shape_drift() {
    for replacement in [
        json!("x".repeat(64)),
        json!("3".repeat(63)),
        json!("0".repeat(64)),
    ] {
        let mut value = valid_lock();
        value["platforms"]["darwin-arm64"]["componentSetId"] = replacement;
        rejected(&value, RuntimePlatform::DarwinArm64);
    }

    let mut bundled_identity = valid_lock();
    bundled_identity["platforms"]["darwin-arm64"]["runtimeIdentity"] = json!({
        "sourceCommit": "4".repeat(40)
    });
    rejected(&bundled_identity, RuntimePlatform::DarwinArm64);

    let mut unknown_field = valid_lock();
    unknown_field["unexpected"] = json!(true);
    rejected(&unknown_field, RuntimePlatform::DarwinArm64);
}

#[test]
fn checked_in_lock_is_well_formed_and_release_active() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../runtime/desktop-runtime.lock.json");
    load_desktop_runtime_lock(&path, RuntimePlatform::WindowsX64)
        .expect("published Windows Runtime lock");
    load_desktop_runtime_lock(&path, RuntimePlatform::DarwinArm64)
        .expect("published macOS Runtime lock");

    let lock: DesktopRuntimeLock =
        serde_json::from_slice(&fs::read(path).unwrap()).expect("checked-in lock schema");
    assert!(
        lock.published,
        "checked-in Runtime lock must stay published"
    );
    lock.select(RuntimePlatform::WindowsX64)
        .expect("Windows published shape");
    lock.select(RuntimePlatform::DarwinArm64)
        .expect("macOS published shape");
}
