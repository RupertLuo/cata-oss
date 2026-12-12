import { createVisualizationInspector } from "./visualization-inspection.mjs";
import { createWindowOpenDialog } from "./window-open-dialog.mjs";
// Boundary: Electron desktop host; owns native windows and capability-limited IPC, never product or Runtime policy.

import {
  app,
  autoUpdater as nativeAutoUpdater,
  BrowserView,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  protocol,
  session,
  shell,
  systemPreferences,
} from "electron";
import {
  resolveEvidenceSource,
  readEvidenceStatus,
  setEvidenceReviewed,
} from "./evidence-sources.mjs";
import {
  createInlineVisualizationHost,
  INLINE_VIS_SCHEME,
} from "./inline-visualizations.mjs";
import faynoSdk from "@faynosync/sdk-js";
import electronUpdater from "electron-updater";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initializeNodeTlsTrust } from "./node-tls-trust.mjs";

import {
  currentLocalBackendBootstrap,
  activateLocalBackendDiagnostics,
  localBackendDiagnosticExportBarrier,
  localBackendDiagnosticLossSnapshot,
  localBackendMockProductAccountControl,
  localBackendDesktopRequest,
  localBackendRendererRequest,
  localBackendRequest,
  localBackendSubscribe,
  onLocalBackendEvent,
  onLocalBackendLifecycle,
  conversationWorkspaceRoot,
  describeLocalStoreRecovery,
  isolatedCodexHome,
  launchLocalBackendProcess,
  pptProDataRoot,
  shutdownLocalBackendProcess,
  usesProductionDataLayout,
} from "./local-backend-process.mjs";
import { confirmLocalStoreRecovery } from "./local-store-recovery.mjs";
import {
  assertRunProfileDataRoot,
  bindDevelopmentDataRoot,
  preflightRunProfileDataRoot,
} from "./e2e-data-root.mjs";
import { dispatchPptPro } from "./ppt-pro-mcp.mjs";
import { dispatchArtifactCaptureCapability } from "./visualization-mcp.mjs";
import { dispatchPrivateMarketsQuery } from "./private-markets-mcp.mjs";
import { dispatchNewsQuery } from "./news-mcp.mjs";
import { startMockProductAccountControlServer } from "./mock-product-account-control.mjs";
import { configureRuntimeAppIcon, runtimeAppIconPath } from "./app-icon.mjs";
import { CATALYST_APP_USER_MODEL_ID } from "./app-identity.mjs";
import { installDesktopAlerts } from "./desktop-alerts.mjs";
import { startBrowserToolServer } from "./browser-tool-server.mjs";
import { createHomeArticleReader } from "./home-article-reader.mjs";
import { registerBrowserSurfaceIpc } from "./browser-surface-ipc.mjs";
import { registerBrowserHostIpc } from "./browser-host-ipc.mjs";
import { createRendererBusinessReadiness } from "./renderer-business-readiness.mjs";
import { configureContentBrowserNetwork } from "./content-browser-network.mjs";
import { registerQccBrowserSurfaceIpc } from "./qcc-browser-surface.mjs";
import {
  createScopedBrowserCommandDispatcher,
  createQccBrowserPartitionManager,
  BROWSER_MACHINE_PARTITION,
  readQccBrowserAuthority,
} from "./qcc-browser-partitions.mjs";
import { createBrowserHost } from "./browser/browser-host.mjs";
import { createBrowserUseHost } from "./browser/browser-use-host.mjs";
import { registerProjectWorkspaceIpc } from "./project-workspace-ipc.mjs";
import {
  microphoneSettingsUrl,
  requestMicrophoneAccess,
} from "./microphone-permission.mjs";
import { resolveElectronVendor } from "./vendor-layout.mjs";
import { resolveCataOfficeEditorLayout } from "./cata-office/editor-layout.mjs";
import { loadCataOfficeEditors } from "./cata-office/editor-runtime-loader.mjs";
import { createCataOfficeEditorFileSessions } from "./cata-office/editor-file-session.mjs";
import { createCataOfficeEditorHost } from "./cata-office/editor-host.mjs";
import { createCataOfficeEditorInitialization } from "./cata-office/editor-initialization.mjs";
import { registerCataOfficeEditorIpc } from "./cata-office/editor-ipc.mjs";
import {
  BLOCKED_ARTIFACT_OPEN_EXTENSIONS,
  createOpenFileWithSystemDialog,
  MAX_FILE_TRANSFER_BYTES,
  mimeTypeFor,
  readPreview,
  registerNativeFileIpc,
} from "./native-file-ipc.mjs";
import { registerFileImportIpc } from "./file-import-ipc.mjs";
import { registerShareInboxIpc } from "./share-inbox/ipc.mjs";
import {
  ATTACHMENT_FAILURE_MESSAGES,
  registerAttachmentIpc,
} from "./attachment-ipc.mjs";
import { titleBarOptions } from "./window-options.mjs";
import {
  activateRelocatedDataRoot,
  assertDataRootReadyForBusiness,
  defaultDataRoot,
} from "./data-root.mjs";
import {
  preflightResolvedDataRootInWorker,
  resolveDataRootInWorker,
} from "./data-root-preflight-client.mjs";
import {
  inspectDataRootRelocationInWorker,
  processDataRootRelocationInWorker,
} from "./data-root-relocation-worker-client.mjs";
import { registerMigrationIpc } from "./migration-ipc.mjs";
import { registerDataRecoveryIpc } from "./data-recovery-ipc.mjs";
import { registerStorageIpc } from "./storage-ipc.mjs";
import { createAuthorizedRendererIpc } from "./authorized-renderer-ipc.mjs";
import { registerLocalBackendIpc } from "./local-backend-ipc.mjs";
import { sendToLiveRenderer } from "./renderer-crash-recovery.mjs";
import {
  createStartupCoordinator,
  createStartupStageClient,
} from "./startup-stage-client.mjs";
import { createStartupPipeline } from "./startup-pipeline.mjs";
import { createDesktopPostReady } from "./desktop-post-ready.mjs";
import { createStartupShellWindow } from "./startup-shell-window.mjs";
import { registerRelocationBootstrapProfileCleanup } from "./relocation-bootstrap-profile.mjs";
import { prepareRendererCacheForStartup } from "./renderer-cache-recovery.mjs";
import { createWorkbenchWindowRuntime } from "./workbench-window-runtime.mjs";
import { createLocalBackendRecovery } from "./local-backend-recovery.mjs";
import { createLocalBackendStartup } from "./local-backend-startup.mjs";
import { installCloseToBackground } from "./close-to-background.mjs";
import { registerExternalBrowserIpc } from "./external-browser.mjs";
import {
  applyGpuStartupFallback,
  isGpuProcessCrash,
  recordGpuCrash,
} from "./gpu-startup-recovery.mjs";
import {
  createStartupDiagnosticError,
  installEarlyFailureGuards,
  isBlockingChildProcessLoss,
} from "./startup-failure-reporter.mjs";
import {
  installHostErrorCapture,
  installProcessOutputErrorGuards,
  openErrorLog,
} from "./error-log.mjs";
import { isAuthorizedDiagnosticEvent } from "./error-log-ipc.mjs";
import { createObservabilityController } from "./observability-controller.mjs";
import { registerDiagnosticsIpc } from "./diagnostics-ipc.mjs";
import { createElectronObservabilitySampler } from "./observability-sampler.mjs";
import { openObservabilityStore } from "./observability-store.mjs";
import { createNativeOperationFailure } from "./native-operation-failure.mjs";
import {
  configureElectronDiagnosticWriter,
  recordElectronBestEffortFailure,
} from "./best-effort-diagnostics.mjs";
import { persistFatalRecordDetached } from "./fatal-error-log.mjs";
import { createEvidenceLossCounter } from "./observability-contract.mjs";
import { createDesktopUpdaterCoordinator } from "./desktop-updater.mjs";
import {
  createDesktopInstallLifecycleGate,
  recoverDesktopAfterUpdateInstallFailure,
} from "./desktop-update-install-lifecycle.mjs";
import { startDesktopUpdatePolling } from "./desktop-update-polling.mjs";
import { createDesktopUpdateInitialization } from "./desktop-update-initialization.mjs";
import { loadOrCreateUpdateDeviceId } from "./update-device-id.mjs";
import { registerDesktopUpdateIpc } from "./update-ipc.mjs";
import { readDesktopUpdateReadiness } from "./desktop-update-readiness.mjs";
import { createDesktopModelPreparationLifecycle } from "./desktop-model-preparation-lifecycle.mjs";
import { openUpdatePreferencesStore } from "./update-preferences.mjs";
import { loadUpdateStartupConfig } from "./update-startup-config.mjs";
import {
  developmentDesktopRuntimeRoot,
  desktopRuntimePathsEqual,
  desktopRuntimeRoot,
  prepareDesktopRuntime,
} from "./desktop-runtime-coordinator.mjs";
import { prepareFunasrModelConfig } from "./funasr-model-config.mjs";
import {
  createOrdinaryQuitCoordinator,
  confirmDesktopUpdateInstall as confirmDesktopUpdate,
} from "./desktop-quit.mjs";
import { createDesktopOperationalLifecycle } from "./desktop-operational-lifecycle.mjs";
import {
  embeddedRunProfileMode,
  resolveElectronRunProfile,
  runProfileVendorRoot,
} from "./run-profile.mjs";
import { embeddedWorkbenchBuildProvenance } from "./workbench-build-provenance.mjs";
import {
  createWindowCapabilityRegistry,
  reloadLiveCapabilityWindows,
  WINDOW_CAPABILITIES,
} from "./window-capability-registry.mjs";

