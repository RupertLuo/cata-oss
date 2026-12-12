use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use anyhow::Context;
use anyhow::Result;
use schemars::schema_for;
use serde::Serialize;
use ts_rs::TS;

use crate::{CATALYST_METHODS, PRIVATE_PROTOCOL_VERSION};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProtocolManifest {
    package_version: &'static str,
    private_protocol_version: u32,
    methods: Vec<&'static str>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CatalystExportKind {
    TypeScript,
    JsonSchema,
    All,
}

pub fn export_all(output_root: &Path) -> Result<()> {
    export(output_root, CatalystExportKind::All)
}

pub fn export(output_root: &Path, kind: CatalystExportKind) -> Result<()> {
    fs::create_dir_all(output_root)
        .with_context(|| format!("create schema output root {}", output_root.display()))?;

    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .context("system clock predates Unix epoch")?
        .as_nanos();
    let temporary = output_root.join(format!(".catalyst.tmp-{}-{suffix}", std::process::id()));
    let destination = output_root.join("catalyst");
    let backup = output_root.join(format!(".catalyst.backup-{}-{suffix}", std::process::id()));

    let export_result = export_tree(&temporary, kind);
    if let Err(error) = export_result {
        let _ = fs::remove_dir_all(&temporary);
        return Err(error);
    }

    let had_destination = destination.exists();
    if had_destination {
        fs::rename(&destination, &backup).with_context(|| {
            format!(
                "move existing Catalyst schema {} to backup",
                destination.display()
            )
        })?;
    }

    if let Err(error) = fs::rename(&temporary, &destination) {
        if had_destination {
            let _ = fs::rename(&backup, &destination);
        }
        let _ = fs::remove_dir_all(&temporary);
        return Err(error)
            .with_context(|| format!("publish Catalyst schema tree to {}", destination.display()));
    }

    if had_destination {
        fs::remove_dir_all(&backup)
            .with_context(|| format!("remove schema backup {}", backup.display()))?;
    }

    Ok(())
}

fn export_tree(root: &Path, kind: CatalystExportKind) -> Result<()> {
    let ts_dir = root.join("ts");
    let json_dir = root.join("json");
    if matches!(
        kind,
        CatalystExportKind::TypeScript | CatalystExportKind::All
    ) {
        fs::create_dir_all(&ts_dir).context("create Catalyst TypeScript schema directory")?;
        export_typescript(&ts_dir)?;
    }
    if matches!(
        kind,
        CatalystExportKind::JsonSchema | CatalystExportKind::All
    ) {
        fs::create_dir_all(&json_dir).context("create Catalyst JSON schema directory")?;
        export_json_schema(&json_dir)?;
    }

    let mut methods = CATALYST_METHODS.to_vec();
    methods.sort_unstable();
    let manifest = ProtocolManifest {
        package_version: env!("CARGO_PKG_VERSION"),
        private_protocol_version: PRIVATE_PROTOCOL_VERSION,
        methods,
    };
    write_json(root.join("manifest.json"), &manifest)
}

/// A single inventory owns both formats. Named nested DTOs are explicit JSON
/// roots as well as TypeScript exports; ts-rs may also visit them recursively.
struct SchemaType {
    name: &'static str,
    typescript: fn(&Path) -> Result<()>,
    json_schema: fn(&Path) -> Result<()>,
}

fn write_typescript<T: TS + 'static>(output: &Path) -> Result<()> {
    T::export_all_to(output)?;
    Ok(())
}

fn write_schema<T: schemars::JsonSchema>(output: &Path) -> Result<()> {
    write_json(
        output.join(format!("{}.json", T::schema_name())),
        &schema_for!(T),
    )
}

macro_rules! schema_types {
    ($($type:ident),+ $(,)?) => {
        const SCHEMA_TYPES: &[SchemaType] = &[
            $(SchemaType {
                name: stringify!($type),
                typescript: write_typescript::<crate::$type>,
                json_schema: write_schema::<crate::$type>,
            }),+
        ];
    };
}

