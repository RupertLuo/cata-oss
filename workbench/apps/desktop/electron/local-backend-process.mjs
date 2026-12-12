import { EventEmitter } from "node:events";
import path from "node:path";
import { spawn } from "node:child_process";

import { createLocalBackendBroker } from "./local-backend-broker.mjs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";
import { repairStaleRolloutPaths } from "./migration/rollout-path-repair.mjs";
import { createProcessTreeLauncher } from "./process-ownership/process-tree-owner.mjs";

import {
  validateResolvedVendorForSpawn,
  isWindowsDesktop,
  windowsProcessPath,
  buildServeArguments,
  resolveSelectedChannelServerUrl,
  resolveSelectedChannelRssServerUrl,
  buildLocalBackendEnvironment,
} from "./local-backend-launch-config.mjs";
import {
  usesProductionDataLayout,
  transferStationDataRoot,
  isolatedCodexHome,
  conversationWorkspaceRoot,
  pptProDataRoot,
} from "./local-backend-data-paths.mjs";
import {
  createDeferredDiagnosticDelivery,
  mergeDiagnosticLoss,
  emitStartupStage,
  openLocalBackendLog,
  captureStartupStderr,
  emitStartupProgress,
  createLocalBackendStartupFailure,
  redactLocalBackendStartupMessage,
} from "./local-backend-diagnostics.mjs";

// Preserve the process module API while helpers stay independent of lifecycle ownership.
export {
  validateResolvedVendorForSpawn,
  windowsProcessPath,
  buildServeArguments,
  resolveSelectedChannelServerUrl,
  resolveSelectedChannelRssServerUrl,
  buildLocalBackendEnvironment,
} from "./local-backend-launch-config.mjs";
export {
  LOCAL_STORE_RECOVERY_DOMAINS,
  localStoreRecoveryDomain,
  usesProductionDataLayout,
  transferStationDataRoot,
  isolatedCodexHome,
  conversationWorkspaceRoot,
  pptProDataRoot,
  describeLocalStoreRecovery,
} from "./local-backend-data-paths.mjs";
export {
  createDeferredDiagnosticDelivery,
  mergeDiagnosticLoss,
  emitStartupStage,
  openLocalBackendLog,
  emitStartupProgress,
  createLocalBackendStartupFailure,
  redactLocalBackendStartupMessage,
} from "./local-backend-diagnostics.mjs";

// The Windows sandbox can legitimately consume its full 120-second startup
// budget. Keep the desktop-host deadline outside that boundary so it can
// receive and report the sandbox's terminal result instead of racing it.
const START_TIMEOUT_MS = 150_000;
const SHUTDOWN_TIMEOUT_MS = 12_000;
const STARTUP_ROLLOUT_REPAIR_LIMIT = 250;

let ownedLocalBackend = null;
let startAttempt = null;
let shutdownPromise = null;
let nextLocalBackendGeneration = 0;

// The Local Backend serves its local API over stdin/stdout and the Desktop Host brokers
// it to the renderer over IPC (no loopback HTTP+WS) — this is what makes
// turn-completion delivery durable. TCP survives only as a Rust test harness.
// Stable across Local Backend restarts: the current broker feeds this emitter; the Desktop Host
// process subscribes once and forwards events to renderer webContents.
const localBackendEvents = new EventEmitter();
localBackendEvents.setMaxListeners(0);
let localBackendBroker = null;

export function repairRolloutPathsBeforeLocalBackendSpawn(
  codexHome,
  { repair = repairStaleRolloutPaths } = {},
) {
  try {
    return repair(codexHome, { maxCandidates: STARTUP_ROLLOUT_REPAIR_LIMIT });
  } catch (error) {
    // error-policy: best-effort stale rollout repair cannot prevent Local Backend startup
    recordElectronBestEffortFailure("local-backend.rollout-path-repair", error);
    return null;
  }
}
let completedBackendDiagnosticLoss = {
  accepted: 0,
  forwarded: 0,
  persisted: null,
  dropped: 0,
  rejected: 0,
  completeness: "exact",
};
let hasCompletedBackendDiagnosticLoss = false;