// A GUI process can outlive the terminal that launched it. stdout/stderr are diagnostic-only;
// their asynchronous EPIPE events must not become fatal Electron main-process exceptions.
installProcessOutputErrorGuards(process);

// Set Node trust before startup can create outbound clients or cache TLS sessions.
// Keep public/extra CAs and certificate verification; native errors stay out of diagnostics.
protocol.registerSchemesAsPrivileged([
  { scheme: INLINE_VIS_SCHEME, privileges: { standard: true, secure: true } },
]);

if (!initializeNodeTlsTrust()) {
  // error-policy: best-effort system CA initialization cannot block startup with existing trust
  recordElectronBestEffortFailure(
    "node-tls.system-ca.initialize",
    new Error(
      "System CA initialization failed; existing default CAs remain in use.",
    ),
  );
}

// Install the process-level failure boundary before package metadata, data-root resolution,
// relocation, or the single-instance lock. These are common pre-window failure points and must
// never degrade into a silent exit on either supported platform.
let recordStartupFailure = () => false;
const earlyFailureGuards = installEarlyFailureGuards({
  report: async (error, phase) => recordStartupFailure(error, phase),
  notifyFailure: async ({ error, persisted, phase }) => {
    const code = error?.supportCode ?? "CAT-ELECTRON-STARTUP-FAILED";
    const evidence = persisted
      ? [
          `数据目录：${app.getPath("userData")}`,
          `结构化诊断：${path.join(app.getPath("userData"), "diagnostics", "observability-v1")}`,
          `核心服务日志：${path.join(app.getPath("userData"), "logs", "catalyst-core.log")}`,
        ].join("\n")
      : "本次失败发生在诊断系统就绪前，没有生成可用诊断文件。";
    const detail = [
      "请先完全退出并重新打开 Cata。",
      "如果重启后仍出现此提示，请联系技术支持并提供下方支持代码。",
      "",
      `支持代码：${code}`,
      `内部阶段：${phase}`,
      evidence,
    ].join("\n");
    if (!app.isReady()) {
      dialog.showErrorBox(
        "Cata 启动未完成",
        `Cata 这次没有正常启动。\n\n${detail}`,
      );
      return;
    }
    const result = await dialog.showMessageBox({
      type: "error",
      title: "Cata 启动未完成",
      message: "Cata 这次没有正常启动",
      detail,
      buttons: ["退出", "重新启动"],
      cancelId: 0,
      defaultId: 1,
      noLink: true,
    });
    if (result.response === 1) {
      delete process.env.CATALYST_STARTUP_SESSION_ID;
      delete process.env.CATALYST_STAGE_PIPE;
      delete process.env.CATALYST_STAGE_CREDENTIAL;
      app.relaunch();
      app.exit(0);
    }
  },
});

const { Client: FaynoClient } = faynoSdk;
const { autoUpdater } = electronUpdater;

const DEV_ORIGIN = process.env.CATALYST_DEV_ORIGIN ?? "http://127.0.0.1:1420";
const directory = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.dirname(directory);
const repositoryRoot = path.resolve(desktopRoot, "../..");
const packagedAppRoot = pathToFileURL(
  path.join(desktopRoot, "dist") + path.sep,
).href;
const appIconPath = runtimeAppIconPath(desktopRoot, nativeTheme.shouldUseDarkColors);
const packagedMetadata = app.isPackaged
  ? JSON.parse(
      readFileSync(path.join(app.getAppPath(), "package.json"), "utf8"),
    )
  : null;
const packagedRunProfileMode = app.isPackaged
  ? embeddedRunProfileMode(packagedMetadata)
  : null;
const runProfile = resolveElectronRunProfile({
  isPackaged: app.isPackaged,
  packagedMode: packagedRunProfileMode,
});
const workbenchBuildProvenance = embeddedWorkbenchBuildProvenance({
  packageMetadata: packagedMetadata,
  runProfile,
  packagedMode: packagedRunProfileMode,
});
delete process.env.CATALYST_RUN_PROFILE;
delete process.env.CATALYST_ELECTRON_DEVELOPMENT;
delete process.env.CATALYST_DEV_USE_PRODUCTION_HOME;
const development = runProfile.rendererSource === "development-server";
const supportsExternalDesktopModels =
  runProfile.isPackaged || runProfile.mode === "development";
app.setName("Cata");
if (process.platform === "win32") {
  // Match the AUMI placed on the installer-created Launcher shortcuts. Set it before the first
  // BrowserWindow so taskbar pins resolve back to that native entry point instead of Cata.exe.
  app.setAppUserModelId(CATALYST_APP_USER_MODEL_ID);
}
// Resolve and apply userData before taking Electron's single-instance lock. Electron scopes the
// lock through userData; taking it first makes a healthy acceptance instance (or a newly selected
// data root) silently forward to an unrelated already-running root and exit with code 0.
// E2E/mock roots are validated before resolveDataRoot because that generic resolver creates its
// ordinary Cata marker. A rejected production/customer root must remain completely untouched.
bindDevelopmentDataRoot({
  runProfile,
  environment: process.env,
  repositoryRoot,
});
preflightRunProfileDataRoot({
  runProfile,
  environment: process.env,
  repositoryRoot,
});
const startupStages = createStartupStageClient();
async function relaunchWithoutInheritedStartupChannel({
  completeLauncher = false,
} = {}) {
  if (completeLauncher) {
    try {
      await startupStages.publish("startupCompleted", "electronShell", {});
    } catch (error) {
      // error-policy: a transient progress channel cannot block an already-committed relocation
      recordElectronBestEffortFailure("startup-stage.relaunch-complete", error);
    }
  }
  await startupStages.close();
  delete process.env.CATALYST_STARTUP_SESSION_ID;
  delete process.env.CATALYST_STAGE_PIPE;
  delete process.env.CATALYST_STAGE_CREDENTIAL;
  app.relaunch();
  app.exit(0);
}
let mainWindow = null;
let pendingSecondInstanceActivation = false;
let dataRootResolution;
try {
  dataRootResolution = await resolveDataRootInWorker({
    appDataPath: app.getPath("appData"),
    environmentDataRoot: process.env.CATALYST_DATA_ROOT,
  });
} catch (error) {
  await earlyFailureGuards.handle(error, "dataRootResolution");
  app.exit(1);
  await new Promise(() => {});
}
assertRunProfileDataRoot({
  runProfile,
  resolution: dataRootResolution,
  environment: process.env,
  repositoryRoot,
});
delete process.env.CATALYST_PRODUCT_ACCOUNT_AUTHORITY;
delete process.env.CATALYST_E2E_DATA_ROOT_NONCE;
delete process.env.CATALYST_E2E_PRODUCT_ACCOUNT;
delete process.env.CATALYST_E2E_SKIP_PRODUCT_LOGIN;
delete process.env.CATALYST_TEST_ACCOUNT_EMAIL;
delete process.env.CATALYST_TEST_ACCOUNT_PASSWORD;
delete process.env.CATALYST_E2E_ACCOUNT_EMAIL;
delete process.env.CATALYST_E2E_ACCOUNT_PASSWORD;
delete process.env.CATALYST_PRODUCT_SESSION_FILE;
app.setPath("userData", dataRootResolution.root);
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  // Tell this invocation's Launcher that Electron handed activation to the primary instance.
  // Without this terminal stage the secondary Launcher can misreport a clean exit as a crash.
  await startupStages.publish("startupCompleted", "electronShell", {});
  await startupStages.close();
  app.exit(0);
  await new Promise(() => {});
}
app.on("second-instance", () => {
  pendingSecondInstanceActivation = true;
  focusMainWindow();
});
let nextStartDataRootRelocation = { status: "none", record: null };
const dataRootRelocationControlRoot = defaultDataRoot(app);
let nextStartDataRootRelocationRecord = null;
let relocationBootstrapRoot = null;
if (hasInstanceLock && dataRootResolution.source !== "env") {
  try {
    nextStartDataRootRelocationRecord = await inspectDataRootRelocationInWorker(
      dataRootRelocationControlRoot,
    );
  } catch (error) {
    await earlyFailureGuards.handle(error, "dataRootRelocationInspection");
    app.exit(1);
    await new Promise(() => {});
  }
  try {
    if (
      nextStartDataRootRelocationRecord?.status === "pending" ||
      nextStartDataRootRelocationRecord?.status === "succeeded"
    ) {
      // The instance lock above remains scoped to the authoritative source root. Chromium starts
      // only against this disposable profile while the isolated worker snapshots that source.
      relocationBootstrapRoot = mkdtempSync(
        path.join(app.getPath("temp"), "catalyst-relocation-bootstrap-"),
      );
      registerRelocationBootstrapProfileCleanup(relocationBootstrapRoot, {
        appObject: app,
        onFailure: (error) =>
          recordElectronBestEffortFailure(
            "data-root.relocation.bootstrap-cleanup",
            error,
          ),
      });
      app.setPath("userData", relocationBootstrapRoot);
    }
  } catch (error) {
    await earlyFailureGuards.handle(error, "dataRootRelocationBootstrap");
    app.exit(1);
    await new Promise(() => {});
  }
}
let dataRootPreflight;
try {
  dataRootPreflight =
    await preflightResolvedDataRootInWorker(dataRootResolution);
} catch (error) {
  await earlyFailureGuards.handle(error, "dataRootPreflight");
  app.exit(1);
  await new Promise(() => {});
}
if (!relocationBootstrapRoot) {
  applyGpuStartupFallback({ app, userDataPath: app.getPath("userData") });
}
let observabilityStore = null;
let stopElectronObservabilitySampler = () => {};
const pendingObservabilityRecords = [];
const preStoreObservabilityLoss = createEvidenceLossCounter();
const observabilityWriter = {
  write(record) {
    if (observabilityStore) return observabilityStore.write(record);
    if (pendingObservabilityRecords.length >= 256) {
      pendingObservabilityRecords.shift();
      preStoreObservabilityLoss.drop();
    }
    pendingObservabilityRecords.push(record);
    preStoreObservabilityLoss.accept();
    return true;
  },
};
const observability = createObservabilityController({
  writer: observabilityWriter,
});
recordStartupFailure = async (_error, phase) => {
  if (!observabilityStore) return false;
  const before = await observabilityStore.flush();
  let accepted;
  if (phase === "rendererLoad") {
    accepted = observability.recordStartupStage("rendererLoadStarted", {
      outcome: "failed",
      code: "load_failed",
    });
  } else if (phase === "rendererUnresponsive") {
    accepted = observability.recordLifecycle(
      "rendererUnresponsive",
      "failed",
      "not_ready",
    );
  } else {
    accepted = observability.recordLifecycle(
      "startupFailure",
      "failed",
      "unexpected_failure",
    );
  }
  if (!accepted) return false;
  const after = await observabilityStore.flush();
  return (
    after.persisted > before.persisted &&
    after.dropped === before.dropped &&
    after.rejected === before.rejected
  );
};
if (dataRootPreflight.diskSpace === "warning") {
  observability.recordLifecycle(
    "dataRootPreflight",
    "degraded",
    "disk_space_low",
  );
}
const startupPipeline = createStartupPipeline();
const postReady = createDesktopPostReady({
  isClosing: () => quitting || startupFailureClosing,
  startOffice: () => beginCataOfficeEditorPostReady(),
  startUpdates: () => desktopUpdates?.begin(),
  recordStage: () => observability.recordStartupStage("postReady"),
  reportFailure: recordElectronBestEffortFailure,
});
const startupCoordinator = createStartupCoordinator({
  client: startupStages,
  onComplete: () => {
    observability.recordStartupStage("startupCompleted");
    earlyFailureGuards.dispose();
    void postReady.schedule();
  },
});
// Renderer state — the model catalog above all — lives only in memory, and the stdio transport
// leaves no loopback HTTP surface to query it through. Inspecting a dev session from outside
// therefore needs CDP, which stays off unless a developer asks for it by port and can never be
// reached from a packaged build.
if (development && process.env.CATALYST_REMOTE_DEBUG_PORT) {
  app.commandLine.appendSwitch(
    "remote-debugging-port",
    process.env.CATALYST_REMOTE_DEBUG_PORT,
  );
}
configureContentBrowserNetwork(app);
// A secondary instance exits immediately and must not compete for the primary instance's append
// descriptor or rotation. The primary sink is identical in development and packaged builds; only
// development additionally mirrors each already-sanitized record to its console.
const errorLog = hasInstanceLock
  ? openErrorLog(app.getPath("userData"), { development })
  : {
      path: path.join(
        app.getPath("userData"),
        "logs",
        "catalyst-errors.ndjson",
      ),
      hasCapacity() {
        return false;
      },
      write() {
        return false;
      },
      async flush() {},
      async snapshotForExport() {
        return undefined;
      },
      beginCollectionCut() {
        return {
          async snapshotForExport() {
            return undefined;
          },
          async release() {},
        };
      },
      async close() {},
    };
