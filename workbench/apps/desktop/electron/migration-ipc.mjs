// Boundary: Electron desktop host; IPC surface for the data-root and migration features.
// Registers "data-root:*" and "migration:*" handlers. Live data-root actions only schedule a
// next-process transaction; legacy import mutations remain sequenced around Local Backend shutdown.

import path from "node:path";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

import {
  defaultDataRoot,
  resolveDataRoot,
  isValidDataRoot,
} from "./data-root.mjs";
import {
  archiveTerminalDataRootRelocation,
  createPendingDataRootRelocation,
  readDataRootRelocation,
  retryDataRootRelocation,
} from "./data-root-relocation.mjs";
import { planMigration, runMigration } from "./migration/index.mjs";
import { describeDeletion, deleteLegacyRoot } from "./migration/reclaim.mjs";

// The legacy folder shared by the old IB-Tools build and earlier preview builds.
function legacyCatalystRoot(app) {
  return path.join(app.getPath("appData"), "Catalyst");
}

function migrationDisabledResult() {
  return {
    status: "failed",
    code: "data_migration_disabled",
    message: "Data migration is unavailable for the current data location.",
  };
}

function normalizeRootArg(value, fallback) {
  if (typeof value === "string" && value.trim() && path.isAbsolute(value.trim())) {
    return path.resolve(value.trim());
  }
  return fallback;
}