export function localBackendRequest(descriptor) {
  if (!localBackendBroker) {
    return Promise.reject(
      new Error("Local Backend stdio transport is not active."),
    );
  }
  return localBackendBroker.request(descriptor);
}

export function localBackendDesktopRequest(descriptor) {
  if (!localBackendBroker) {
    return Promise.reject(
      new Error("Local Backend stdio transport is not active."),
    );
  }
  return localBackendBroker.desktopRequest(descriptor);
}

export function localBackendRendererRequest(descriptor) {
  if (!localBackendBroker) {
    return Promise.reject(
      new Error("Local Backend stdio transport is not active."),
    );
  }
  return localBackendBroker.rendererRequest(descriptor);
}

export function localBackendSubscribe(after) {
  if (!localBackendBroker) {
    return Promise.reject(
      new Error("Local Backend stdio transport is not active."),
    );
  }
  return localBackendBroker.subscribe(after);
}

export async function localBackendDiagnosticExportBarrier() {
  const owner = ownedLocalBackend;
  if (owner?.state !== "running" || owner.broker !== localBackendBroker) {
    throw new Error("Local Backend diagnostic export is unavailable.");
  }
  const frame = await owner.broker.diagnosticExport();
  const generationCurrent =
    ownedLocalBackend === owner
    && owner.state === "running"
    && owner.bootstrap?.serviceInstanceId === frame.serviceInstanceId;
  if (!generationCurrent) {
    return { ...frame, generationCurrent: false };
  }
  return { ...frame, generationCurrent: true };
}

export function localBackendMockProductAccountControl(state) {
  if (
    !localBackendBroker
    || ownedLocalBackend?.productAccountAuthority !== "mock"
  ) {
    return Promise.reject(
      new Error("Mock Product Account control is unavailable."),
    );
  }
  return localBackendBroker.mockProductAccountControl(state);
}

export function currentLocalBackendBootstrap() {
  return ownedLocalBackend?.bootstrap ?? null;
}

export function activateLocalBackendDiagnostics() {
  const localBackend = ownedLocalBackend;
  return localBackend?.diagnosticDelivery.activate() ?? false;
}

export function localBackendDiagnosticLossSnapshot() {
  const active = ownedLocalBackend?.diagnosticDelivery.lossSnapshot() ?? null;
  if (active === null && !hasCompletedBackendDiagnosticLoss)
    return {
      accepted: 0,
      forwarded: 0,
      persisted: null,
      dropped: 0,
      rejected: 0,
      completeness: "unavailable",
    };
  return mergeDiagnosticLoss(completedBackendDiagnosticLoss, active);
}

export function rendererLocalBackendBootstrap(frame) {
  return {
    apiVersion: frame.apiVersion,
    // Sentinel: stdio has no loopback endpoint. The renderer's fetch/ws
    // shims parse only the path; the main broker owns and injects the token.
    address: "stdio.invalid:0",
    serviceInstanceId: frame.serviceInstanceId,
    transport: "stdio",
  };
}

export function onLocalBackendEvent(listener) {
  localBackendEvents.on("event", listener);
  return () => localBackendEvents.off("event", listener);
}

export function onLocalBackendLifecycle(listener) {
  localBackendEvents.on("lifecycle", listener);
  return () => localBackendEvents.off("lifecycle", listener);
}