function writeDiagnosticRecord(record) {
  return errorLog.write({
    ...record,
    context: record?.context ?? {
      ...observability.context(),
      operationId: null,
    },
  });
}
configureElectronDiagnosticWriter(writeDiagnosticRecord);

function nativeFailure(operation, code, error, authorizedPaths = []) {
  return createNativeOperationFailure({
    authorizedPaths,
    code,
    error,
    message: NATIVE_FAILURE_MESSAGES[code] ?? "The native operation failed.",
    operation,
    write: writeDiagnosticRecord,
  });
}

function nativeFailed(operation, code, error, authorizedPaths = []) {
  return {
    status: "failed",
    ...nativeFailure(operation, code, error, authorizedPaths),
  };
}

function nativeBestEffortFailure(
  operation,
  code,
  message,
  error,
  authorizedPaths = [],
) {
  return createNativeOperationFailure({
    authorizedPaths,
    code,
    error,
    level: "warn",
    message,
    operation,
    write: writeDiagnosticRecord,
  });
}

const NATIVE_FAILURE_MESSAGES = {
  ...ATTACHMENT_FAILURE_MESSAGES,
  artifact_open_failed: "The artifact could not be opened.",
  artifact_open_invalid: "The artifact path is not allowed.",
  artifact_save_failed: "The artifact could not be saved.",
  artifact_save_invalid: "The artifact save request is invalid.",
  microphone_permission_request_failed:
    "The microphone permission request failed.",
  microphone_settings_open_failed:
    "The microphone settings could not be opened.",
  copy_content_failed: "The file content could not be copied.",
  copy_content_unsupported: "This file content cannot be copied.",
  copy_path_failed: "The file path could not be copied.",
  directory_pick_failed: "The directory chooser could not be opened.",
  data_migration_run_failed: "Legacy Catalyst data could not be migrated.",
  data_root_clear_failed: "The default data location could not be restored.",
  data_root_set_failed: "The selected data location could not be activated.",
  migration_delete_failed: "Legacy Catalyst data could not be deleted.",
  file_read_failed: "The selected file could not be read.",
  file_too_large: "The selected file is too large to preview.",
  open_with_blocked: "This file type cannot be opened.",
  open_with_failed: "The system application chooser could not be opened.",
  project_file_delete_failed:
    "The project entry could not be moved to the recycle bin.",
  project_file_open_blocked: "This project file type cannot be opened.",
  project_file_open_failed: "The project file could not be opened.",
  project_file_open_with_failed:
    "The project file application chooser could not be opened.",
  project_file_preview_failed: "The project file preview could not be loaded.",
  project_file_rename_failed: "The project entry could not be renamed.",
  project_show_in_folder_failed:
    "The project could not be shown in its folder.",
  recording_save_failed: "The recording could not be saved.",
  recording_save_invalid: "The recording save request is invalid.",
  workspace_file_delete_failed:
    "The workspace entry could not be moved to the recycle bin.",
  workspace_file_open_blocked: "This workspace file type cannot be opened.",
  workspace_file_open_failed: "The workspace file could not be opened.",
  workspace_file_open_with_failed:
    "The workspace file application chooser could not be opened.",
  workspace_file_read_failed: "The workspace file could not be read.",
  workspace_file_rename_failed: "The workspace entry could not be renamed.",
  electron_bootstrap_failed: "Cata could not finish starting.",
};
const disposeHostErrorCapture = hasInstanceLock
  ? installHostErrorCapture(process, writeDiagnosticRecord, {
      persistFatal: (record) =>
        persistFatalRecordDetached(app.getPath("userData"), record),
    })
  : () => {};
app.once("will-quit", () => {
  localBackendRecovery.dispose();
  void shutdownDesktopProcessResources();
});
app.on("will-finish-launching", () =>
  configureRuntimeAppIcon({ app, desktopRoot, nativeTheme }),
);
nativeTheme.on("updated", () => {
  const iconPath = configureRuntimeAppIcon({ app, desktopRoot, nativeTheme });
  if (process.platform === "win32") {
    for (const window of BrowserWindow.getAllWindows()) window.setIcon(iconPath);
  }
});
let quitting = false;
let finalQuitAllowed = false;
let updateHandoffPreparing = false;
let lastWindowCloseRequested = false;
let processShutdownPromise = null;
const desktopInstallLifecycle = createDesktopInstallLifecycleGate();
let agentBrowserHost = null;
let qccBrowserPartitions = null;
let browserToolServer = null;
let browserUseHost = null;
let electronVendor = null;
let currentRendererNavigationId = null;
let mockProductAccountControlServer = null;
let desktopUpdates = null;
let desktopInstallRecoveryFailure = null;
let disposeDesktopUpdateIpc = () => {};
let startupShellWindow = null;
let rendererStartupReadinessRecovery = null;
let startupFailureClosing = false;
const startupBootstrapAbortController = new AbortController();
const windowRegistry = createWindowCapabilityRegistry();
const desktopModelPreparation = createDesktopModelPreparationLifecycle({
  enabled: supportsExternalDesktopModels,
  isQuitting: () => quitting,
  prepareRuntime: ({ signal, onEvent }) =>
    prepareDesktopRuntime({
      app,
      vendorRoot: desktopModelVendorRoot(),
      userDataRoot: app.getPath("userData"),
      runtimeRoot: desktopModelRuntimeRoot(),
      allowDevelopment: runProfile.mode === "development",
      processSupervisorExecutable:
        electronVendor?.processSupervisorExecutable ?? null,
      signal,
      onEvent,
    }),
  prepareConfig: (preparation) =>
    prepareFunasrModelConfig({
      bundledConfig: electronVendor.funasrConfig,
      modelsRoot: preparation.resolution.components.funasr,
      destinationRoot: path.join(app.getPath("userData"), "funasr"),
    }),
  commitConfig: (config) => {
    electronVendor.funasrConfig = config;
  },
  publish: (state) => {
    for (const window of windowRegistry.windowsWithCapability(
      WINDOW_CAPABILITIES.MODEL_PREPARATION_STATE,
    )) {
      sendToLiveRenderer(window, "desktop-models:state", state);
    }
  },
});
const {
  ensurePrepared: ensureDesktopModelsPrepared,
  ensureRecoveryPrepared: ensureDesktopModelsRecoveryPrepared,
  cancel: cancelDesktopModelsPreparation,
  release: releaseDesktopRuntimePreparation,
} = desktopModelPreparation;
const rendererBusinessReadiness = createRendererBusinessReadiness({
  currentBootstrap: currentLocalBackendBootstrap,
});

