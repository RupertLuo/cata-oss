// Main-owned Local Backend IPC broker. Keep authorization and request normalization before admission;
// startup, transport, model preparation and the install gate retain their existing owners.
import {
  LocalBackendRequestPolicyError,
  normalizeRendererLocalBackendRequest,
} from "./local-backend-request-policy.mjs";
import { isDesktopUpdateRecoveryRead } from "./desktop-update-recovery-lane.mjs";
import { isProductAccountAuthorityMutation } from "./qcc-browser-partitions.mjs";
import { gateMeetingTranscriptionStart } from "./meeting-model-readiness-gate.mjs";

let cachedSystemPreferences = null;

async function defaultHasOnlineLivePermission() {
  if (process.platform !== "darwin" || !process.versions?.electron) return true;
  if (!cachedSystemPreferences) {
    const electron = await import("electron");
    cachedSystemPreferences = electron.systemPreferences ?? null;
  }
  return cachedSystemPreferences?.getMediaAccessStatus?.("screen") === "granted";
}

export function registerLocalBackendIpc({
  ipcMain,
  requireAuthorizedRenderer,
  rendererIpcAuthorized,
  desktopInstallLifecycle,
  requireDesktopOperationalWork,
  startLocalBackendForRenderer,
  startLocalBackend = startLocalBackendForRenderer,
  runManualRecovery = (task) => task(),
  shutdownLocalBackendProcess,
  localBackendRendererRequest,
  localBackendSubscribe,
  observability,
  nativeBestEffortFailure,
  invalidateBrowserAuthority,
  supportsExternalDesktopModels,
  ensureDesktopModelsRecoveryPrepared,
  isDesktopModelPrepared,
  hasOnlineLivePermission = defaultHasOnlineLivePermission,
  isClosing,
  rendererBusinessReadiness,
  getStartupReadiness,
  startupPipeline,
  publishStartupStage,
  handleStartupFailure,
}) {
  let recovery = null;
  ipcMain.handle("local-backend:recover", (event) => {
    requireAuthorizedRenderer(event);
    requireDesktopOperationalWork("local-backend:recover");
    if (isClosing()) throw new Error("Desktop is closing.");
    if (recovery) return recovery;
    const operation = runManualRecovery(() =>
      desktopInstallLifecycle.run("local-backend:recover", async () => {
        invalidateBrowserAuthority();
        await shutdownLocalBackendProcess();
        requireDesktopOperationalWork("local-backend:recover");
        if (isClosing()) throw new Error("Desktop is closing.");
        if (desktopInstallLifecycle.phase() !== "idle") {
          throw new Error("Local Backend recovery is unavailable during update installation.");
        }
        // A user-requested attempt never invokes startup recovery or reloads the Renderer.
        return startLocalBackend();
      }),
    );
    recovery = operation.finally(() => { recovery = null; });
    return recovery;
  });
  ipcMain.handle("local-backend:start", (event) => {
    requireAuthorizedRenderer(event);
    if (recovery) return recovery;
    if (desktopInstallLifecycle.phase() === "recovering") {
      return desktopInstallLifecycle.runRecovery(
        "local-backend:start",
        startLocalBackendForRenderer,
      );
    }
    return desktopInstallLifecycle.run(
      "local-backend:start",
      startLocalBackendForRenderer,
    );
  });
  ipcMain.handle("local-backend:shutdown", (event) => {
    requireAuthorizedRenderer(event);
    requireDesktopOperationalWork("local-backend:shutdown");
    return desktopInstallLifecycle.run(
      "local-backend:shutdown",
      shutdownLocalBackendProcess,
    );
  });
  ipcMain.handle("local-backend:request", (event, descriptor) => {
    requireAuthorizedRenderer(event);
    let request;
    try {
      request = normalizeRendererLocalBackendRequest(descriptor);
    } catch (error) {
      if (!(error instanceof LocalBackendRequestPolicyError)) throw error;
      nativeBestEffortFailure(
        "localBackend.requestPolicy",
        error.code,
        "The Local Backend request was rejected by Host policy.",
        new Error(error.code),
      );
      return {
        status: error.status,
        headers: [],
        body: new Uint8Array(),
      };
    }
    requireDesktopOperationalWork("local-backend:request");
    if (recovery) throw new Error("Local Backend is being recovered.");
    if (
      desktopInstallLifecycle.phase() === "recovering" &&
      isDesktopUpdateRecoveryRead(request)
    ) {
      return desktopInstallLifecycle.runRecovery(
        "local-backend:recovery-read",
        () =>
          observability.measureLocalApi(request, (operationId) =>
            localBackendRendererRequest({
              ...request,
              diagnosticOperationId: operationId,
            }),
          ),
      );
    }
    return desktopInstallLifecycle.runConcurrent("local-backend:request", () =>
      observability.measureLocalApi(request, (operationId) => {
        if (isProductAccountAuthorityMutation(request))
          invalidateBrowserAuthority();
        return gateMeetingTranscriptionStart(request, {
          enabled: supportsExternalDesktopModels,
          ensurePrepared: ensureDesktopModelsRecoveryPrepared,
          isPrepared: isDesktopModelPrepared,
          hasOnlineLivePermission,
          forward: () =>
            localBackendRendererRequest({
              ...request,
              diagnosticOperationId: operationId,
            }),
        });
      }),
    );
  });
  ipcMain.handle("local-backend:subscribe", (event, after) => {
    requireAuthorizedRenderer(event);
    requireDesktopOperationalWork("local-backend:subscribe");
    if (recovery) throw new Error("Local Backend is being recovered.");
    if (desktopInstallLifecycle.phase() === "recovering") {
      return desktopInstallLifecycle.runRecovery(
        "local-backend:recovery-subscribe",
        () => localBackendSubscribe(after),
      );
    }
    if (desktopInstallLifecycle.phase() !== "idle") {
      return Promise.reject(
        new Error("Event replay is unavailable during update installation."),
      );
    }
    return localBackendSubscribe(after);
  });
  ipcMain.handle("local-backend:business-ready", (event, proof) => {
    if (
      isClosing() ||
      !rendererIpcAuthorized(event) ||
      !rendererBusinessReadiness.accept(proof)
    )
      return false;
    getStartupReadiness()?.businessReady();
    if (startupPipeline.completed("renderer-business-ready")) {
      void publishStartupStage("rendererReady", "renderer", {});
      return true;
    }
    void startupPipeline
      .runStep({
        id: "renderer-business-ready",
        phase: "rendererReady",
        dependsOn: ["local-backend-ready"],
        critical: true,
        timeoutMs: 10_000,
        run: () => publishStartupStage("rendererReady", "renderer", {}),
      })
      .catch((error) => handleStartupFailure(error));
    return true;
  });
}
