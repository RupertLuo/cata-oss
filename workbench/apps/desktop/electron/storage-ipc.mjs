// Boundary: Electron desktop host; IPC surface for the storage scan/clean feature.
// Registers "storage:*" handlers. Scanning is read-only; cleaning removes regenerable caches.
// All Electron dependencies are injected so the module is testable without Electron.

import {
  scanStorage,
  cleanStorage,
  describeCautionCleanup,
  revealPath,
} from "./storage-manager.mjs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

/**
 * @param {object} deps
 * @param {object} deps.ipcMain - authorizedRendererIpc (or compatible handle/on wrapper)
 * @param {() => object} deps.buildContext - returns the storage scan/clean context
 * @param {object} deps.shell - Electron shell (showItemInFolder)
 * @param {object} deps.dialog - Electron dialog used for Main-owned caution confirmation
 * @param {() => object | null} deps.parentWindow - current parent window
 */
export function registerStorageIpc({
  ipcMain,
  buildContext,
  shell,
  dialog = null,
  parentWindow = () => null,
}) {
  ipcMain.handle("storage:scan", async (event) => {
    try {
      const ctx = await buildContext();
      const result = await scanStorage(ctx, (moduleResult) => {
        sendScanProgress(event, moduleResult);
      });
      return { status: "ok", ...result };
    } catch (error) {
      recordElectronBestEffortFailure("storage.scan", error);
      return {
        status: "failed",
        code: "storage_scan_failed",
        message: error?.message ?? "Storage scan failed.",
      };
    }
  });

  ipcMain.handle("storage:clean", async (_event, request) => {
    const moduleIds = request?.moduleIds;
    if (!Array.isArray(moduleIds) || moduleIds.length === 0) {
      return {
        status: "failed",
        code: "storage_clean_invalid_request",
        message: "No modules specified for cleanup.",
      };
    }
    try {
      const ctx = await buildContext();
      const caution = describeCautionCleanup(ctx, moduleIds);
      if (caution.length > 0) {
        if (!dialog) {
          return {
            status: "failed",
            code: "storage_clean_confirmation_unavailable",
            message: "Storage cleanup confirmation is unavailable.",
          };
        }
        const locations = caution.flatMap((mod) => mod.paths);
        const detail = [
          `谨慎清理项：${caution.map((mod) => mod.label).join("、")}`,
          ...(locations.length > 0 ? ["", "实际数据位置：", ...locations] : []),
          "",
          "这些数据可重建，但可能丢失界面偏好、嵌入浏览器登录态，或需要重新下载模型。",
          caution.some((mod) => mod.restartRequired)
            ? "部分更改需要重启 Cata 后生效。"
            : "",
        ].filter(Boolean).join("\n");
        const options = {
          type: "warning",
          title: "确认清理谨慎项",
          message: "确认清理选中的可再生数据？",
          detail,
          buttons: ["取消", "确认清理"],
          cancelId: 0,
          defaultId: 0,
          noLink: true,
        };
        const window = parentWindow();
        const confirmation = window && !window.isDestroyed()
          ? await dialog.showMessageBox(window, options)
          : await dialog.showMessageBox(options);
        if (confirmation.response !== 1) {
          return {
            status: "cancelled",
            cleaned: [],
            errors: [],
            pendingRestart: [],
          };
        }
      }
      const result = await cleanStorage(ctx, moduleIds);
      const hasErrors = result.errors.length > 0;
      return {
        status: hasErrors ? "partial" : "ok",
        ...result,
      };
    } catch (error) {
      recordElectronBestEffortFailure("storage.clean", error);
      return {
        status: "failed",
        code: "storage_clean_failed",
        message: error?.message ?? "Storage cleanup failed.",
      };
    }
  });

  ipcMain.handle("storage:reveal", async (_event, request) => {
    const moduleId = request?.moduleId;
    if (typeof moduleId !== "string") {
      return { status: "failed", code: "storage_reveal_invalid", message: "Invalid module ID." };
    }
    const ctx = await buildContext();
    const target = revealPath(ctx, moduleId);
    if (!target) {
      return { status: "failed", code: "storage_reveal_not_found", message: "Directory not found." };
    }
    shell.showItemInFolder(target);
    return { status: "shown" };
  });
}

function sendScanProgress(event, moduleResult) {
  try {
    event.sender.send("storage:scan-progress", moduleResult);
  } catch (error) {
    // error-policy: best-effort scan progress cannot block the authoritative scan result
    recordElectronBestEffortFailure("storage.scan-progress.send", error);
  }
}