const desktopOperationalLifecycle = createDesktopOperationalLifecycle({
  acquireResources: (resources, window) =>
    Promise.all([
      acquireMockProductAccountControl(resources),
      acquireDesktopHostCapabilities(resources, window),
    ]),
  stopPolling: () => desktopUpdates?.stopPolling(),
  shutdownLocalBackendProcess,
  cancelDesktopModelsPreparation,
  releaseDesktopRuntimePreparation,
  recordElectronBestEffortFailure,
});
const {
  begin: beginDesktopOperationalGeneration,
  requireWork: requireDesktopOperationalWork,
  acquire: acquireDesktopOperationalGeneration,
  shutdown: shutdownDesktopOperationalGeneration,
} = desktopOperationalLifecycle;

const cataOfficeInitialization = createCataOfficeEditorInitialization({
  currentResources: desktopOperationalLifecycle.current,
  createHost: async () => {
    const layout = await resolveCataOfficeEditorLayout({ desktopRoot });
    const runtime = await loadCataOfficeEditors(layout.editors);
    return createCataOfficeEditorHost({
      mainWindowProvider: () => mainWindow,
      fileSessions: createCataOfficeEditorFileSessions(),
      editorFactories: runtime.factories,
      closeGuard: runtime.requestClose,
    });
  },
  recordElectronBestEffortFailure,
});
const beginCataOfficeEditorPostReady = cataOfficeInitialization.begin;

function desktopModelRuntimeRoot() {
  const platform = desktopRuntimePlatform();
  return runProfile.isPackaged
    ? desktopRuntimeRoot(app.getPath("home"), platform)
    : developmentDesktopRuntimeRoot(app.getPath("home"), platform);
}

function desktopModelVendorRoot() {
  return runProfile.isPackaged
    ? path.join(process.resourcesPath, "catalyst")
    : runProfileVendorRoot(desktopRoot, desktopRuntimePlatform(), runProfile);
}

async function acquireMockProductAccountControl(resources) {
  if (
    runProfile.productAccountAuthority !== "mock" ||
    mockProductAccountControlServer
  )
    return;
  const server = await startMockProductAccountControlServer({
    dataRoot: app.getPath("userData"),
    transition: localBackendMockProductAccountControl,
  });
  if (
    desktopOperationalLifecycle.current() !== resources ||
    !resources.accepting()
  ) {
    await server.stop();
    throw new Error(
      "Desktop Host generation changed during mock account startup.",
    );
  }
  mockProductAccountControlServer = server;
  resources.register("mockProductAccountControl", async () => {
    await server.stop();
    if (mockProductAccountControlServer === server)
      mockProductAccountControlServer = null;
  });
}

async function acquireDesktopHostCapabilities(resources, window) {
  if (!window || window.isDestroyed()) {
    throw new Error(
      "Desktop Renderer is unavailable while starting Host capabilities.",
    );
  }
  if (runProfile.productAccountAuthority !== "mock" && !agentBrowserHost) {
    const host = createBrowserHost({
      mainWindowProvider: () => window,
      electronSession: session.fromPartition(BROWSER_MACHINE_PARTITION),
      BrowserViewClass: BrowserView,
      BrowserWindowClass: BrowserWindow,
      contextId: "catalyst-electron",
      log: (message) => console.info(`[browser] ${message}`),
      notify: (event) => {
        if (
          desktopOperationalLifecycle.current() === resources &&
          resources.accepting()
        ) {
          sendToLiveRenderer(window, "browser-host:activity", event);
        }
      },
      screenshotDir: path.join(app.getPath("temp"), "Catalyst", "screenshots"),
    });
    await host.start();
    if (
      desktopOperationalLifecycle.current() !== resources ||
      !resources.accepting()
    ) {
      await host.stop();
      throw new Error(
        "Desktop Host generation changed during browser startup.",
      );
    }
    agentBrowserHost = host;
    const browserUse = createBrowserUseHost({
      host,
      BrowserWindow,
      ipcMain,
      session,
    });
    browserUseHost = browserUse;
    resources.register("browserHost", async () => {
      await browserUse.stop();
      if (browserUseHost === browserUse) browserUseHost = null;
      await host.stop();
      if (agentBrowserHost === host) agentBrowserHost = null;
    });

    const manager = createQccBrowserPartitionManager({
      authorityProvider: () =>
        readQccBrowserAuthority(localBackendDesktopRequest),
      createBrowserHost: ({ electronSession }) =>
        createBrowserHost({
          mainWindowProvider: () => window,
          electronSession,
          BrowserViewClass: BrowserView,
          BrowserWindowClass: BrowserWindow,
          contextId: "catalyst-qcc",
        }),
      fromPartition: (partition) => session.fromPartition(partition),
      hideDefaultSurface: () => agentBrowserHost?.hide(null, { force: true }),
    });
    qccBrowserPartitions = manager;
    resources.register("qccBrowser", async () => {
      await manager.stop();
      if (qccBrowserPartitions === manager) qccBrowserPartitions = null;
    });
  }

  if (!browserToolServer) {
    const articleReader = createHomeArticleReader({ BrowserWindow, session });
    resources.register("homeArticleReader", () => articleReader.stop());
    const server = await startBrowserToolServer({
      dispatchPrivateMarkets: (body) => dispatchPrivateMarketsQuery(localBackendDesktopRequest, body),
      dispatchNews: (body) =>
        dispatchNewsQuery(localBackendDesktopRequest, body),
      dispatchPptPro: (body) =>
        dispatchPptPro(localBackendDesktopRequest, body),
      dispatchVisualizationInspect: inspectVisualization,
      dispatchArtifactCapability: () =>
        dispatchArtifactCaptureCapability(localBackendDesktopRequest),
      dispatchDataSourceCheck: async (body) => {
        const result = await localBackendDesktopRequest({
          method: "POST",
          path: "/v1/desktop/data-sources/check",
          headers: [["content-type", "application/json"]],
          body: Buffer.from(JSON.stringify(body)).toString("base64"),
        });
        if (
          result?.status !== 200 ||
          typeof result.body !== "string" ||
          result.body.length > 32768
        )
          return { allowed: false, code: "task_data_sources_unavailable" };
        const policy = JSON.parse(
          Buffer.from(result.body, "base64").toString("utf8"),
        );
        return { allowed: policy.allowed === true, revision: policy.revision };
      },
      runDispatch: (operation) =>
        desktopInstallLifecycle.runConcurrent(
          "browser-tool:dispatch",
          operation,
          "hostToolOperation",
        ),
      dispatch:
        runProfile.productAccountAuthority === "mock"
          ? async () => {
              throw new Error(
                "Browser commands are disabled for mock Product Account runs.",
              );
            }
          : (command) => {
              if (command.action === "home-article-read")
                return articleReader.read(command);
              if (
                command.action === "browser-use-js" ||
                command.action === "browser-use-reset"
              ) {
                if (!browserUseHost)
                  throw new Error("Browser JavaScript host is unavailable.");
                return browserUseHost.dispatch(command);
              }
              return createScopedBrowserCommandDispatcher({
                qccManagerProvider: () => qccBrowserPartitions,
                defaultHostProvider: () => agentBrowserHost,
              })(command);
            },
    });
    if (
      desktopOperationalLifecycle.current() !== resources ||
      !resources.accepting()
    ) {
      await server.stop();
      throw new Error(
        "Desktop Host generation changed during browser tool startup.",
      );
    }
    browserToolServer = server;
    resources.register("browserToolServer", async () => {
      await server.stop();
      if (browserToolServer === server) browserToolServer = null;
    });
  }
}

async function publishStartupStage(stage, component, facts = {}) {
  observability.recordStartupStage(stage);
  await startupCoordinator.publish(stage, component, facts);
}

