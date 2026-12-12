// Boundary: native-confirmed, single-domain store recovery under the install lifecycle gate.
import { confirmLocalStoreRecovery } from "./local-store-recovery.mjs";
import { describeLocalStoreRecovery } from "./local-backend-process.mjs";
import {
  reloadLiveCapabilityWindows,
  WINDOW_CAPABILITIES,
} from "./window-capability-registry.mjs";
export function registerDataRecoveryIpc({
  ipcMain,
  app,
  dialog,
  shell,
  getMainWindow,
  getVendor,
  development,
  requireDesktopOperationalWork,
  desktopInstallLifecycle,
  shutdownLocalBackendProcess,
  startLocalBackend,
  windowRegistry,
  nativeFailure,
}) {
  ipcMain.handle("data-recovery:recover", (event, request) => {
    requireDesktopOperationalWork("data-recovery:recover");
    return desktopInstallLifecycle.run("data-recovery:recover", async () => {
      const domain = request?.domain;
      let decision;
      try {
        decision = await confirmLocalStoreRecovery({
          dialog,
          parentWindow: getMainWindow(),
          shell,
          domain,
          describe: (recoveryDomain) =>
            describeLocalStoreRecovery({
              appLocalDataDir: app.getPath("userData"),
              vendor: getVendor(),
              development,
              domain: recoveryDomain,
            }),
        });
      } catch (error) {
        return {
          status: "failed",
          ...nativeFailure(
            "data-recovery.describe",
            "data_recovery_invalid",
            error,
          ),
        };
      }
      if (decision.status === "failed") {
        return {
          status: "failed",
          code: decision.code,
          message: decision.message,
        };
      }
      if (decision.status !== "confirmed") return { status: "cancelled" };
      try {
        await shutdownLocalBackendProcess();
        await startLocalBackend({ localStoreRecoveryApproval: domain });
        reloadLiveCapabilityWindows({
          registry: windowRegistry,
          capability: WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT,
          reloadWindow: (window) => window.webContents.reload(),
        });
        return {
          status: "ok",
          domain,
          quarantineRoot: decision.description.quarantineRoot,
        };
      } catch (error) {
        return {
          status: "failed",
          ...nativeFailure(
            "data-recovery.recover",
            "data_recovery_failed",
            error,
          ),
        };
      }
    });
  });
}
