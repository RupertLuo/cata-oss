// Core regression: root dependency assembly, pre-ready data-root guards and live owner callbacks.
// Fixture owner: this file reads repository source without mutation; each case gets its own normalized
// source string. Direct lifecycle tests own execution, cancellation, recovery and resource cleanup.
// Trigger: Main dependency assembly, root guards or startup wiring changes.
// Minimum entry: node --test apps/desktop/electron/main-startup-order.test.mjs
import assert from "node:assert/strict";
import { readFile as readUtf8File } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("Node TLS trust initializes before startup and reports only a fixed failure", async () => {
  const source = await readUtf8File(new URL("./main.mjs", import.meta.url), "utf8");
  const start = source.indexOf("if (!initializeNodeTlsTrust()) {");
  const end = source.indexOf("const earlyFailureGuards =", start);
  assert.ok(start >= 0, "Main must initialize Node trust");
  assert.ok(end > start, "trust must precede asynchronous startup work");
  for (const boundary of [
    "await resolveDataRootInWorker(",
    "desktopUpdates = createDesktopUpdateInitialization({",
    "new FaynoClient({",
    "void bootstrapDesktop()",
  ]) {
    assert.ok(source.indexOf(boundary) > end, boundary);
  }
  const initialization = source.slice(start, end);
  for (const success of [true, false]) {
    const records = [];
    runInNewContext(initialization, {
      initializeNodeTlsTrust: () => success,
      recordElectronBestEffortFailure: (operation, error) => {
        records.push({ operation, message: error.message });
      },
    });
    assert.deepEqual(records, success ? [] : [{
      operation: "node-tls.system-ca.initialize",
      message: "System CA initialization failed; existing default CAs remain in use.",
    }]);
  }
});

// Proves Main composition and guards from repository source, with no runtime fixture.
// Runtime ordering belongs to the direct lifecycle tests; this does not launch Electron.
// Normalize whitespace so formatting alone does not change these source contracts.
async function readFile(...args) {
  return (await readUtf8File(...args)).replace(/\s+/gu, " ");
}