function focusMainWindow() {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  pendingSecondInstanceActivation = false;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

app.on("activate", focusMainWindow);

app.on("child-process-gone", (_event, details) => {
  if (isGpuProcessCrash(details)) {
    recordGpuCrash({ userDataPath: app.getPath("userData") });
  }
  if (!startupCoordinator.completed && isBlockingChildProcessLoss(details)) {
    void earlyFailureGuards.handle(
      createStartupDiagnosticError(
        `Electron child process exited during startup (${details?.type ?? "unknown"})`,
        details,
      ),
      "childProcessGone",
    );
  }
});
// Content-Security-Policy for the production main window (dev keeps Vite's relaxed policy for HMR).
// Local Backend defenses stay strict — script-src forbids inline/eval (only wasm), object-src none — so an
// injected <script>/DOM-XSS in agent-rendered HTML cannot execute or reach the preload bridge.
// connect/img/media are widened to https so remote research content (研报云/公众号) still loads.
// If a bundled library legitimately needs eval at runtime, add 'unsafe-eval' to script-src (verify
// in a packaged build via DevTools CSP violations before loosening further).
const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' blob: data: https:",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "frame-src 'self' blob:",
  "connect-src 'self' https: wss: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const openFileWithSystemDialog = createOpenFileWithSystemDialog({ shell });

async function startLocalBackend({ localStoreRecoveryApproval = null } = {}) {
  requireDesktopOperationalWork("local-backend:start");
  if (!browserToolServer) {
    throw new Error("Electron browser tool server is unavailable.");
  }
  if (!electronVendor) {
    throw new Error("Electron vendor is unavailable.");
  }
  if (!currentLocalBackendBootstrap()) observability.serviceStarting();
  let bootstrap;
  try {
    bootstrap = await launchLocalBackendProcess({
      appLocalDataDir: app.getPath("userData"),
      browserTool: {
        url: browserToolServer.url,
        token: browserToolServer.token,
      },
      desktopExecutable: process.execPath,
      vendor: electronVendor,
      development,
      desktopVersion: app.getVersion(),
      desktopPlatform: `${process.platform}-${process.arch}`,
      productAccountAuthority: runProfile.productAccountAuthority,
      localStoreRecoveryApproval,
      onDiagnostic: (frame) => {
        const accepted = observability.recordBackendDiagnostic(frame);
        if (accepted && frame?.t === "diagnosticExportFinal") {
          diagnosticsCollection.runtimeFinalObserved(frame.exportId);
        }
        return accepted;
      },
      onLifecycleTerminal: (terminal) =>
        observability.recordLifecycleTerminal(terminal),
      onStage: (stage, facts) => publishStartupStage(stage, "core", facts),
      onProgress: (payload) => {
        observability.recordLocalBackendStage(payload);
        for (const window of windowRegistry.windowsWithCapability(
          WINDOW_CAPABILITIES.STARTUP_PROGRESS,
        )) {
          sendToLiveRenderer(window, "local-backend:startup-progress", payload);
        }
      },
    });
  } catch (error) {
    observability.serviceStartFailed();
    throw error;
  }
  if (
    observability.context().serviceInstanceId !== bootstrap.serviceInstanceId
  ) {
    observability.serviceStarted(bootstrap.serviceInstanceId);
  }
  activateLocalBackendDiagnostics();
  return bootstrap;
}

const {
  startWithDataRecovery: startLocalBackendWithDataRecovery,
  startForRenderer: startLocalBackendForRenderer,
} = createLocalBackendStartup({
  start: startLocalBackend,
  confirmRecovery: (domain) =>
    confirmLocalStoreRecovery({
      dialog,
      parentWindow: mainWindow,
      shell,
      domain,
      describe: (domain) =>
        describeLocalStoreRecovery({
          appLocalDataDir: app.getPath("userData"),
          vendor: electronVendor,
          development,
          domain,
        }),
    }),
  requestQuit: requestControlledOrdinaryQuit,
  pipeline: startupPipeline,
  recoverInitialFailure: (error) =>
    localBackendRecovery.recoverInitialFailure(error),
  currentBootstrap: currentLocalBackendBootstrap,
  getReadiness: () => rendererStartupReadinessRecovery,
  getInstallRecoveryFailure: () => desktopInstallRecoveryFailure,
  clearInstallRecoveryFailure: () => {
    desktopInstallRecoveryFailure = null;
  },
});

function rendererIpcAuthorized(event) {
  return isAuthorizedDiagnosticEvent(event, {
    mainWindow,
    development,
    devOrigin: DEV_ORIGIN,
    packagedRoot: packagedAppRoot,
  });
}

function requireAuthorizedRenderer(event) {
  if (!rendererIpcAuthorized(event))
    throw new Error("Unauthorized desktop Renderer.");
}

const authorizedRendererIpc = createAuthorizedRendererIpc({
  ipcMain,
  authorize: requireAuthorizedRenderer,
});

function recordTelemetry(event) {
  return localBackendDesktopRequest({ method: "POST", path: "/v1/telemetry/record", headers: [["content-type", "application/json"]], body: Buffer.from(JSON.stringify(event)).toString("base64") }).catch(() => undefined);
}

registerCataOfficeEditorIpc({
  ipcMain,
  workbenchIpc: authorizedRendererIpc,
  hostProvider: () => cataOfficeInitialization.current(),
  onFailure: (error) =>
    recordElectronBestEffortFailure("cata-office.editor-ipc", error),
  recordTelemetry,
});

ipcMain.handle("app:get-version", (event) => {
  requireAuthorizedRenderer(event);
  return app.getVersion();
});
ipcMain.handle("desktop-models:status", (event) => {
  requireAuthorizedRenderer(event);
  return desktopModelPreparation.current();
});

function desktopHostUpdateWork() {
  const work = [...desktopInstallLifecycle.activeWork()];
  let browserCount = qccBrowserPartitions?.activeWorkCount?.() ?? 0;
  try {
    if (agentBrowserHost?.status()?.visible === true) browserCount += 1;
  } catch (error) {
    // error-policy: best-effort readiness diagnostics preserve the conservative active-work fallback
    recordElectronBestEffortFailure("desktop-update.host-work.read", error);
    browserCount += 1;
  }
  if (browserCount > 0) {
    work.push({
      category: "hostToolOperation",
      count: Math.min(1_000_000, browserCount),
    });
  }
  return work;
}

function runHostFileWriter(operation, task) {
  requireDesktopOperationalWork(operation);
  return desktopInstallLifecycle.runConcurrent(
    operation,
    task,
    "hostFileWriter",
  );
}

const confirmDesktopUpdateInstall = (state) =>
  confirmDesktopUpdate(
    {
      getWindow: () => mainWindow,
      getEditorHost: cataOfficeInitialization.current,
      dialog,
    },
    state,
  );

const hostToolIpc = {
  handle(channel, handler) {
    authorizedRendererIpc.handle(channel, (...args) => {
      requireDesktopOperationalWork(channel);
      return desktopInstallLifecycle.runConcurrent(
        channel,
        () => handler(...args),
        "hostToolOperation",
      );
    });
  },
};

registerLocalBackendIpc({
  ipcMain,
  requireAuthorizedRenderer,
  rendererIpcAuthorized,
  desktopInstallLifecycle,
  requireDesktopOperationalWork,
  startLocalBackendForRenderer,
  startLocalBackend,
  runManualRecovery: (task) => localBackendRecovery.runManualRecovery(task),
  shutdownLocalBackendProcess,
  localBackendRendererRequest,
  localBackendSubscribe,
  observability,
  nativeBestEffortFailure,
  invalidateBrowserAuthority: () => qccBrowserPartitions?.invalidate(),
  supportsExternalDesktopModels,
  ensureDesktopModelsRecoveryPrepared,
  isDesktopModelPrepared: desktopModelPreparation.isPrepared,
  isClosing: () =>
    startupBootstrapAbortController.signal.aborted ||
    startupFailureClosing ||
    quitting,
  rendererBusinessReadiness,
  getStartupReadiness: () => rendererStartupReadinessRecovery,
  startupPipeline,
  publishStartupStage,
  handleStartupFailure: (error) =>
    earlyFailureGuards.handle(error, "rendererReady"),
});
const diagnosticsCollection = registerDiagnosticsIpc({
  ipcMain,
  app,
  dialog,
  errorLog,
  observability,
  clipboard,
  getObservabilityStore: () => observabilityStore,
  getRendererNavigationId: () => currentRendererNavigationId,
  getVendor: () => electronVendor,
  mainWindow: () => mainWindow,
  development,
  DEV_ORIGIN,
  packagedAppRoot,
  rendererIpcAuthorized,
  runHostFileWriter,
  preStoreObservabilityLoss,
  localBackendDiagnosticLossSnapshot,
  localBackendDiagnosticExportBarrier,
  workbenchBuildProvenance,
});
// Full-stdio broker events are pushed to every capability-authorized live window.
onLocalBackendEvent((payload) => {
  if (
    payload?.kind === "resync" ||
    payload?.event?.kind === "account.updated"
  ) {
    qccBrowserPartitions?.invalidate();
  }
  if (payload?.kind === "resync") observability.recordResync(payload.latest);
  if (payload?.kind === "event" && payload.event?.kind === "account.updated") {
    observability.recordAccountState(payload.event.payload);
  }
  if (
    payload?.kind === "event" &&
    payload.event?.kind === "runtime.stateChanged"
  ) {
    observability.recordRuntimeState(payload.event.payload);
  }
  for (const window of windowRegistry.windowsWithCapability(
    WINDOW_CAPABILITIES.LOCAL_BACKEND_CUSTOMER_EVENT,
  )) {
    sendToLiveRenderer(window, "local-backend:event", payload);
  }
});
const localBackendRecovery = createLocalBackendRecovery({
  start: startLocalBackendWithDataRecovery,
  reload: async () => {
    reloadLiveCapabilityWindows({
      registry: windowRegistry,
      capability: WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT,
      reloadWindow: (window) => window.webContents.reload(),
    });
  },
  isAllowed: () => !quitting && desktopInstallLifecycle.phase() === "idle",
  onAttemptFailure: ({ error }) => {
    nativeBestEffortFailure(
      "local-backend.recovery",
      "local_backend_recovery_failed",
      "Cata Local Backend recovery attempt failed.",
      error,
    );
  },
  onGiveUp: ({ reason }) => {
    observability.recordLifecycle("backendRecovery", "failed", reason);
    dialog.showErrorBox(
      "Cata 本地后端无法恢复",
      "自动恢复已达到安全上限。请重新启动 Cata；本地数据不会因此被删除或重置。",
    );
  },
});
onLocalBackendLifecycle((event) => {
  qccBrowserPartitions?.invalidate();
  if (event?.kind === "forceStopped") {
    observability.recordLifecycleTerminal("processTreeForceStopped", {
      processRole: "local-backend",
      layer: "local-backend",
    });
  }
  if (event?.kind === "stopped") observability.serviceStopped("succeeded");
  if (event?.kind === "exited")
    observability.serviceStopped("failed", "unexpected_failure");
  if (
    event?.kind === "unexpectedExitReaped" &&
    !quitting &&
    desktopInstallLifecycle.phase() === "idle"
  ) {
    void localBackendRecovery.recoverAfterCrash();
  }
});
registerMigrationIpc({
  ipcMain: {
    handle(channel, handler) {
      authorizedRendererIpc.handle(channel, (...args) => {
        requireDesktopOperationalWork(channel);
        return desktopInstallLifecycle.run(channel, () => handler(...args));
      });
    },
  },
  app,
  dialog,
  shutdownLocalBackend: shutdownLocalBackendProcess,
  startLocalBackend: startLocalBackend,
  startupRelocationStatus: () => nextStartDataRootRelocation,
  reportFailure: nativeFailure,
  relaunch: relaunchWithoutInheritedStartupChannel,
});
registerDataRecoveryIpc({
  ipcMain: authorizedRendererIpc,
  app,
  dialog,
  shell,
  getMainWindow: () => mainWindow,
  getVendor: () => electronVendor,
  development,
  requireDesktopOperationalWork,
  desktopInstallLifecycle,
  shutdownLocalBackendProcess,
  startLocalBackend,
  windowRegistry,
  nativeFailure,
});
registerStorageIpc({
  ipcMain: authorizedRendererIpc,
  buildContext: async () => {
    const dataRoot = app.getPath("userData");
    const runtimeContentId = electronVendor.runtimeContentId;
    const [codexHome, workspaceRoot, pptRoot] = await Promise.all([
      isolatedCodexHome(dataRoot, runtimeContentId, development),
      conversationWorkspaceRoot(dataRoot, runtimeContentId, development),
      pptProDataRoot(dataRoot, runtimeContentId, development),
    ]);
    return {
      dataRoot,
      domainDataRoot: usesProductionDataLayout(development)
        ? dataRoot
        : codexHome,
      codexHome,
      conversationWorkspaceRoot: workspaceRoot,
      pptProDataRoot: pptRoot,
      homedir: os.homedir(),
      cachePath: app.getPath("cache"),
      session: session.defaultSession,
      runtimePreparationActive: desktopModelPreparation.hasActiveLease(),
    };
  },
  shell,
  dialog,
  parentWindow: () => mainWindow,
});
authorizedRendererIpc.handle("microphone:request-access", () =>
  requestMicrophoneAccess({
    platform: process.platform,
    getStatus: () => systemPreferences.getMediaAccessStatus("microphone"),
    ask: () => systemPreferences.askForMediaAccess("microphone"),
    reportFailure: (error) =>
      nativeFailure(
        "microphone.requestAccess",
        "microphone_permission_request_failed",
        error,
      ),
  }),
);
authorizedRendererIpc.handle("microphone:open-settings", async () => {
  const url = microphoneSettingsUrl(process.platform);
  if (!url) return { status: "opened" };
  try {
    await shell.openExternal(url);
    return { status: "opened" };
  } catch (error) {
    return nativeFailed(
      "microphone.openSettings",
      "microphone_settings_open_failed",
      error,
    );
  }
});
registerExternalBrowserIpc({
  ipcMain: authorizedRendererIpc,
  shell,
  nativeFailed,
});
const attachmentImportHost = registerAttachmentIpc({
  clipboard,
  dialog,
  ipcMain: authorizedRendererIpc,
  nativeBestEffortFailure,
  nativeFailed,
  nativeFailure,
  nativeImage,
  shell,
});
const shareInboxEnabled = await registerShareInboxIpc({
  app,
  ipcMain: authorizedRendererIpc,
  shell,
  resourcesPath: process.resourcesPath,
  developmentWorktreeRoot: development && process.env.CATALYST_DEV_SHARE_EXTENSION === "1" && process.env.CATALYST_DEV_RUNTIME_ISOLATION === "1" ? repositoryRoot : undefined,
  inspectAttachmentPaths: attachmentImportHost.inspectAttachmentPaths,
  notify: () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("share-inbox:changed");
  },
  requireWork: requireDesktopOperationalWork,
  reportFailure: (error) => recordElectronBestEffortFailure("share-inbox.watch", error),
});
authorizedRendererIpc.handle(
  "evidence:resolve",
  (_event, threadId, reference) =>
    resolveEvidenceSource(localBackendDesktopRequest, threadId, reference),
);
authorizedRendererIpc.handle("evidence:status", (_event, threadId, reference) =>
  readEvidenceStatus(localBackendDesktopRequest, threadId, reference),
);
authorizedRendererIpc.handle(
  "evidence:set-reviewed",
  (_event, threadId, reference, request) =>
    setEvidenceReviewed(
      localBackendDesktopRequest,
      threadId,
      reference,
      request,
    ),
);
const inlineVisualizations = createInlineVisualizationHost({
  session,
  requestLocalBackend: localBackendDesktopRequest,
  app,
});
const inspectVisualization = createVisualizationInspector({
  BrowserWindow,
  inlineVisualizations,
});
authorizedRendererIpc.handle("visualizations:open", (event, request) =>
  inlineVisualizations.open(event.sender, request),
);
authorizedRendererIpc.handle("visualizations:theme", (event, id, theme) =>
  inlineVisualizations.theme(event.sender, id, theme),
);
authorizedRendererIpc.handle("visualizations:close", (event, id) =>
  inlineVisualizations.close(event.sender, id),
);
app.on("before-quit", () => inlineVisualizations.dispose());

