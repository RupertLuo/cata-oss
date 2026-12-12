use catalyst_protocol::{
    ArtifactContentResponse, ArtifactListResponse, CapabilityCatalogListResponse,
    CapabilityDelivery, CapabilityExposure, CapabilityInvocationPolicy, CapabilityPackageKind,
    McpHeaderEnvironmentVariable, McpServerConfigRequest, McpStdioRecipe,
    PluginCatalogListResponse, PluginGrantScope, QuickStartListResponse,
    ThreadPluginGrantsSnapshot,
};
use serde_json::json;

#[test]
fn artifact_contract_preserves_explicit_turn_provenance_and_content() {
    let list: ArtifactListResponse = serde_json::from_value(json!({
        "artifacts": [{
            "id": "artifact-1",
            "digest": "a".repeat(64),
            "name": "report.md",
            "size": 12,
            "mimeType": "text/markdown",
            "materializedPath": "/app-data/artifacts/conversations/thread-1/turn-1/artifact-1/report.md",
            "sourceRelativePath": "reports/report.md",
            "captureKind": "autoCreated",
            "completionStatus": "complete",
            "provenance": {
                "threadId": "thread-1",
                "turnId": "turn-1",
                "quickstartId": null,
                "configVersion": null,
                "skillReleases": ["memo@1"]
            },
            "createdAt": 10,
            "finalizedAt": 11
        }]
    }))
    .unwrap();
    assert_eq!(list.artifacts[0].provenance.turn_id, "turn-1");
    assert!(list.artifacts[0].materialized_path.ends_with("report.md"));
    assert_eq!(list.artifacts[0].source_relative_path, "reports/report.md");
    assert_eq!(list.artifacts[0].finalized_at, 11);

    let content: ArtifactContentResponse = serde_json::from_value(json!({
        "artifactId": "artifact-1",
        "digest": "a".repeat(64),
        "mimeType": "text/markdown",
        "contentBase64": "aGVsbG8="
    }))
    .unwrap();
    assert_eq!(content.content_base64, "aGVsbG8=");
}

#[test]
fn artifact_contract_accepts_the_current_signed_runtime_shape_without_capture_fields() {
    let list: ArtifactListResponse = serde_json::from_value(json!({
        "artifacts": [{
            "id": "legacy-artifact",
            "digest": "b".repeat(64),
            "name": "legacy.md",
            "size": 7,
            "mimeType": "text/markdown",
            "materializedPath": "/app-data/artifacts/legacy.md",
            "provenance": {
                "threadId": "thread-1",
                "turnId": "turn-1",
                "quickstartId": null,
                "configVersion": null,
                "skillReleases": []
            },
            "createdAt": 10
        }]
    }))
    .unwrap();

    assert!(list.artifacts[0].source_relative_path.is_empty());
    assert_eq!(list.artifacts[0].finalized_at, 0);
}

#[test]
fn quickstart_catalog_accepts_bound_default_skill() {
    let catalog: QuickStartListResponse = serde_json::from_value(json!({
        "quickstarts": [{
            "id": "industry-report",
            "version": "1",
            "label": "行业日报",
            "description": "生成行业日报",
            "promptTemplate": "生成日报",
            "inputFields": [],
            "defaultSkill": {"id": "industry-company-research", "version": "1.0.0"},
            "allowedArtifactKinds": ["document"],
            "outputFormat": "markdown",
            "available": true,
            "unavailableCode": null
        }]
    }))
    .expect("quickstart catalog");

    assert_eq!(
        catalog.quickstarts[0].default_skill.as_ref().unwrap().id,
        "industry-company-research"
    );
}

#[test]
fn catalyst_capability_catalog_uses_the_complete_strict_wire_shape() {
    let catalog: CapabilityCatalogListResponse = serde_json::from_value(json!({
        "packages": [{
            "id": "evidence-draft",
            "version": "2.1.0",
            "kind": "skill",
            "delivery": "privateEncrypted",
            "origin": "private-bundle",
            "exposure": "user",
            "metadata": {
                "displayName": "Evidence draft",
                "description": "Draft from cited evidence",
                "shortDescription": "Evidence-first drafting"
            },
            "invocationPolicy": "explicitOnly"
        }]
    }))
    .expect("current Catalyst capability contract");

    let package = &catalog.packages[0];
    assert_eq!(package.kind, CapabilityPackageKind::Skill);
    assert_eq!(package.delivery, CapabilityDelivery::PrivateEncrypted);
    assert_eq!(package.exposure, CapabilityExposure::User);
    assert_eq!(
        package.invocation_policy,
        CapabilityInvocationPolicy::ExplicitOnly
    );
    assert_eq!(package.metadata.display_name, "Evidence draft");

    let expanded = json!({
        "packages": [{
            "id": "evidence-draft",
            "version": "2.1.0",
            "kind": "skill",
            "delivery": "privateEncrypted",
            "origin": "private-bundle",
            "exposure": "user",
            "metadata": {
                "displayName": "Evidence draft",
                "description": "Draft from cited evidence",
                "shortDescription": null,
                "prompt": "must never cross the desktop boundary"
            },
            "invocationPolicy": "explicitOnly"
        }]
    });
    assert!(serde_json::from_value::<CapabilityCatalogListResponse>(expanded).is_err());
}