test("composes deferred updates with authorized IPC and Host shutdown/recovery", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /desktopUpdates = createDesktopUpdateInitialization\(\{/u);
  assert.match(source, /startPolling: startDesktopUpdatePolling/u);
  assert.match(source, /loadConfig: \(\) => loadUpdateStartupConfig\(/u);
  assert.match(source, /createCoordinator: \(\{ deviceId, preferencesStore \}\) => createDesktopUpdaterCoordinator\(/u);
  assert.match(source, /registerDesktopUpdateIpc\(\{[^]*coordinator: desktopUpdates.ready, authorize: requireAuthorizedRenderer/u);
  assert.match(source, /stopPolling: \(\) => desktopUpdates\?\.stopPolling\(\)/u);
  assert.match(source, /await attempt\(\(\) => desktopUpdates\?\.close\(\)\)/u);
  assert.match(source, /desktopUpdates.startPolling\(\); observability.recordLifecycle\("updateRecovery", "recovered"\)/u);
  assert.match(source, /const postReady = createDesktopPostReady\(\{[^]*isClosing: \(\) => quitting \|\| startupFailureClosing,[^]*startUpdates: \(\) => desktopUpdates\?\.begin\(\)/u);
  assert.match(source, /onComplete: \(\) => \{[^]*void postReady.schedule\(\);/u);
  assert.match(source, /void bootstrapDesktop\(\)[^]*\.finally\(\(\) => postReady.settleBootstrap\(\)\)/u);
});

test("initializes optional Cata Office only from bounded post-ready work", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  const capabilityBody = source.slice(
    source.indexOf("async function acquireDesktopHostCapabilities(resources, window)"),
    source.indexOf("async function publishStartupStage("),
  );
  assert.match(source, /currentResources: desktopOperationalLifecycle.current/u);
  assert.match(source, /beginCataOfficeEditorPostReady = cataOfficeInitialization.begin/u);
  assert.doesNotMatch(capabilityBody, /resolveCataOfficeEditorLayout/u);
  assert.doesNotMatch(capabilityBody, /loadCataOfficeEditors/u);
  assert.match(source, /startOffice: \(\) => beginCataOfficeEditorPostReady\(\)/u);
});

// Pre-ready data-root selection still lives in main.mjs and cannot import Electron
// in a Node fixture. These are static root constraints, not relocation execution proof.
test("scopes pre-ready ownership and relocation to the resolved data root", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  const statements = [
    "const startupStages = createStartupStageClient();",
    "dataRootResolution = await resolveDataRootInWorker({",
    'app.setPath("userData", dataRootResolution.root);',
    "const hasInstanceLock = app.requestSingleInstanceLock();",
    "await inspectDataRootRelocationInWorker(",
    'app.setPath("userData", relocationBootstrapRoot);',
    "await app.whenReady()",
    "startupShellWindow = createStartupShellWindow({",
    "await startupShellWindow.ready",
    'await publishStartupStage("electronReady", "electronShell",',
    "processDataRootRelocationInWorker({",
    "activateRelocatedDataRoot(",
    "await relaunchWithoutInheritedStartupChannel({ completeLauncher: true });",
    "await new Promise(() => {});",
    "observabilityStore = openObservabilityStore(",
  ];
  let previous = -1;
  for (const statement of statements) {
    const position = source.indexOf(statement, previous + 1);
    assert.ok(position > previous, `missing root statement after prior boundary: ${statement}`);
    previous = position;
  }
  assert.match(source, /hasInstanceLock && dataRootResolution\.source !== "env"/u);
  assert.match(source, /nextStartDataRootRelocationRecord\?\.status === "pending"[^]*nextStartDataRootRelocationRecord\?\.status === "succeeded"[^]*mkdtempSync[^]*registerRelocationBootstrapProfileCleanup\(relocationBootstrapRoot[^]*app\.setPath\("userData", relocationBootstrapRoot\)/u);
  assert.match(source, /async function relaunchWithoutInheritedStartupChannel[^]*await startupStages\.publish\("startupCompleted", "electronShell", \{\}\);[^]*await startupStages\.close\(\);[^]*delete process\.env\.CATALYST_STARTUP_SESSION_ID;[^]*delete process\.env\.CATALYST_STAGE_PIPE;[^]*app\.relaunch\(\);/u);
});

// diagnostics-ipc.test.mjs exercises collection cuts, release order, coalescing
// and failure unions; this root retains the live providers and Runtime callback.
test("connects diagnostics to current host state and accepted Runtime final frames", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /registerDiagnosticsIpc\(\{ ipcMain, app, dialog, errorLog, observability, clipboard,/u);
  assert.match(source, /registerDiagnosticsIpc\(\{[^]*getObservabilityStore: \(\) => observabilityStore, getRendererNavigationId: \(\) => currentRendererNavigationId, getVendor: \(\) => electronVendor, mainWindow: \(\) => mainWindow,/u);
  assert.match(source, /rendererIpcAuthorized, runHostFileWriter, preStoreObservabilityLoss, localBackendDiagnosticLossSnapshot, localBackendDiagnosticExportBarrier, workbenchBuildProvenance,/u);
  assert.match(source, /accepted && frame\?\.t === "diagnosticExportFinal"[^]*diagnosticsCollection\.runtimeFinalObserved\(frame\.exportId\)/u);
});

test("keeps startup model preparation optional after Renderer load", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  const bootstrap = source.slice(source.indexOf("async function bootstrapDesktop()"), source.indexOf("void bootstrapDesktop()"));
  assert.match(bootstrap, /startupShellWindow = createStartupShellWindow\(\{[^]*mainWindow = startupShellWindow\.window;[^]*await startupShellWindow\.ready[^]*await resolveElectronVendor\(\{/u);
  assert.match(bootstrap, /rendererStartupReadinessRecovery\.rendererLoaded\(rendererLoadResult\.attempts\); if \(supportsExternalDesktopModels\) \{ void ensureDesktopModelsPrepared\(\)/u);
  const backend = source.slice(source.indexOf("async function startLocalBackend("), source.indexOf("} = createLocalBackendStartup({"));
  assert.doesNotMatch(backend, /ensureDesktopModelsRecoveryPrepared/u);
  assert.match(backend, /if \(!electronVendor\)[^]*await launchLocalBackendProcess\(\{/u);
});

test("assigns vendor validation and Renderer load to the bounded startup pipeline", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /id: "vendor-check", phase: "appConfig", dependsOn: \["app-config"\], critical: true, timeoutMs: 60_000, run: async \(\) =>/u);
  assert.match(source, /id: "vendor-check"[^]*await resolveElectronVendor\(\{[^]*await prepareFunasrModelConfig\(\{[^]*await publishStartupStage\("vendorCheckComplete", "installation", \{\}\)/u);
  assert.match(source, /id: "main-window-load", phase: "windowBringup", dependsOn: \["vendor-check"\]/u);
});

test("installs early failure handling before configuration and binds only the resolved store", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /const earlyFailureGuards = installEarlyFailureGuards\(\{[^]*const packagedMetadata = app\.isPackaged[^]*recordStartupFailure = async \(_error, phase\) =>/u);
  assert.doesNotMatch(source, /catalyst-startup-diagnostics/u);
  assert.match(source, /数据目录：\$\{app\.getPath\("userData"\)\}/u);
  assert.match(source, /请先完全退出并重新打开 Cata/u);
  assert.match(source, /如果重启后仍出现此提示，请联系技术支持/u);
  assert.match(source, /buttons: \["退出", "重新启动"\]/u);
  assert.match(source, /结构化诊断：\$\{path\.join\(app\.getPath\("userData"\), "diagnostics", "observability-v1"\)\}/u);
  assert.match(source, /核心服务日志：\$\{path\.join\(app\.getPath\("userData"\), "logs", "catalyst-core\.log"\)\}/u);
  assert.match(source, /if \(!observabilityStore\) return false;[^]*const before = await observabilityStore\.flush\(\);[^]*const after = await observabilityStore\.flush\(\);/u);
});

test("a secondary Electron instance completes its Launcher handshake before exiting", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(
    source,
    /if \(!hasInstanceLock\) \{[^]*await startupStages\.publish\("startupCompleted", "electronShell", \{\}\);[^]*await startupStages\.close\(\);[^]*app\.exit\(0\);/u,
  );
  const lockIndex = source.indexOf(
    "const hasInstanceLock = app.requestSingleInstanceLock();",
  );
  const listenerIndex = source.indexOf('app.on("second-instance", () => {');
  const preflightIndex = source.indexOf(
    "await preflightResolvedDataRootInWorker(dataRootResolution)",
  );
  assert.ok(listenerIndex > lockIndex && listenerIndex < preflightIndex);
  assert.match(
    source,
    /app\.on\("second-instance", \(\) => \{\s+pendingSecondInstanceActivation = true;\s+focusMainWindow\(\);/u,
  );
  assert.doesNotMatch(
    source,
    /CATALYST_ACTIVATION_PIPE|createActivationServer/u,
  );
});

test("composes backend startup recovery without moving launch or IPC authority", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /startWithDataRecovery: startLocalBackendWithDataRecovery, startForRenderer: startLocalBackendForRenderer, \} = createLocalBackendStartup\(\{/u);
  assert.match(source, /start: startLocalBackend, confirmRecovery: \(domain\) => confirmLocalStoreRecovery\(/u);
  assert.match(source, /requestQuit: requestControlledOrdinaryQuit, pipeline: startupPipeline/u);
  assert.match(source, /recoverInitialFailure: \(error\) => localBackendRecovery.recoverInitialFailure\(error\)/u);
  assert.match(source, /getReadiness: \(\) => rendererStartupReadinessRecovery/u);
  assert.match(source, /getInstallRecoveryFailure: \(\) => desktopInstallRecoveryFailure/u);
  assert.match(source, /clearInstallRecoveryFailure: \(\) => \{ desktopInstallRecoveryFailure = null; \}/u);
});

// Navigation/guest cleanup is exercised by workbench-window-runtime.test.mjs;
// bounded readiness and unresponsiveness belong to their direct controller tests.
test("connects window recovery to the current startup and business-readiness owners", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /createWorkbenchWindowRuntime\(\{[^]*authorizedRendererIpc, installDesktopAlerts, appIconPath,/u);
  assert.match(source, /startupCoordinator, startupBootstrapAbortController, rendererBusinessReadiness, isQuitting: \(\) => quitting,/u);
  assert.match(source, /invalidateBrowserPartitions: \(\) => qccBrowserPartitions\?\.invalidate\(\)/u);
  assert.match(source, /onNavigationStarted: \(navigationId\) => \{ currentRendererNavigationId = navigationId; \}, handleDesktopBootstrapFailure,/u);
  assert.match(source, /rendererStartupReadinessRecovery = windowRuntime\.readiness;/u);
  assert.match(source, /run: windowRuntime\.load,/u);
  assert.match(source, /if \(rendererLoadResult\.status === "fallback"\) \{ rendererStartupReadinessRecovery\.cancel\(\); await windowRuntime\.completeFallback\(\); return; \}/u);
  assert.match(source, /rendererStartupReadinessRecovery\.rendererLoaded\(rendererLoadResult\.attempts\)/u);
});

test("keeps bootstrap running when hidden and cancels it only on explicit quit", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(
    source,
    /installCloseToBackground\(mainWindow, \{\s+allowClose: \(\) => startupFailureClosing \|\| finalQuitAllowed \|\| updateHandoffPreparing \|\| quitting,/u,
  );
  assert.match(
    source,
    /prepareQuit: prepareOrdinaryQuit/u,
    "bootstrap cancellation must happen only after dirty-editor close approval",
  );
  assert.match(
    source,
    /void bootstrapDesktop\(\)\s*\.catch\(\(error\) => \{\s+if \(error\?\.code === "startup_cancelled"\) return;/u,
    "a user cancellation must not be reported as a startup crash",
  );

  assert.match(
    source,
    /app\.on\("window-all-closed", \(\) => \{\s+if \(startupFailureClosing\) return;/u,
  );
  assert.match(
    source,
    /async function handleDesktopBootstrapFailure\(error\) \{\s+startupFailureClosing = true;[\s\S]*await shutdownDesktopProcessResources\(\)[\s\S]*finalQuitAllowed = true;\s+app\.quit\(\);/u,
    "programmatic startup failure must finish process cleanup before an unguarded final quit",
  );
});

test("resolves one RunProfile before selecting vendor, renderer, models, and updates", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /const runProfile = resolveElectronRunProfile\(/u);
  assert.match(source, /resolveElectronVendor\(\{\s*runProfile,/u);
  assert.match(source, /runProfile\.rendererSource === "development-server"/u);
  assert.match(source, /packaged: runProfile\.updates === "release"/u);
  assert.match(
    source,
    /createDesktopModelPreparationLifecycle\(\{\s*enabled: supportsExternalDesktopModels/u,
    "the lifecycle must consume the resolved platform capability",
  );
  assert.match(
    source,
    /function desktopModelRuntimeRoot\(\) \{ const platform = desktopRuntimePlatform\(\); return runProfile\.isPackaged \? desktopRuntimeRoot\(app\.getPath\("home"\), platform\) : developmentDesktopRuntimeRoot\(app\.getPath\("home"\), platform\); \}/u,
    "development models must use their separate runtime root, never the packaged cache",
  );
  assert.match(source, /allowDevelopment: runProfile\.mode === "development"/u);
  assert.match(source, /enabled: supportsExternalDesktopModels/u);
  assert.match(source, /modelsRoot: resolvedVendor\.funasrModelsRoot/u);
  assert.doesNotMatch(
    source,
    /const development = !app\.isPackaged \|\| process\.env\.CATALYST_ELECTRON_DEVELOPMENT/u,
  );
});

// local-backend-ipc.test.mjs owns authorization, policy normalization, install
// admission and late readiness behavior. The composition root supplies live state.
test("registers backend IPC with host authority and live lifecycle dependencies", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  const start = source.indexOf("registerLocalBackendIpc({");
  assert.ok(start >= 0);
  const registration = source.slice(start, source.indexOf("});", start) + 3);
  assert.match(registration, /ipcMain, requireAuthorizedRenderer, rendererIpcAuthorized, desktopInstallLifecycle, requireDesktopOperationalWork,/u);
  assert.match(registration, /startLocalBackendForRenderer, startLocalBackend, runManualRecovery: \(task\) => localBackendRecovery\.runManualRecovery\(task\), shutdownLocalBackendProcess, localBackendRendererRequest, localBackendSubscribe,/u);
  assert.match(registration, /invalidateBrowserAuthority: \(\) => qccBrowserPartitions\?\.invalidate\(\)/u);
  assert.match(registration, /ensureDesktopModelsRecoveryPrepared, isDesktopModelPrepared: desktopModelPreparation\.isPrepared,/u);
  assert.match(registration, /isClosing: \(\) => startupBootstrapAbortController\.signal\.aborted \|\| startupFailureClosing \|\| quitting,/u);
  assert.match(registration, /rendererBusinessReadiness, getStartupReadiness: \(\) => rendererStartupReadinessRecovery,/u);
  assert.match(registration, /startupPipeline, publishStartupStage, handleStartupFailure: \(error\) => earlyFailureGuards\.handle\(error, "rendererReady"\)/u);
  assert.match(source, /const hostToolIpc = \{ handle\(channel, handler\) \{ authorizedRendererIpc\.handle\(channel, \(\.\.\.args\) => \{ requireDesktopOperationalWork\(channel\); return desktopInstallLifecycle\.runConcurrent\(/u);
});

// desktop-quit and desktop-operational-lifecycle behavioral tests own consent,
// concurrent cleanup, retained-owner retries and generation rollback.
test("composes ordinary quit with the current editor and Host generation owners", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /createOrdinaryQuitCoordinator\(\{ getEditorHost: cataOfficeInitialization\.current, isHandoffPreparing: \(\) => updateHandoffPreparing, prepareQuit: prepareOrdinaryQuit,/u);
  assert.match(source, /createDesktopOperationalLifecycle\(\{[^]*stopPolling: \(\) => desktopUpdates\?\.stopPolling\(\), shutdownLocalBackendProcess, cancelDesktopModelsPreparation, releaseDesktopRuntimePreparation,/u);
  assert.match(source, /app\.on\("before-quit", \(event\) => \{ if \(finalQuitAllowed\) return; event\.preventDefault\(\);/u);
  const prepareQuit = source.slice(source.indexOf("async function prepareOrdinaryQuit()"), source.indexOf("const beginOrdinaryQuit ="));
  assert.doesNotMatch(prepareQuit, /desktopInstallLifecycle\.beginInstall/u);
  assert.match(prepareQuit, /startupBootstrapAbortController\.abort\(\)/u);
  assert.match(prepareQuit, /shutdownDesktopOperationalGeneration\(\{ reason: "ordinary-quit" \}\)/u);
  assert.match(prepareQuit, /shutdownDesktopProcessResources\(\)/u);
});

test("retains bootstrap failure alongside process rollback failure", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /const failure = cleanupOutcome\.ok \? error : new AggregateError\( \[error, cleanupOutcome\.cleanupError\], "Electron bootstrap and operational resource rollback both failed\."/u);
});

// The install lifecycle tests exercise recovery order with controlled Promises;
// these callbacks remain root-owned bindings to process cleanup and window proof.
test("binds update handoff and recovery to the shared Host generation", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /beforeInstallShutdown: async \(\) => \{ updateHandoffPreparing = true; await desktopInstallLifecycle\.beginInstall\(\);/u);
  assert.match(source, /beforeQuitAndInstall: async \(\) => \{ quitting = true; await shutdownDesktopOperationalGeneration\(\{ backendStopped: true, reason: "update-handoff",/u);
  assert.match(source, /beforeNativeHandoff: async \(\) => \{ await flushDesktopProcessWritersForHandoff\(\); finalQuitAllowed = true;/u);
  assert.match(source, /onNativeHandoffUnknown: \(\) => \{[^]*desktop-update\.handoff-unknown[^]*requestControlledOrdinaryQuit\(\);/u);
  assert.match(source, /recoverDesktopAfterUpdateInstallFailure\(\{ beginRecovery: \(\) => desktopInstallLifecycle\.beginRecovery\(\), clearQuitPreparation: \(\) => \{ desktopInstallLifecycle\.finishRecovery\(\);/u);
  assert.match(source, /prepareRuntime: async \(\) => \{ await acquireDesktopOperationalGeneration\(mainWindow\); void beginCataOfficeEditorPostReady\(\);/u);
  assert.match(source, /const businessReady = rendererBusinessReadiness\.waitForNext\( bootstrap\.serviceInstanceId, \); mainWindow\.webContents\.reload\(\); await businessReady;/u);
  assert.match(source, /rendererBusinessReadiness\.reject\(error\); desktopInstallRecoveryFailure = new AggregateError\( \[\.\.\.failures, error\]/u);
  assert.match(source, /desktopInstallRecoveryFailure = recoveryFailure; \}, startLocalBackend,/u);
});

test("preserves last-window close intent across failed update handoff and recovery", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");

  assert.match(
    source,
    /app\.on\("window-all-closed", \(\) => \{\s+if \(startupFailureClosing\) return;\s+if \(\s*desktopInstallLifecycle\.isInstalling\(\)\) \{\s+lastWindowCloseRequested = true;\s+return;/u,
  );
  assert.match(
    source,
    /function requestControlledOrdinaryQuit\(\) \{\s+updateHandoffPreparing = false;\s+finalQuitAllowed = false;\s+app\.quit\(\);/u,
    "failed native handoff must re-enter the controlled ordinary cleanup path",
  );
  assert.match(
    source,
    /updateRecovery", "failed", "update_recovery_failed",?\s*\);\s+if \(\s*lastWindowCloseRequested \|\| !mainWindow \|\| mainWindow\.isDestroyed\(\)\s*\) \{\s+requestControlledOrdinaryQuit\(\);/u,
    "failed recovery without a Renderer must not leave a frozen headless Host",
  );
});

test("routes ordinary Renderer IPC through the shared authorization facade", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  const directChannels = [
    ...source.matchAll(/ipcMain\.handle\(\s*"([^"]+)"/gu),
  ].map((match) => match[1]);

  assert.deepEqual(directChannels, [
    "app:get-version",
    "desktop-models:status",
  ]);
  assert.match(
    source,
    /ipcMain\.handle\(\s*"desktop-models:status", \(event\) => \{\s+requireAuthorizedRenderer\(event\);\s+return desktopModelPreparation\.current\(\);/u,
    "model status must authorize the sender before projecting preparation state",
  );
  assert.match(source, /registerDataRecoveryIpc\(\{\s*ipcMain: authorizedRendererIpc/u);
  assert.match(
    source,
    /const authorizedRendererIpc = createAuthorizedRendererIpc\(\{\s+ipcMain,\s+authorize: requireAuthorizedRenderer,/u,
  );
  assert.match(
    source,
    /ipcMain\.handle\(\s*"app:get-version", \(event\) => \{\s+requireAuthorizedRenderer\(event\);\s+return app\.getVersion\(\);/u,
  );
  assert.match(source, /ipcMain\.handle\("desktop-models:status", \(event\) => \{\s+requireAuthorizedRenderer\(event\);/u);
  assert.match(source, /registerExternalBrowserIpc\(\{\s*ipcMain: authorizedRendererIpc,/u);
  assert.match(
    source,
    /registerMigrationIpc\(\{\s+ipcMain: \{\s+handle\(channel, handler\) \{\s+authorizedRendererIpc\.handle\(channel,/u,
  );
  assert.match(
    source,
    /authorizedRendererIpc\.handle\("microphone:request-access"/u,
  );
  assert.match(
    source,
    /registerAttachmentIpc\(\{[^}]*ipcMain: authorizedRendererIpc,/su,
  );
  assert.doesNotMatch(source, /authorizedRendererIpc\.handle\("attachment:/u);
  assert.match(
    source,
    /registerNativeFileIpc\(\{[^}]*ipcMain: authorizedRendererIpc,[^}]*requestLocalBackend: localBackendDesktopRequest,/su,
  );
  assert.match(source, /electronVendorProvider: \(\) => electronVendor/u);
  assert.match(
    source,
    /registerProjectWorkspaceIpc\(\{[^}]*ipcMain: authorizedRendererIpc,[^}]*localBackendRequest: localBackendDesktopRequest,\s+maxFilePreviewBytes: MAX_FILE_TRANSFER_BYTES,/su,
  );
  assert.match(source, /downloadsPath: app\.getPath\("downloads"\)/u);
  assert.doesNotMatch(
    source,
    /authorizedRendererIpc\.handle\("dialog:pick-directory"/u,
  );
  assert.doesNotMatch(source, /authorizedRendererIpc\.handle\("project:/u);
  assert.doesNotMatch(source, /authorizedRendererIpc\.handle\("ppt-pro:/u);
  assert.doesNotMatch(source, /authorizedRendererIpc\.handle\("project-file:/u);
  assert.doesNotMatch(
    source,
    /authorizedRendererIpc\.handle\("workspace-file:/u,
  );
  assert.doesNotMatch(source, /office-preview:result|officecli-watch/u);
});