const workspaceImportHost = registerProjectWorkspaceIpc({
  recordTelemetry,
  downloadsPath: app.getPath("downloads"),
  ipcMain: authorizedRendererIpc,
  blockedOpenExtensions: BLOCKED_ARTIFACT_OPEN_EXTENSIONS,
  localBackendRequest: localBackendDesktopRequest,
  maxFilePreviewBytes: MAX_FILE_TRANSFER_BYTES,
  mimeTypeFor,
  nativeFailed,
  nativeFailure,
  openFileWithSystemDialog,
  readPreview,
  reportProjectFailure: (
    operation,
    code,
    message,
    error,
    authorizedPaths = [],
  ) =>
    createNativeOperationFailure({
      authorizedPaths,
      code,
      error,
      message,
      operation,
      write: writeDiagnosticRecord,
    }),
  runHostFileWriter,
  shell,
  showOpenDialog: createWindowOpenDialog({
    getWindow: () => mainWindow,
    dialog,
  }),
  showSaveDialog: (options) => dialog.showSaveDialog(options),
  tempRoot: app.getPath("temp"),
});
registerFileImportIpc({
  ipcMain: authorizedRendererIpc,
  tempRoot: () => app.getPath("temp"),
  runHostFileWriter,
  nativeFailed,
  validatePptPro: (file) => workspaceImportHost.validatePptProImport(file),
  consumeAttachments: (files) =>
    attachmentImportHost.inspectAttachmentPaths(
      files.map((file) => file.path),
      files.map((file) => file.mimeType),
    ),
  consumePptPro: (file, kind) =>
    workspaceImportHost.importPptProStagedFile(file, kind),
});
registerNativeFileIpc({
  clipboard,
  dialog,
  electronVendorProvider: () => electronVendor,
  ipcMain: authorizedRendererIpc,
  nativeFailed,
  nativeImage,
  openFileWithSystemDialog,
  requestLocalBackend: localBackendDesktopRequest,
  runHostFileWriter,
  shell,
  recordTelemetry,
});
registerBrowserHostIpc({
  ipcMain: hostToolIpc,
  browserHostProvider: () => agentBrowserHost,
  recordTelemetry,
  beforeShow: () => qccBrowserPartitions?.hideVisible(),
});
registerBrowserSurfaceIpc({
  ipcMain: hostToolIpc,
  browserHostProvider: () => agentBrowserHost,
  recordTelemetry,
  beforeShow: () => qccBrowserPartitions?.hideVisible(),
});
registerQccBrowserSurfaceIpc({
  ipcMain: hostToolIpc,
  managerProvider: () => qccBrowserPartitions,
  recordTelemetry,
});
async function shutdownDesktopProcessResources() {
  if (processShutdownPromise) return processShutdownPromise;
  processShutdownPromise = (async () => {
    const attempt = async (operation) => {
      try {
        await operation();
      } catch (error) {
        // error-policy: best-effort process-resource diagnostics cannot block the remaining shutdown owners
        recordElectronBestEffortFailure("shutdown.process-resource", error);
      }
    };
    await attempt(() => desktopUpdates?.close());
    await attempt(() => disposeDesktopUpdateIpc());
    disposeDesktopUpdateIpc = () => {};
    await attempt(() => earlyFailureGuards.dispose());
    await attempt(() => disposeHostErrorCapture());
    await attempt(() => stopElectronObservabilitySampler());
    stopElectronObservabilitySampler = () => {};
    await attempt(() => startupStages.close());
    await attempt(() => observabilityStore?.close());
    observabilityStore = null;
    await attempt(() => errorLog.close());
  })();
  return processShutdownPromise;
}