export function launchLocalBackendProcess({
  appLocalDataDir,
  browserTool,
  desktopExecutable,
  vendor,
  development,
  desktopVersion,
  desktopPlatform,
  productAccountAuthority = "live",
  localStoreRecoveryApproval = null,
  onDiagnostic,
  onLifecycleTerminal,
  onStage,
  onProgress,
  spawnProcess = spawn,
  processTreeLauncher = null,
  terminateChild = terminateLocalBackendChild,
}) {
  if (shutdownPromise) {
    return Promise.reject(
      new Error("Local Backend shutdown is still in progress."),
    );
  }
  if (startAttempt) return startAttempt.promise;
  if (ownedLocalBackend?.state === "running")
    return Promise.resolve(ownedLocalBackend.bootstrap);
  if (ownedLocalBackend) {
    return Promise.reject(
      new Error(
        "Previous Local Backend process ownership has not been reaped.",
      ),
    );
  }
  let publishOwner;
  let cancelStartup;
  const ownerReady = new Promise((resolve) => {
    publishOwner = resolve;
  });
  const startupCancelled = new Promise((resolve) => {
    cancelStartup = resolve;
  });
  const attempt = {
    cancelStartup,
    generation: ++nextLocalBackendGeneration,
    owner: null,
    ownerReady,
    promise: null,
    publishOwner,
    shutdownDeadline: null,
    shutdownRequested: false,
    startupCancelled,
  };
  attempt.promise = launchLocalBackend(
    appLocalDataDir,
    browserTool,
    desktopExecutable,
    vendor,
    development,
    desktopVersion,
    desktopPlatform,
    development ? productAccountAuthority : null,
    localStoreRecoveryApproval,
    onDiagnostic,
    onLifecycleTerminal,
    onStage,
    onProgress,
    attempt,
    spawnProcess,
    processTreeLauncher,
    terminateChild,
  ).finally(() => {
    attempt.publishOwner(null);
    if (startAttempt === attempt) startAttempt = null;
  });
  startAttempt = attempt;
  return attempt.promise;
}

export function shutdownLocalBackendProcess({
  requireGraceful = false,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
} = {}) {
  if (!shutdownPromise) {
    const operation = stopOwnedLocalBackend(timeoutMs);
    let tracked;
    tracked = operation.finally(() => {
      if (shutdownPromise === tracked) shutdownPromise = null;
    });
    shutdownPromise = tracked;
  }
  return shutdownPromise.then((forced) => {
    if (requireGraceful && forced) {
      throw new Error(
        "Local Backend required a forced stop during update shutdown.",
      );
    }
  });
}

async function stopOwnedLocalBackend(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const pendingStart = startAttempt;
  let localBackend = ownedLocalBackend;
  if (pendingStart) {
    pendingStart.shutdownRequested = true;
    pendingStart.shutdownDeadline = deadline;
    pendingStart.cancelStartup();
    localBackend = pendingStart.owner;
    if (!localBackend) {
      const publication = await waitForLocalBackendOwner(
        pendingStart.ownerReady,
        timeoutMs,
      );
      if (publication.timedOut) {
        throw new Error(
          "Local Backend startup ownership did not settle within the shutdown timeout.",
        );
      }
      localBackend = publication.owner;
    }
  }
  if (!localBackend) return false;
  if (!localBackend.shutdownRequested) {
    localBackend.shutdownRequested = true;
    localBackend.state = "stopping";
    localBackend.stopping = true;
    closeLocalBackendAdmission(localBackend);
    localBackendEvents.emit("lifecycle", { kind: "stopping" });
  }
  const remainingMs = Math.max(0, deadline - Date.now());
  return reapLocalBackendOwnership(localBackend, { timeoutMs: remainingMs });
}

async function waitForLocalBackendOwner(ownerReady, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      ownerReady.then((owner) => ({ owner, timedOut: false })),
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ owner: null, timedOut: true }),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function waitForLocalBackendStartupStep(attempt, operation) {
  return Promise.race([
    operation,
    attempt.startupCancelled.then(() => {
      throw new Error("Local Backend startup was cancelled by Host shutdown.");
    }),
  ]);
}

function reapLocalBackendOwnership(
  localBackend,
  { timeoutMs = SHUTDOWN_TIMEOUT_MS } = {},
) {
  if (localBackend.reapPromise) return localBackend.reapPromise;
  if (localBackend.ownershipFinished) return Promise.resolve(false);
  let tracked;
  tracked = localBackend
    .terminateChild(localBackend.child, {
      processTreeLauncher: localBackend.processTreeLauncher,
      timeoutMs,
    })
    .then(
      async (forced) => {
        if (ownedLocalBackend === localBackend) {
          await finishLocalBackendOwnership(localBackend);
          if (
            localBackend.unexpectedExitPublished
            && !localBackend.shutdownRequested
          ) {
            localBackendEvents.emit("lifecycle", {
              kind: "unexpectedExitReaped",
            });
          }
          if (forced)
            localBackendEvents.emit("lifecycle", { kind: "forceStopped" });
          if (
            localBackend.shutdownRequested
            && !localBackend.unexpectedExitPublished
          ) {
            localBackendEvents.emit("lifecycle", { kind: "stopped" });
          }
        }
        return forced;
      },
      (error) => {
        localBackend.state = "reapFailed";
        localBackend.stopping = false;
        localBackend.stopError = error;
        throw error;
      },
    )
    .finally(() => {
      if (localBackend.reapPromise === tracked) localBackend.reapPromise = null;
    });
  localBackend.reapPromise = tracked;
  return tracked;
}