schema_types!(
    DesktopPlatform,
    DesktopArchitecture,
    DesktopHandshakeRequest,
    DesktopHandshakeResponse,
    AccountAccessState,
    AccountRoleSnapshot,
    AccountUserSnapshot,
    AccountStatusResponse,
    AccountQuotaResponse,
    AccountLoginParams,
    AccountRegisterParams,
    AccountRedeemParams,
    AccountRegisterStartParams,
    AccountRegisterVerifyParams,
    AccountPasswordResetStartParams,
    AccountPasswordResetCompleteParams,
    AccountLoginV2Params,
    AccountLoginV2Response,
    RuntimeCapabilities,
    DocumentRuntimeReadinessSnapshot,
    PrivateSkillReadinessSnapshot,
    RuntimeReadResponse,
    Model,
    ModelProvider,
    SearchService,
    ProviderListResponse,
    SchedulePrioritySnapshot,
    ModelEmbeddingParams,
    ModelRerankParams,
    ModelAnalysisParams,
    ModelAnalysisResponse,
    ScheduleExistingItemSnapshot,
    ScheduleParseParams,
    ParsedScheduleItemSnapshot,
    ScheduleParseResponse,
    CredentialStatus,
    CredentialGroup,
    CredentialEntry,
    CredentialListResponse,
    CredentialProviderParams,
    CredentialStoreParams,
    CredentialMutationResponse,
    CredentialDeleteResponse,
    CatalystRpcErrorData,
    OperationOutcome,
    ProjectOpenParams,
    ProjectRemoveParams,
    ProjectSnapshot,
    ProjectMutationResponse,
    ProjectListResponse,
    ProjectRemoveResponse,
    TaskCreateParams,
    TaskListParams,
    TaskListResponse,
    TaskMoveParams,
    TaskRenameParams,
    TaskArchiveStrategy,
    TaskArchiveParams,
    TaskSnapshot,
    TaskMutationResponse,
    TaskArchiveResponse,
    ThreadDisplayMetadataSnapshot,
    ThreadMetadataListParams,
    ThreadMetadataListResponse,
    ThreadPinUpdateParams,
    ThreadPinUpdateResponse,
    PlacementTargetSnapshot,
    PlacementMoveParams,
    PlacementListParams,
    PlacementListResponse,
    PlacementSnapshot,
    PlacementMutationResponse,
    PlacementReadParams,
    PlacementReadResponse,
    FileEntryKindSnapshot,
    FileEntrySnapshot,
    FileListParams,
    FileListResponse,
    FileDeleteParams,
    FileDeleteResponse,
    FileInvalidationReadParams,
    FileInvalidationReadResponse,
    CapabilityPackageKindSnapshot,
    CapabilityDeliverySnapshot,
    CapabilityExposureSnapshot,
    CapabilityInvocationPolicySnapshot,
    CapabilityMetadataSnapshot,
    CapabilityPackageSnapshot,
    CapabilityCatalogListResponse,
    CapabilityPrewarmParams,
    CapabilityPrewarmResponse,
    TemplateCompileParams,
    TemplateCompileResponse,
    ThreadSkillDefaultsReadParams,
    ThreadSkillDefaultsUpdateParams,
    ThreadSkillDefaultsSnapshotResponse,
    ArtifactProvenanceSnapshot,
    ArtifactSnapshot,
    ArtifactListResponse,
    ArtifactIdParams,
    ArtifactGetResponse,
    ArtifactContentResponse,
    ArtifactDeleteResponse,
    ArtifactConflictStrategySnapshot,
    ArtifactCopyParams,
    MigrationRunStateSnapshot,
    MigrationItemSnapshot,
    MigrationStatusResponse,
    LegacyMessageSnapshot,
    LegacyHistorySnapshot,
    LegacyHistoryListResponse,
    LegacyHistoryContinueParams,
    LegacyHistoryContinueResponse,
    ArtifactCopyResponse,
    CatalystTurnStartParams,
    CatalystTurnStartResponse,
    TurnAttachmentKindSnapshot,
    TurnAttachmentEntryKindSnapshot,
    TurnAttachmentSnapshot,
    TurnInputSnapshot,
    TurnInputsListParams,
    TurnInputsListResponse,
    TurnPresentationProfileSnapshot,
    TurnPresentationSkillSourceSnapshot,
    TurnPresentationVisibleSkillSnapshot,
    TurnPresentationSelectedSkillSnapshot,
    TurnPresentationSnapshot,
    TurnPresentationsListParams,
    TurnPresentationsListResponse,
    SkillReferenceSnapshot,
    ExternalCapabilitySnapshot,
    QuickStartInputKindSnapshot,
    QuickStartInputFieldSnapshot,
    QuickStartSnapshot,
    QuickStartListResponse,
    QuickStartValueSnapshot,
    QuickStartRunParams,
    QuickStartRunResponse,
    QuickStartHistoryStatusSnapshot,
    QuickStartHistorySnapshot,
    QuickStartHistoryListParams,
    QuickStartHistoryListResponse,
    UpdateLifecycleStateSnapshot,
    UpdateCheckParams,
    UpdateDownloadCredentialResponse,
    UpdateDownloadedParams,
    UpdatePrepareInstallResponse,
    UpdateRecoveryOutcome,
    UpdateRecoverySnapshot,
    UpdateReleaseSnapshot,
    UpdateReleaseIdParams,
    UpdateStatusResponse,
    QuickStartInputOptionSnapshot,
    UsageClientPlatformSnapshot,
    ModelUsageEventParams,
    UsageEventsSubmitParams,
    UsageEventRejectionSnapshot,
    UsageEventsSubmitResponse,
    ArtifactCaptureKindSnapshot,
    ArtifactCompletionStatusSnapshot,
    PluginTrustSnapshot,
    PluginCapabilityRootSnapshot,
    PluginCatalogEntrySnapshot,
    PluginCatalogListParams,
    PluginCatalogListResponse,
    PluginGrantScopeSnapshot,
    PluginGrantSnapshot,
    ThreadPluginGrantsReadParams,
    ThreadPluginGrantsUpdateParams,
    ThreadPluginGrantsSnapshotResponse,
);

fn export_typescript(output: &Path) -> Result<()> {
    for schema in SCHEMA_TYPES {
        (schema.typescript)(output)
            .with_context(|| format!("export TypeScript type {}", schema.name))?;
    }
    Ok(())
}

fn export_json_schema(output: &Path) -> Result<()> {
    for schema in SCHEMA_TYPES {
        (schema.json_schema)(output)
            .with_context(|| format!("export JSON type {}", schema.name))?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "export_tests.rs"]
mod tests;

pub(super) fn write_json(path: PathBuf, value: &impl Serialize) -> Result<()> {
    let mut contents = serde_json::to_vec_pretty(value).context("serialize generated schema")?;
    contents.push(b'\n');
    fs::write(&path, contents).with_context(|| format!("write generated schema {}", path.display()))
}