function startElectronObservabilitySampling() {
  stopElectronObservabilitySampler();
  stopElectronObservabilitySampler = createElectronObservabilitySampler({
    development,
    record: (name, metrics) => observability.recordHostMetric(name, metrics),
    appMetrics: app.getAppMetrics.bind(app),
  }).stop;
}

async function flushDesktopProcessWritersForHandoff() {
  stopElectronObservabilitySampler();
  stopElectronObservabilitySampler = () => {};
  await Promise.all([
    startupStages.close(),
    observabilityStore?.flush(),
    errorLog.flush(),
  ]);
}

async function prepareOrdinaryQuit() {
  // Called only after the quit coordinator has approved every dirty editor.
  if (!startupCoordinator.completed) startupBootstrapAbortController.abort();
  quitting = true;
  await shutdownDesktopOperationalGeneration({ reason: "ordinary-quit" });
  observability.recordLifecycle("shutdown", "started");
  await shutdownDesktopProcessResources();
  return true;
}

const beginOrdinaryQuit = createOrdinaryQuitCoordinator({
  getEditorHost: cataOfficeInitialization.current,
  isHandoffPreparing: () => updateHandoffPreparing,
  prepareQuit: prepareOrdinaryQuit,
  finishQuit: () => {
    finalQuitAllowed = true;
    app.quit();
  },
});

function requestControlledOrdinaryQuit() {
  updateHandoffPreparing = false;
  finalQuitAllowed = false;
  app.quit();
}

app.on("before-quit", (event) => {
  if (finalQuitAllowed) return;
  event.preventDefault();
  if (updateHandoffPreparing) return;
  beginOrdinaryQuit();
});