export async function terminateLocalBackendChild(
  child,
  { processTreeLauncher, timeoutMs = SHUTDOWN_TIMEOUT_MS } = {},
) {
  if (
    !processTreeLauncher
    || typeof processTreeLauncher.stopOwnedTree !== "function"
  ) {
    throw new Error(
      "Local Backend is missing its process-tree launcher owner.",
    );
  }
  return processTreeLauncher.stopOwnedTree(child, {
    requestGraceful: (owner) => owner.stdin.end(),
    timeoutMs,
  });
}

async function launchLocalBackend(
  appLocalDataDir,
  browserTool,
  desktopExecutable,
  vendor,
  development,
  desktopVersion,
  desktopPlatform,
  productAccountAuthority,
  localStoreRecoveryApproval,
  onDiagnostic,
  onLifecycleTerminal,
  onStage,
  onProgress,
  attempt,
  spawnProcess,
  injectedProcessTreeLauncher,
  terminateChild,
) {
  const generation = attempt.generation;
  validateResolvedVendorForSpawn(vendor, { desktopPlatform });
  const localBackendExecutable = vendor.localBackendExecutable;
  const agentRuntime = vendor.agentRuntime;
  const providerCatalog = vendor.providerCatalog;
  const privateSkills = vendor.privateSkillsRelease;
  const codexHome = await isolatedCodexHome(
    appLocalDataDir,
    vendor.runtimeContentId,
    development,
  );
  const settingsFile = path.join(appLocalDataDir, "settings-v1.json");
  const selectedChannelDir = usesProductionDataLayout(development)
    ? path.join(appLocalDataDir, "selected-channel")
    : path.join(codexHome, "selected-channel");
  const workspaceRoot = await conversationWorkspaceRoot(
    appLocalDataDir,
    vendor.runtimeContentId,
    development,
  );
  const pptProRoot = await pptProDataRoot(
    appLocalDataDir,
    vendor.runtimeContentId,
    development,
  );
  const selectedChannelServerUrl = resolveSelectedChannelServerUrl(
    process.env.CATALYST_SELECTED_CHANNEL_SERVER_URL,
  );
  const selectedChannelRssServerUrl = resolveSelectedChannelRssServerUrl(
    process.env.CATALYST_SELECTED_CHANNEL_RSS_SERVER_URL,
  );
  const researchRepositoryDir = path.join(
    usesProductionDataLayout(development) ? appLocalDataDir : codexHome,
    "research-repository",
  );
  const transferStationDir = transferStationDataRoot(
    appLocalDataDir,
    codexHome,
    development,
  );
  const pythonBin = path.dirname(vendor.pythonExecutable);
  const pandocBin = vendor.pandocExecutable
    ? path.dirname(vendor.pandocExecutable)
    : null;
  const powershellBin = vendor.powershellExecutable
    ? path.dirname(vendor.powershellExecutable)
    : null;
  const env = buildLocalBackendEnvironment({
    browserTool,
    codexHome,
    desktopExecutable,
    pythonBin,
    pythonPath: vendor.pythonExecutable,
    fileTools: vendor.fileTools ?? null,
    pandocBin,
    pandocPath: vendor.pandocExecutable,
    powershellBin,
    powershellProfile: vendor.powershellProfile,
    nodePath: desktopExecutable ?? process.execPath,
    development,
    funasrBinary: vendor.funasrBinary,
    funasrConfig: vendor.funasrConfig,
    desktopVersion,
    desktopPlatform,
    localStoreRecoveryApproval,
  });
  const rendererOrigin = development
    ? (process.env.CATALYST_DEV_ORIGIN ?? "http://127.0.0.1:1420")
    : "null";

  if (attempt.shutdownRequested) {
    throw new Error(
      "Local Backend startup was cancelled by Host shutdown before process spawn.",
    );
  }
  await waitForLocalBackendStartupStep(
    attempt,
    emitStartupStage(onStage, "coreSpawnRequested"),
  );
  if (attempt.shutdownRequested) {
    throw new Error(
      "Local Backend startup was cancelled by Host shutdown before process spawn.",
    );
  }
  const windowsDesktop = isWindowsDesktop(vendor, desktopPlatform);
  const processPlatform = windowsDesktop ? "win32" : process.platform;
  const serveArguments = buildServeArguments({
    agentRuntime: windowsProcessPath(agentRuntime, processPlatform),
    providerCatalog: windowsProcessPath(providerCatalog, processPlatform),
    privateSkills: windowsProcessPath(privateSkills, processPlatform),
    processSupervisorExecutable: windowsProcessPath(
      vendor.processSupervisorExecutable,
      processPlatform,
    ),
    runtimeInHostProcessGroup: !windowsDesktop,
    rendererOrigin,
    selectedChannelDir,
    conversationWorkspaceRoot: workspaceRoot,
    pptProDir: pptProRoot,
    selectedChannelServerUrl,
    selectedChannelRssServerUrl,
    researchRepositoryDir,
    transferStationDir,
    settingsFile,
    productAccountAuthority,
  });
  const spawnOptions = {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  };
  const processTreeLauncher =
    injectedProcessTreeLauncher
    ?? createProcessTreeLauncher({
      platform: processPlatform,
      spawnProcess,
    });
  repairRolloutPathsBeforeLocalBackendSpawn(codexHome);
  const child = processTreeLauncher.spawnOwnedProcess({
    supervisorExecutable: windowsProcessPath(
      vendor.processSupervisorExecutable,
      "win32",
    ),
    targetExecutable: windowsProcessPath(
      localBackendExecutable,
      processPlatform,
    ),
    targetArgs: serveArguments,
    ...spawnOptions,
  });
  const startupStderr = captureStartupStderr(child.stderr);
  const localBackendLog = openLocalBackendLog(appLocalDataDir);

  let broker = null;
  const diagnosticDelivery = createDeferredDiagnosticDelivery(onDiagnostic);
  const ownership = {
    child,
    bootstrap: null,
    broker: null,
    diagnosticDelivery,
    log: localBackendLog,
    productAccountAuthority,
    generation,
    processTreeLauncher,
    state: "starting",
    stopping: false,
    shutdownRequested: false,
    unexpectedExitPublished: false,
    admissionClosed: false,
    disposedBroker: null,
    ownershipFinished: false,
    stopError: null,
    reapPromise: null,
    terminateChild,
  };
  ownedLocalBackend = ownership;
  attempt.owner = ownership;
  attempt.publishOwner(ownership);
  child.once("exit", (code, signal) => {
    if (ownedLocalBackend !== ownership) return;
    const unexpected = ownership.state === "running";
    if (unexpected) {
      ownership.state = "exited";
      ownership.unexpectedExitPublished = true;
      localBackendLog.write(
        `Local Backend exited unexpectedly (code=${code} signal=${signal})`,
      );
      closeLocalBackendAdmission(ownership);
      localBackendEvents.emit("lifecycle", { kind: "exited" });
      console.error(
        `[catalyst-core] exited unexpectedly (code=${code} signal=${signal})`,
      );
    }
    // error-policy: best-effort reap diagnostics cannot replace retained reap-failed ownership and retry gating
    void reapLocalBackendOwnership(ownership).catch((error) => {
      recordElectronBestEffortFailure("core.process-tree.reap", error);
    });
  });
  try {
    if (attempt.shutdownRequested) {
      ownership.shutdownRequested = true;
      ownership.state = "stopping";
      ownership.stopping = true;
      closeLocalBackendAdmission(ownership);
      localBackendEvents.emit("lifecycle", { kind: "stopping" });
      throw new Error(
        "Local Backend startup was cancelled by Host shutdown after process spawn.",
      );
    }
    await waitForLocalBackendStartupStep(
      attempt,
      emitStartupStage(
        onStage,
        "coreProcessStarted",
        child.pid ? { pid: String(child.pid) } : {},
      ),
    );
    if (attempt.shutdownRequested) {
      ownership.shutdownRequested = true;
      ownership.state = "stopping";
      ownership.stopping = true;
      closeLocalBackendAdmission(ownership);
      localBackendEvents.emit("lifecycle", { kind: "stopping" });
      throw new Error(
        "Local Backend startup was cancelled by Host shutdown after process spawn.",
      );
    }
    broker = createLocalBackendBroker(child, {
      rendererOrigin,
      onDiagnostic: (frame) => {
        diagnosticDelivery.accept(frame);
      },
      onEvent: (payload) => {
        if (
          localBackendBroker !== broker
          || ownedLocalBackend?.broker !== broker
        )
          return;
        if (
          payload?.kind === "event"
          && payload.event?.serviceInstanceId
            !== ownedLocalBackend.bootstrap.serviceInstanceId
        )
          return;
        localBackendEvents.emit("event", payload);
      },
      onLifecycleTerminal,
      onStartup: (payload) => emitStartupProgress(onProgress, payload),
    });
    ownership.broker = broker;
    if (ownership.admissionClosed) closeLocalBackendAdmission(ownership);
    await waitForLocalBackendStartupStep(
      attempt,
      processTreeLauncher.waitForOwnedProcessReady(child),
    );
    const frame = await waitForLocalBackendStartupStep(
      attempt,
      broker.bootstrapReady(START_TIMEOUT_MS),
    );
    await waitForLocalBackendStartupStep(
      attempt,
      emitStartupStage(onStage, "coreTransportReady"),
    );
    if (
      ownedLocalBackend !== ownership
      || ownership.ownershipFinished
      || hasExited(child)
    ) {
      throw new Error("Local Backend exited before ownership publication.");
    }
    const bootstrap = rendererLocalBackendBootstrap(frame);
    ownership.bootstrap = bootstrap;
    ownership.state = "running";
    localBackendBroker = broker;
    startupStderr.discard();
    // Both, not either: a development run wants it on the console it is already watching, and a
    // packaged run has no console at all — which is why every diagnostic the Local Backend printed about a
    // refused command used to be thrown away.
    child.stderr.on("data", (chunk) => {
      localBackendLog.write(chunk);
      if (development) {
        const message = redactLocalBackendStartupMessage(String(chunk).trim());
        if (message) console.error(`[catalyst-core] ${message}`);
      }
    });
    localBackendEvents.emit("lifecycle", { kind: "started" });
    return bootstrap;
  } catch (error) {
    ownership.state = "startupFailed";
    closeLocalBackendAdmission(ownership);
    const startupDiagnostic = startupStderr.report(localBackendLog);
    const rollbackOutcome = await (async () => {
      const timeoutMs =
        attempt.shutdownDeadline === null
          ? SHUTDOWN_TIMEOUT_MS
          : Math.max(0, attempt.shutdownDeadline - Date.now());
      await reapLocalBackendOwnership(ownership, { timeoutMs });
    })().then(
      () => ({ ok: true }),
      (error) => {
        return { ok: false, error };
      },
    );
    if (!rollbackOutcome.ok) {
      throw createLocalBackendStartupFailure(
        new AggregateError(
          [error, rollbackOutcome.error],
          "Local Backend startup failed and its owned process tree could not be reaped.",
        ),
        startupDiagnostic,
      );
    }
    throw createLocalBackendStartupFailure(error, startupDiagnostic);
  }
}

function closeLocalBackendAdmission(localBackend) {
  localBackend.admissionClosed = true;
  if (localBackendBroker === localBackend.broker) localBackendBroker = null;
  if (
    localBackend.broker
    && localBackend.disposedBroker !== localBackend.broker
  ) {
    localBackend.disposedBroker = localBackend.broker;
    localBackend.broker.dispose();
  }
}

async function finishLocalBackendOwnership(localBackend) {
  if (localBackend.ownershipFinished) return;
  completedBackendDiagnosticLoss = mergeDiagnosticLoss(
    completedBackendDiagnosticLoss,
    localBackend.diagnosticDelivery.lossSnapshot(),
  );
  hasCompletedBackendDiagnosticLoss = true;
  localBackend.ownershipFinished = true;
  closeLocalBackendAdmission(localBackend);
  await localBackend.log.close();
  if (ownedLocalBackend === localBackend) ownedLocalBackend = null;
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode != null;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