#[test]
fn catalyst_plugin_catalog_and_thread_grants_are_strict() {
    let catalog: PluginCatalogListResponse = serde_json::from_value(json!({
        "plugins": [{
            "id": "drive",
            "version": "1.2.3",
            "availableVersion": "1.3.0",
            "updateAvailable": true,
            "displayName": "Drive",
            "description": "Files",
            "trust": "reviewed",
            "installed": true,
            "enabled": true,
            "permissions": ["Read", "Write"],
            "capabilityRoots": [{"id": "drive", "displayName": "Drive"}]
        }]
    }))
    .expect("current Catalyst Plugin contract");
    assert_eq!(catalog.plugins[0].display_name, "Drive");

    let snapshot: ThreadPluginGrantsSnapshot = serde_json::from_value(json!({
        "threadId": "thread-1",
        "revision": 4,
        "grants": [{
            "pluginId": "drive",
            "version": "1.2.3",
            "capabilityRootId": "drive",
            "scope": "threadDefault"
        }]
    }))
    .expect("current Catalyst grants contract");
    assert_eq!(snapshot.grants[0].scope, PluginGrantScope::ThreadDefault);

    assert!(
        serde_json::from_value::<PluginCatalogListResponse>(json!({
            "plugins": [],
            "rawPrompt": "do not accept new fields silently"
        }))
        .is_err()
    );
}

#[test]
fn mcp_configuration_accepts_only_secret_free_transports() {
    let stdio = McpServerConfigRequest::stdio_recipe(
        "filesystem",
        McpStdioRecipe::FilesystemNpxV1,
        Some("C:\\workspaces\\project".into()),
    )
    .expect("safe stdio config");
    assert_eq!(stdio.name(), "filesystem");
    let serialized = serde_json::to_value(&stdio).expect("serialize request");
    assert_eq!(serialized["transport"]["type"], "stdio");
    assert_eq!(serialized["transport"]["command"], "npx");
    assert_eq!(
        serialized["transport"]["args"],
        json!([
            "-y",
            "@modelcontextprotocol/server-filesystem",
            "C:\\workspaces\\project"
        ])
    );
    assert!(!serialized.to_string().contains("envValues"));

    assert!(
        McpServerConfigRequest::http("remote", "http://example.test/mcp", None, vec![],).is_err()
    );
    assert!(
        McpServerConfigRequest::http(
            "remote",
            "https://example.test/mcp",
            Some("actual-secret-value".into()),
            vec![],
        )
        .is_err()
    );
    assert!(
        McpServerConfigRequest::stdio_recipe("bad/name", McpStdioRecipe::FetchUvxV1, None,)
            .is_err()
    );
    assert!(
        McpServerConfigRequest::http(
            "remote",
            "https://example.test/mcp?access_token=SECRET",
            None,
            vec![],
        )
        .is_err()
    );
    assert!(
        McpServerConfigRequest::http(
            "remote",
            "https://example.test/mcp",
            None,
            vec![McpHeaderEnvironmentVariable {
                header: "Authorization".into(),
                environment_variable: "MCP_AUTH".into(),
            }],
        )
        .is_err()
    );
    for credential_url in [
        "https://example.test/mcp?X-Amz-Credential=credential&X-Amz-Security-Token=token&X-Amz-Signature=signature",
        "https://example.test/mcp?client_secret=secret",
        "https://example.test/mcp#auth_token=token",
    ] {
        assert!(
            McpServerConfigRequest::http("remote", credential_url, None, vec![]).is_err(),
            "MCP endpoint credentials must fail closed: {credential_url}"
        );
    }

    assert!(McpStdioRecipe::parse("filesystem-npx", "1").is_ok());
    assert!(McpStdioRecipe::parse("fetch-uvx", "1").is_ok());
    assert!(McpStdioRecipe::parse("filesystem-npx", "2").is_err());
    assert!(McpStdioRecipe::parse("literal-command", "1").is_err());
    assert!(
        McpServerConfigRequest::stdio_recipe("filesystem", McpStdioRecipe::FilesystemNpxV1, None,)
            .is_err()
    );
    assert!(
        McpServerConfigRequest::stdio_recipe(
            "fetch",
            McpStdioRecipe::FetchUvxV1,
            Some("C:\\workspaces\\project".into()),
        )
        .is_err()
    );
}