async function bootstrapDesktop() {
  if (!hasInstanceLock) return;
  await startupPipeline.runStep({
    id: "electron-ready",
    phase: "preAppInit",
    critical: true,
    timeoutMs: 75_000,
    run: async () => {
      await app.whenReady();
    },
  });
  startupShellWindow = createStartupShellWindow({
    BrowserWindowClass: BrowserWindow,
    htmlPath: path.join(directory, "startup-shell", "index.html"),
    iconPath: appIconPath,
    windowOptions: {
      title: "Cata",
      width: 1360,
      height: 860,
      minWidth: 900,
      minHeight: 620,
      resizable: true,
      maximizable: true,
      fullscreenable: true,
      ...titleBarOptions(process.platform),
      webPreferences: {
        additionalArguments: shareInboxEnabled ? ["--cata-share-inbox"] : [],
        preload: path.join(directory, "preload.cjs"),
        webviewTag: true,
      },
    },
  });
  mainWindow = startupShellWindow.window;
  installCloseToBackground(mainWindow, {
    allowClose: () =>
      startupFailureClosing ||
      finalQuitAllowed ||
      updateHandoffPreparing ||
      quitting,
  });
  const startupShellLoadResult = await startupShellWindow.ready.catch(
    (error) => {
      recordElectronBestEffortFailure("startup-shell.load", error);
      return { status: "failed" };
    },
  );
  if (startupShellLoadResult.status === "timed-out") {
    recordElectronBestEffortFailure(
      "startup-shell.load-timeout",
      new Error("The startup shell load exceeded its ten-second deadline."),
    );
  }
  if (pendingSecondInstanceActivation) focusMainWindow();
  assertStartupBootstrapActive();
  if (relocationBootstrapRoot) {
    await publishStartupStage("electronReady", "electronShell", {
      pid: String(process.pid),
    });
    nextStartDataRootRelocation = await startupPipeline.runStep({
      id: "data-root-relocation",
      phase: "appConfig",
      dependsOn: ["electron-ready"],
      critical: false,
      run: () =>
        processDataRootRelocationInWorker({
          activeRoot: dataRootResolution.root,
          controlRoot: dataRootRelocationControlRoot,
        }),
    });
    if (nextStartDataRootRelocation.status === "activate") {
      try {
        activateRelocatedDataRoot(
          app,
          nextStartDataRootRelocation.record.targetRoot,
        );
      } catch (error) {
        const failure = new Error(
          "Cata could not activate the verified relocation target.",
          { cause: error },
        );
        failure.code = "data_root_relocation_activation_failed";
        failure.supportCode = "CAT-DATA-ROOT-RELOCATION-ACTIVATION-FAILED";
        throw failure;
      }
    } else if (nextStartDataRootRelocation.status === "blocked") {
      const error = new Error("Cata data-root relocation is blocked.");
      error.code =
        nextStartDataRootRelocation.code ?? "data_root_relocation_blocked";
      error.supportCode = "CAT-DATA-ROOT-RELOCATION-BLOCKED";
      throw error;
    }
    // Chromium in this process owns only the disposable bootstrap profile. Once the isolated
    // worker is fully stopped, relaunch against the unchanged source or committed target root.
    await relaunchWithoutInheritedStartupChannel({ completeLauncher: true });
    await new Promise(() => {});
  }
  assertDataRootReadyForBusiness(dataRootResolution);
  observabilityStore = openObservabilityStore(app.getPath("userData"), {
    development,
  });
  for (const record of pendingObservabilityRecords.splice(0)) {
    if (observabilityStore.write(record)) preStoreObservabilityLoss.forward();
    else preStoreObservabilityLoss.drop();
  }
  startElectronObservabilitySampling();
  assertStartupBootstrapActive();
  const operationalResources = beginDesktopOperationalGeneration();
  await acquireMockProductAccountControl(operationalResources);
  assertStartupBootstrapActive();
  await startupPipeline.runStep({
    id: "app-config",
    phase: "appConfig",
    dependsOn: ["electron-ready"],
    critical: false,
    run: () =>
      prepareRendererCacheForStartup({
        electronSession: session.defaultSession,
        userDataPath: app.getPath("userData"),
        appVersion: app.getVersion(),
        onDegraded: (error) =>
          recordElectronBestEffortFailure(
            "renderer.cache-version.prepare",
            error,
          ),
      }),
  });
  assertStartupBootstrapActive();
  desktopUpdates = createDesktopUpdateInitialization({
    isQuitting: () => quitting,
    reportFailure: recordElectronBestEffortFailure,
    startPolling: startDesktopUpdatePolling,
    loadConfig: () =>
      loadUpdateStartupConfig({
        load: async () => {
          const [deviceId, preferencesStore] = await Promise.all([
            loadOrCreateUpdateDeviceId(app.getPath("userData")),
            openUpdatePreferencesStore(app.getPath("userData")),
          ]);
          return { deviceId, preferencesStore };
        },
        onDegraded: (error) =>
          recordElectronBestEffortFailure(
            "desktop-update.startup-config",
            error,
          ),
      }),
    createCoordinator: ({ deviceId, preferencesStore }) =>
      createDesktopUpdaterCoordinator({
        updater: autoUpdater,
        nativeUpdater: nativeAutoUpdater,
        faynoClient: new FaynoClient({
          baseURL: "https://updates-api.wisetokenai.com",
          timeoutMs: 30_000,
        }),
        requestLocalBackend: localBackendRequest,
        fetchImpl: fetch,
        deviceId,
        currentVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        packaged: runProfile.updates === "release",
        audienceUrl:
          "https://updates-api.wisetokenai.com/catalyst/desktop-update-audience",
        initialPreferences: preferencesStore.read(),
        savePreferences: (preferences) => preferencesStore.write(preferences),
        recordEvent: (name, outcome, details) =>
          observability.recordUpdate(name, outcome, details),
        getInstallReadiness: () =>
          readDesktopUpdateReadiness({
            currentBootstrap: currentLocalBackendBootstrap,
            hostWork: desktopHostUpdateWork(),
            requestDesktopLocalBackend: localBackendDesktopRequest,
          }),
        confirmInstall: confirmDesktopUpdateInstall,
        beforeInstallShutdown: async () => {
          updateHandoffPreparing = true;
          await desktopInstallLifecycle.beginInstall();
        },
        shutdownLocalBackend: () => shutdownLocalBackendProcess(),
        beforeQuitAndInstall: async () => {
          quitting = true;
          await shutdownDesktopOperationalGeneration({
            backendStopped: true,
            reason: "update-handoff",
          });
        },
        beforeNativeHandoff: async () => {
          await flushDesktopProcessWritersForHandoff();
          finalQuitAllowed = true;
        },
        onNativeHandoffUnknown: () => {
          // error-policy: best-effort handoff diagnostics cannot make an unknowable native quit safe to retry
          recordElectronBestEffortFailure(
            "desktop-update.handoff-unknown",
            new Error(
              "The native updater returned without proving its quit handoff.",
            ),
          );
          // The Host generation is already closed and recovery would race an installer
          // that may have started. Complete the ordinary cleanup path without turning
          // this quit into another install (autoInstallOnAppQuit remains disabled).
          requestControlledOrdinaryQuit();
        },
        afterQuitAndInstallFailure: async () => {
          finalQuitAllowed = false;
          updateHandoffPreparing = false;
          startElectronObservabilitySampling();
          observability.recordLifecycle("updateRecovery", "started");
          try {
            await shutdownDesktopOperationalGeneration({
              reason: "update-recovery-cleanup",
            });
            await recoverDesktopAfterUpdateInstallFailure({
              beginRecovery: () => desktopInstallLifecycle.beginRecovery(),
              clearQuitPreparation: () => {
                desktopInstallLifecycle.finishRecovery();
                quitting = false;
                finalQuitAllowed = false;
                updateHandoffPreparing = false;
              },
              prepareRuntime: async () => {
                await acquireDesktopOperationalGeneration(mainWindow);
                void beginCataOfficeEditorPostReady();
              },
              reloadRenderer: async (failures) => {
                const recoveryFailure =
                  failures.length > 0
                    ? new AggregateError(
                        failures,
                        "Desktop update recovery is incomplete.",
                      )
                    : null;
                try {
                  if (!mainWindow || mainWindow.isDestroyed()) {
                    throw new Error(
                      "Desktop Renderer is unavailable during update recovery.",
                    );
                  }
                  const bootstrap = currentLocalBackendBootstrap();
                  if (!bootstrap) {
                    throw new Error(
                      "Local Backend identity is unavailable during update recovery.",
                    );
                  }
                  const businessReady = rendererBusinessReadiness.waitForNext(
                    bootstrap.serviceInstanceId,
                  );
                  mainWindow.webContents.reload();
                  await businessReady;
                } catch (error) {
                  rendererBusinessReadiness.reject(error);
                  desktopInstallRecoveryFailure = new AggregateError(
                    [...failures, error],
                    "Desktop update recovery is incomplete.",
                  );
                  throw error;
                }
                desktopInstallRecoveryFailure = recoveryFailure;
              },
              startLocalBackend,
            });
            desktopUpdates.startPolling();
            observability.recordLifecycle("updateRecovery", "recovered");
          } catch (error) {
            observability.recordLifecycle(
              "updateRecovery",
              "failed",
              "update_recovery_failed",
            );
            if (
              lastWindowCloseRequested ||
              !mainWindow ||
              mainWindow.isDestroyed()
            ) {
              requestControlledOrdinaryQuit();
            }
            throw error;
          }
        },
      }),
  });
  disposeDesktopUpdateIpc = registerDesktopUpdateIpc({
    ipcMain,
    coordinator: desktopUpdates.ready,
    authorize: requireAuthorizedRenderer,
    publishState: (state) => {
      for (const window of windowRegistry.windowsWithCapability(
        WINDOW_CAPABILITIES.UPDATE_STATE,
      )) {
        sendToLiveRenderer(window, "update:state", state);
      }
    },
  });
  await publishStartupStage("electronReady", "electronShell", {
    pid: String(process.pid),
  });
  configureRuntimeAppIcon({ app, desktopRoot, nativeTheme });
  const modelRuntimeRoot = desktopModelRuntimeRoot();
  electronVendor = await startupPipeline.runStep({
    id: "vendor-check",
    phase: "appConfig",
    dependsOn: ["app-config"],
    critical: true,
    timeoutMs: 60_000,
    run: async () => {
      const resolvedVendor = await resolveElectronVendor({
        runProfile,
        resourcesPath: process.resourcesPath,
        desktopRoot,
        externalRuntimeRoot: modelRuntimeRoot,
      });
      assertStartupBootstrapActive();
      if (supportsExternalDesktopModels) {
        if (!resolvedVendor.funasrModelsRoot) {
          throw new Error("External FunASR model root is unavailable.");
        }
        resolvedVendor.funasrConfig = await prepareFunasrModelConfig({
          bundledConfig: resolvedVendor.funasrConfig,
          modelsRoot: resolvedVendor.funasrModelsRoot,
          destinationRoot: path.join(app.getPath("userData"), "funasr"),
        });
        assertStartupBootstrapActive();
      }
      return resolvedVendor;
    },
  });
  await publishStartupStage("vendorCheckComplete", "installation", {});
  const window = mainWindow;
  if (!window || window.isDestroyed()) {
    throw new Error(
      "The main Workbench window closed before startup completed.",
    );
  }
  const windowRuntime = createWorkbenchWindowRuntime({
    window,
    windowRegistry,
    app,
    dialog,
    shell,
    nativeTheme,
    inlineVisualizations,
    authorizedRendererIpc,
    installDesktopAlerts,
    appIconPath,
    desktopRoot,
    development,
    DEV_ORIGIN,
    packagedAppRoot,
    PRODUCTION_CSP,
    errorLog,
    writeDiagnosticRecord,
    observability,
    nativeFailure,
    nativeBestEffortFailure,
    startupCoordinator,
    startupBootstrapAbortController,
    rendererBusinessReadiness,
    isQuitting: () => quitting,
    invalidateBrowserPartitions: () => qccBrowserPartitions?.invalidate(),
    finishStartupShell: () => {
      startupShellWindow?.finish();
      startupShellWindow = null;
    },
    onClosed: () => {
      rendererStartupReadinessRecovery = null;
      if (mainWindow === window) mainWindow = null;
    },
    onNavigationStarted: (navigationId) => {
      currentRendererNavigationId = navigationId;
    },
    handleDesktopBootstrapFailure,
  });
  rendererStartupReadinessRecovery = windowRuntime.readiness;
  await acquireDesktopHostCapabilities(operationalResources, window);
  assertStartupBootstrapActive();
  await publishStartupStage("rendererLoadStarted", "renderer", {});
  const rendererLoadResult = await startupPipeline.runStep({
    id: "main-window-load",
    phase: "windowBringup",
    dependsOn: ["vendor-check"],
    critical: true,
    timeoutMs: 105_000,
    run: windowRuntime.load,
  });
  assertStartupBootstrapActive();
  startupShellWindow?.finish();
  startupShellWindow = null;
  if (rendererLoadResult.status === "fallback") {
    rendererStartupReadinessRecovery.cancel();
    await windowRuntime.completeFallback();
    return;
  }
  rendererStartupReadinessRecovery.rendererLoaded(rendererLoadResult.attempts);
  if (supportsExternalDesktopModels) {
    void ensureDesktopModelsPrepared().catch((error) => {
      // error-policy: model preparation is optional during startup; meeting start retries it.
      recordElectronBestEffortFailure("desktop-runtime.models.prepare", error);
    });
  }
}

function assertStartupBootstrapActive() {
  if (!startupBootstrapAbortController.signal.aborted) return;
  const error = new Error("Workbench startup was cancelled by the user.");
  error.code = "startup_cancelled";
  throw error;
}

function desktopRuntimePlatform() {
  if (process.platform === "win32" && process.arch === "x64")
    return "windows-x64";
  if (process.platform === "darwin" && process.arch === "arm64")
    return "darwin-arm64";
  throw new Error(
    `Unsupported desktop Runtime platform: ${process.platform}-${process.arch}.`,
  );
}

async function handleDesktopBootstrapFailure(error) {
  startupFailureClosing = true;
  startupShellWindow?.close();
  startupShellWindow = null;
  const cleanupOutcome = await (async () => {
    await shutdownDesktopOperationalGeneration({ reason: "startup-failure" });
  })().then(
    () => ({ ok: true }),
    (cleanupError) => {
      return { ok: false, cleanupError };
    },
  );
  const failure = cleanupOutcome.ok
    ? error
    : new AggregateError(
        [error, cleanupOutcome.cleanupError],
        "Electron bootstrap and operational resource rollback both failed.",
      );
  const diagnostic = failure?.supportCode
    ? createStartupDiagnosticError(failure.message, {
        supportCode: failure.supportCode,
        code: failure.code ?? failure.errno,
      })
    : failure;
  nativeFailure("electron.bootstrap", "electron_bootstrap_failed", diagnostic);
  await earlyFailureGuards.handle(diagnostic, "electronBootstrap");
  await shutdownDesktopProcessResources().catch((shutdownError) => {
    recordElectronBestEffortFailure(
      "startup-failure.process-shutdown",
      shutdownError,
    );
  });
  finalQuitAllowed = true;
  app.quit();
}

void bootstrapDesktop()
  .catch((error) => {
    if (error?.code === "startup_cancelled") return;
    return handleDesktopBootstrapFailure(error);
  })
  .finally(() => postReady.settleBootstrap());

app.on("window-all-closed", () => {
  if (startupFailureClosing) return;
  if (desktopInstallLifecycle.isInstalling()) {
    lastWindowCloseRequested = true;
    return;
  }
  app.quit();
});
