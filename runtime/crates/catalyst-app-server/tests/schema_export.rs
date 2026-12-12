use catalyst_app_server::ExportKind;
use catalyst_app_server::export_all;
use catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION;

#[test]
fn combined_export_keeps_native_and_catalyst_trees_separate() {
    let output = tempfile::tempdir().unwrap();
    let second_output = tempfile::tempdir().unwrap();

    export_all(output.path(), ExportKind::JsonSchema).unwrap();
    export_all(second_output.path(), ExportKind::JsonSchema).unwrap();

    assert!(output.path().join("native/ClientRequest.json").exists());
    assert!(
        output
            .path()
            .join("catalyst/json/ProviderListResponse.json")
            .exists()
    );
    assert!(
        output
            .path()
            .join("catalyst/json/DesktopHandshakeRequest.json")
            .exists()
    );
    assert!(
        output
            .path()
            .join("catalyst/json/CapabilityCatalogListResponse.json")
            .exists()
    );
    assert!(
        output
            .path()
            .join("catalyst/json/CapabilityPrewarmParams.json")
            .exists()
    );
    assert!(
        output
            .path()
            .join("catalyst/json/CapabilityPrewarmResponse.json")
            .exists()
    );

    assert!(
        output
            .path()
            .join("catalyst/json/ModelAnalysisParams.json")
            .exists()
    );
    assert!(
        output
            .path()
            .join("catalyst/json/ModelAnalysisResponse.json")
            .exists()
    );
    let manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(output.path().join("manifest.json")).unwrap())
            .unwrap();
    let second_manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(second_output.path().join("manifest.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["privateProtocolVersion"], PRIVATE_PROTOCOL_VERSION);
    let digest = manifest["schemaDigest"].as_str().unwrap();
    assert_eq!(digest.len(), 64);
    assert!(digest.bytes().all(|byte| byte.is_ascii_hexdigit()));
    assert_eq!(manifest["schemaDigest"], second_manifest["schemaDigest"]);
    assert!(
        manifest["nativeMethods"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "thread/start")
    );
    assert!(
        manifest["catalystMethods"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "catalyst/provider/list")
    );
    assert!(
        manifest["catalystMethods"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "catalyst/desktop/handshake")
    );
    assert!(
        manifest["catalystMethods"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "catalyst/capabilities/catalog/list")
    );
    assert!(
        manifest["catalystMethods"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "catalyst/capabilities/prewarm")
    );
}