export function registerMigrationIpc({
  ipcMain,
  app,
  dialog,
  shutdownLocalBackend,
  startLocalBackend,
  reportFailure,
  createPendingRelocation = createPendingDataRootRelocation,
  readRelocation = readDataRootRelocation,
  retryRelocation = retryDataRootRelocation,
  archiveRelocation = archiveTerminalDataRootRelocation,
  resolveRoot = resolveDataRoot,
  startupRelocationStatus = () => null,
  relaunch = () => {
    app.relaunch();
    app.exit(0);
  },
}) {
  const currentRoot = () => app.getPath("userData");
  const relocationSummary = async () => {
    try {
      const record = await readRelocation(defaultDataRoot(app));
      const startup = startupRelocationStatus();
      if (!record) return startup?.status === "blocked"
        ? { status: "blocked", targetRoot: null, failureCode: startup.code ?? null }
        : null;
      if (startup?.status === "blocked") {
        return {
          status: "blocked",
          targetRoot: record.targetRoot,
          failureCode: startup.code ?? null,
        };
      }
      return {
        status: record.status,
        targetRoot: record.targetRoot,
        failureCode: record.failures.at(-1)?.code ?? null,
      };
    } catch (error) {
      // error-policy: best-effort relocation evidence diagnostics accompany a blocked status
      recordElectronBestEffortFailure("data-root.relocation.status", error);
      return { status: "blocked", targetRoot: null, failureCode: "data_root_relocation_control_invalid" };
    }
  };
  const scheduleRelocation = async (sourceRoot, targetRoot) => {
    const existing = await readRelocation(defaultDataRoot(app));
    if (existing?.status === "pending"
      && path.resolve(existing.sourceRoot) === path.resolve(sourceRoot)
      && path.resolve(existing.targetRoot) === path.resolve(targetRoot)) {
      return existing;
    }
    if (existing?.status === "failed") {
      const sameTransaction = path.resolve(existing.sourceRoot) === path.resolve(sourceRoot)
        && path.resolve(existing.targetRoot) === path.resolve(targetRoot);
      if (sameTransaction) {
        return retryRelocation(defaultDataRoot(app), existing.transactionId);
      }
      await archiveRelocation(defaultDataRoot(app), existing.transactionId);
    }
    return createPendingRelocation(defaultDataRoot(app), { sourceRoot, targetRoot });
  };

  // ---- data root ---------------------------------------------------------
  ipcMain.handle("data-root:get", async () => {
    const resolution = resolveRoot(app);
    return {
      root: currentRoot(),
      defaultRoot: defaultDataRoot(app),
      source: resolution.source,
      warning: resolution.warning,
      isCustom: currentRoot() !== defaultDataRoot(app),
      relocation: await relocationSummary(),
    };
  });

  ipcMain.handle("data-root:pick", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  // Validate a user-picked folder before offering it as a target/relocation destination.
  ipcMain.handle("data-root:inspect", (_event, request) => {
    const root = normalizeRootArg(request?.root, null);
    if (!root) return {
      status: "failed",
      code: "data_root_invalid_path",
      message: "The selected data location is invalid.",
    };
    return { status: "ok", root, isExistingDataRoot: isValidDataRoot(root) };
  });

  // A live Chromium process owns profile stores under userData. Only persist an intent here;
  // the next process performs the copy before any Chromium or Local Backend writer starts.
  ipcMain.handle("data-root:set", async (event, request) => {
    if (resolveRoot(app).source === "env") {
      return {
        status: "failed",
        code: "data_root_environment_managed",
        message: "The data location is managed by CATALYST_DATA_ROOT.",
      };
    }
    const target = normalizeRootArg(request?.root, null);
    if (!target) return {
      status: "failed",
      code: "data_root_invalid_path",
      message: "The selected data location is invalid.",
    };
    if (request?.moveData !== true) {
      return {
        status: "failed",
        code: "data_root_move_required",
        message: "Changing the data location requires a verified relocation.",
      };
    }
    try {
      sendDataRootProgress(event, "scheduling-relocation", null);
      await scheduleRelocation(currentRoot(), target);
      sendDataRootProgress(event, "pending-restart", null);
    } catch (error) {
      return {
        status: "failed",
        ...reportFailure("data-root.set", "data_root_set_failed", error),
      };
    }
    return { status: "ok", root: target, restartRequired: true, relocationStatus: "pending" };
  });

  ipcMain.handle("data-root:clear", async (event) => {
    if (resolveRoot(app).source === "env") {
      return {
        status: "failed",
        code: "data_root_environment_managed",
        message: "The data location is managed by CATALYST_DATA_ROOT.",
      };
    }
    const target = defaultDataRoot(app);
    try {
      sendDataRootProgress(event, "scheduling-relocation", null);
      await scheduleRelocation(currentRoot(), target);
      sendDataRootProgress(event, "pending-restart", null);
    } catch (error) {
      return {
        status: "failed",
        ...reportFailure("data-root.clear", "data_root_clear_failed", error),
      };
    }
    return { status: "ok", root: target, restartRequired: true, relocationStatus: "pending" };
  });

  ipcMain.handle("app:relaunch", () => relaunch());

  // ---- migration ---------------------------------------------------------
  ipcMain.handle("migration:detect", async (_event, request) => {
    if (resolveRoot(app).source === "env") return migrationDisabledResult();
    const legacyRoot = normalizeRootArg(request?.legacyRoot, legacyCatalystRoot(app));
    const { report, alreadyMigrated, manifest } = await planMigration(legacyRoot, currentRoot(), {
      mode: "legacy-import",
    });
    return { status: "ok", legacyRoot, targetRoot: currentRoot(), report, alreadyMigrated, manifest };
  });

  ipcMain.handle("migration:run", async (event, request) => {
    if (resolveRoot(app).source === "env") return migrationDisabledResult();
    const legacyRoot = normalizeRootArg(request?.legacyRoot, legacyCatalystRoot(app));
    const target = currentRoot();
    if (path.resolve(legacyRoot) === path.resolve(target)) {
      return {
        status: "failed",
        code: "migration_same_path",
        message: "The legacy and current data locations are the same.",
      };
    }
    try {
      await shutdownLocalBackend();
      const result = await runMigration(legacyRoot, target, {
        mode: "legacy-import",
        onProgress: (step, detail) => sendMigrationProgress(event, step, detail),
      });
      await startLocalBackend();
      // `result` already carries a discriminating status:
      // "completed" | "already-migrated" | "nothing-to-migrate".
      return result;
    } catch (error) {
      // Best-effort bring core back so the app stays usable after a failed migration.
      try {
        await startLocalBackend();
      } catch (restartError) {
        // error-policy: best-effort post-migration Local Backend recovery cannot replace the migration failure result
        recordElectronBestEffortFailure("migration.core.restart", restartError);
      }
      return {
        status: "failed",
        ...reportFailure("data-migration.run", "data_migration_run_failed", error),
      };
    }
  });

  ipcMain.handle("migration:describe-deletion", async (_event, request) => {
    if (resolveRoot(app).source === "env") return migrationDisabledResult();
    const legacyRoot = normalizeRootArg(request?.legacyRoot, legacyCatalystRoot(app));
    return { status: "ok", ...(await describeDeletion(legacyRoot)) };
  });

  ipcMain.handle("migration:delete-legacy", async (_event, request) => {
    if (resolveRoot(app).source === "env") return migrationDisabledResult();
    const legacyRoot = normalizeRootArg(request?.legacyRoot, legacyCatalystRoot(app));
    try {
      const outcome = await deleteLegacyRoot(legacyRoot, { targetRoot: currentRoot() });
      if (outcome.deleted || outcome.pending) return { status: "ok", ...outcome };
      return {
        status: "failed",
        ...outcome,
        code: `migration_delete_${outcome.reason ?? "failed"}`.replaceAll("-", "_"),
        message: "Legacy Catalyst data could not be deleted.",
      };
    } catch (error) {
      return {
        status: "failed",
        deleted: false,
        freedBytes: 0,
        ...reportFailure("data-migration.delete", "migration_delete_failed", error),
      };
    }
  });
}

function sendDataRootProgress(event, step, detail) {
  try {
    event.sender.send("data-root:progress", { step, detail });
  } catch (error) {
    // error-policy: best-effort relocation progress cannot change the authoritative storage result
    recordElectronBestEffortFailure("data-root.progress.send", error);
  }
}

function sendMigrationProgress(event, step, detail) {
  try {
    event.sender.send("migration:progress", { step, detail });
  } catch (error) {
    // error-policy: best-effort legacy-migration progress cannot change the authoritative result
    recordElectronBestEffortFailure("migration.progress.send", error);
  }
}
