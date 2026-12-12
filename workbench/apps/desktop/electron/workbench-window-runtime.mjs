// Boundary: Workbench window policies and renderer recovery, installed before its first load.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import {
  createLocalHtmlGuestWebviewRules,
  installGuestWebviewPolicy,
} from "./guest-webview-policy.mjs";
import { installRendererConsoleCapture } from "./error-log.mjs";
import { createRendererStartupReadinessRecovery } from "./renderer-startup-readiness-recovery.mjs";
import { createRendererUnresponsiveRecovery } from "./renderer-unresponsive-recovery.mjs";
import {
  loadRendererFallbackWithTimeout,
  loadRendererWithRecovery,
} from "./renderer-load-recovery.mjs";
import {
  appendRendererCrashRecord,
  createRendererCrashRecovery,
  installRendererCrashRecovery,
} from "./renderer-crash-recovery.mjs";
import { createStartupDiagnosticError } from "./startup-failure-reporter.mjs";
import { applyWorkbenchNativeTheme } from "./window-options.mjs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";
import {
  WINDOW_CAPABILITIES,
  WINDOW_ROLES,
} from "./window-capability-registry.mjs";

export function createWorkbenchWindowRuntime({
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
  isQuitting,
  invalidateBrowserPartitions,
  finishStartupShell,
  onClosed,
  onNavigationStarted,
  handleDesktopBootstrapFailure,
}) {
  windowRegistry.register(window, {
    role: WINDOW_ROLES.MAIN_WORKBENCH,
    capabilities: [
      WINDOW_CAPABILITIES.LOCAL_BACKEND_CUSTOMER_EVENT,
      WINDOW_CAPABILITIES.MODEL_PREPARATION_STATE,
      WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT,
      WINDOW_CAPABILITIES.STARTUP_PROGRESS,
      WINDOW_CAPABILITIES.UPDATE_STATE,
    ],
  });
  const guestWebviewPolicy = installGuestWebviewPolicy({
    embedder: window.webContents,
    rules: [
      ...createLocalHtmlGuestWebviewRules(),
      ...(inlineVisualizations
        ? [inlineVisualizations.bind(window.webContents)]
        : []),
    ],
    reportViolation: (code) => {
      nativeBestEffortFailure(
        "guestWebview.policy",
        code,
        "The embedded preview request was blocked by Host policy.",
        new Error(code),
      );
    },
  });
  const disposeRendererConsoleCapture = installRendererConsoleCapture(
    window.webContents,
    writeDiagnosticRecord,
    { hasCapacity: () => errorLog.hasCapacity() },
  );
  const rendererFallbackPath = development
    ? path.join(desktopRoot, "public", "startup-fallback.html")
    : path.join(desktopRoot, "dist", "startup-fallback.html");
  const rendererFallbackUrl = pathToFileURL(rendererFallbackPath).href;
  let initialRendererLoadRecovering = false;
  const loadPrimaryRenderer = async () => {
    initialRendererLoadRecovering = true;
    try {
      if (development) await window.loadURL(DEV_ORIGIN);
      else await window.loadFile(path.join(desktopRoot, "dist", "index.html"));
    } finally {
      initialRendererLoadRecovering = false;
    }
  };
  const loadRendererFallback = async () => {
    initialRendererLoadRecovering = true;
    try {
      await window.loadFile(rendererFallbackPath);
    } finally {
      initialRendererLoadRecovering = false;
    }
  };
  const cancelRendererLoad = () => window.webContents.stop();
  const rendererLoadRecoveryOptions = {
    loadPrimary: loadPrimaryRenderer,
    loadFallback: loadRendererFallback,
    onAttemptFailure: ({ attempt, error }) => {
      nativeFailure(
        "renderer.load",
        "renderer_load_attempt_failed",
        createStartupDiagnosticError(error?.message ?? "Renderer load failed", {
          code: error?.code ?? error?.errno,
        }),
      );
    },
    recoverBeforeRetry: () => window.webContents.session.clearCache(),
    cancelPrimary: cancelRendererLoad,
    cancelFallback: cancelRendererLoad,
    onRecoveryFailure: ({ error }) =>
      recordElectronBestEffortFailure("renderer.cache-retry.clear", error),
  };
  const completeRendererFallback = async () => {
    window.show();
    finishStartupShell();
    observability.recordStartupStage("rendererLoadStarted", {
      outcome: "failed",
      code: "fallback_loaded",
    });
    await startupCoordinator.completeDegraded();
  };
  const rendererStartupReadinessRecovery =
    createRendererStartupReadinessRecovery({
      ...rendererLoadRecoveryOptions,
      onFallback: completeRendererFallback,
      onFailure: handleDesktopBootstrapFailure,
    });
  const rendererUnresponsiveRecovery = createRendererUnresponsiveRecovery({
    reload: () => window.webContents.reload(),
    isAllowed: () => !startupCoordinator.completed && !isQuitting(),
    onReloadFailure: ({ error }) =>
      recordElectronBestEffortFailure("renderer.unresponsive-reload", error),
    onGiveUp: () => {
      const error = new Error("Renderer remained unresponsive during startup");
      startupBootstrapAbortController.abort();
      const readinessCancellation = rendererStartupReadinessRecovery?.cancel();
      observability.recordLifecycle(
        "rendererUnresponsive",
        "failed",
        "not_ready",
      );
      void (async () => {
        try {
          await readinessCancellation;
          await loadRendererFallbackWithTimeout({
            loadFallback: loadRendererFallback,
            cancelFallback: cancelRendererLoad,
          });
          await completeRendererFallback();
        } catch (fallbackError) {
          await handleDesktopBootstrapFailure(
            new AggregateError(
              [error, fallbackError],
              "Renderer recovery fallback could not be loaded.",
            ),
          );
        }
      })();
    },
  });
  const readWindowActivity = () => {
    const visible = !window.isDestroyed() && window.isVisible() && !window.isMinimized();
    return { focused: visible && window.isFocused(), visible };
  };
  let lastWindowActivity = null;
  const publishWindowActivity = () => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    const activity = readWindowActivity();
    if (lastWindowActivity?.focused === activity.focused
      && lastWindowActivity?.visible === activity.visible) return;
    lastWindowActivity = activity;
    window.webContents.send("window:activity-changed", activity);
  };
  // BrowserWindow focus is native application/window focus; child WebContents and
  // DOM focus changes must not masquerade as returning from another application.
  const activityEvents = ["focus", "blur", "show", "hide", "minimize", "restore"];
  for (const event of activityEvents) window.on(event, publishWindowActivity);
  authorizedRendererIpc.handle("window:get-activity", readWindowActivity);
  window.on("closed", () => {
    for (const event of activityEvents) window.removeListener(event, publishWindowActivity);
    invalidateBrowserPartitions();
    guestWebviewPolicy.dispose();
    disposeRendererConsoleCapture();
    rendererUnresponsiveRecovery.dispose();
    rendererStartupReadinessRecovery?.cancel();
    rendererBusinessReadiness.reject(
      new Error("Renderer closed before business recovery completed."),
    );
    onClosed();
  });
  window.on("unresponsive", () => {
    if (rendererUnresponsiveRecovery.unresponsive()) {
      observability.recordLifecycle(
        "rendererUnresponsive",
        "started",
        "not_ready",
      );
    }
  });
  window.on("responsive", () => {
    if (rendererUnresponsiveRecovery.responsive()) {
      observability.recordLifecycle(
        "rendererUnresponsive",
        "recovered",
        "responsive",
      );
    }
  });
  window.webContents.on(
    "did-start-navigation",
    (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        invalidateBrowserPartitions();
        const navigationId = randomUUID();
        onNavigationStarted(navigationId);
        rendererBusinessReadiness.navigationStarted(navigationId);
        try {
          observability.navigationStarted(
            window.webContents.getOSProcessId?.(),
            navigationId,
          );
        } catch (error) {
          // error-policy: best-effort navigation observation cannot change the independent host proof
          recordElectronBestEffortFailure(
            "observability.renderer-navigation",
            error,
          );
        }
      }
    },
  );
  window.webContents.on("render-process-gone", () => {
    observability.recordLifecycle("rendererCrash", "failed", "renderer_gone");
    invalidateBrowserPartitions();
  });
  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== -3 && !initialRendererLoadRecovering) {
        if (!startupCoordinator.completed) {
          observability.recordStartupStage("rendererLoadStarted", {
            outcome: "failed",
            code: "load_failed",
          });
        }
        rendererBusinessReadiness.reject(
          createStartupDiagnosticError(errorDescription, { code: errorCode }),
        );
      }
    },
  );
  const handleRendererGone = createRendererCrashRecovery({
    appVersion: app.getVersion(),
    arch: process.arch,
    isShuttingDown: () =>
      isQuitting() || window.isDestroyed() || window.webContents.isDestroyed(),
    platform: process.platform,
    prompt: async () => {
      const result = await dialog.showMessageBox(window, {
        type: "error",
        title: "Cata 需要重新加载",
        message: "界面进程意外退出",
        detail:
          "Cata 本地后端 仍在运行。重新加载可恢复当前任务；未发送的输入可能丢失。",
        buttons: ["重新加载", "退出应用"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      return result.response === 0 ? "reload" : "quit";
    },
    quit: () => app.quit(),
    reload: () => window.webContents.reload(),
    report: () => {
      console.error("[renderer-recovery] renderer recovery diagnostic failed");
    },
    writeRecord: (record) =>
      appendRendererCrashRecord({
        directory: path.join(app.getPath("userData"), "diagnostics"),
        record,
      }),
  });
  installRendererCrashRecovery(window.webContents, handleRendererGone);
  authorizedRendererIpc.handle(
    "window:set-workbench-theme",
    (_event, theme) => {
      applyWorkbenchNativeTheme(
        {
          nativeTheme,
          platform: process.platform,
          window,
        },
        theme,
      );
    },
  );
  // Tray icon + native "task complete / needs approval" alerts + taskbar/dock badge. The Renderer asks
  // to alert over IPC (notify:*), and this host suppresses anything that would disturb a focused window.
  installDesktopAlerts({
    window,
    ipcMain: authorizedRendererIpc,
    iconPath: appIconPath,
  });
  // Open external http(s) links (chat markdown, interaction cards, …) in the system browser;
  // still deny in-app window creation so nothing navigates the app shell.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url).catch((error) => {
        nativeBestEffortFailure(
          "externalLink.open",
          "external_link_open_failed",
          "The external link could not be opened.",
          error,
        );
      });
    }
    return { action: "deny" };
  });
  // Lock the app to 100% zoom. The embedded browser (a native BrowserView overlay) does NOT scale with
  // the page, so any Ctrl+±/Ctrl-wheel/pinch page zoom desyncs its bounds from the DOM container and the
  // embedded site drifts/clips. Reset to 1 and reject every zoom gesture.
  const lockAppZoom = () => {
    try {
      window.webContents.setZoomFactor(1);
    } catch (error) {
      nativeBestEffortFailure(
        "window.zoomLock",
        "window_zoom_lock_failed",
        "The application zoom lock could not be applied.",
        error,
      );
    }
  };
  window.webContents.setVisualZoomLevelLimits(1, 1);
  window.webContents.on("did-finish-load", lockAppZoom);
  window.webContents.on("zoom-changed", lockAppZoom);
  window.webContents.on("before-input-event", (event, input) => {
    if (
      (input.control || input.meta) &&
      ["+", "-", "=", "_", "0"].includes(input.key)
    )
      event.preventDefault();
  });
  // Only the app's own bundle may be navigated to. Dev = the Vite origin; prod = anything under the
  // packaged dist/ directory. A crafted file:// elsewhere on disk can no longer capture the preload bridge.
  const appNavRoot = development ? `${DEV_ORIGIN}/` : packagedAppRoot;
  const guardNavigation = (event, url) => {
    if (!url.startsWith(appNavRoot) && url !== rendererFallbackUrl)
      event.preventDefault();
  };
  window.webContents.on("will-navigate", guardNavigation);
  window.webContents.on("will-redirect", guardNavigation);
  // Inject a strict CSP on the main window's session in production. Dev is left to Vite (HMR needs
  // eval + inline). The internal browser uses a separate partition, so this never constrains it.
  if (!development) {
    window.webContents.session.webRequest.onHeadersReceived(
      (details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            "Content-Security-Policy": [PRODUCTION_CSP],
          },
        });
      },
    );
  }
  return {
    readiness: rendererStartupReadinessRecovery,
    load: () => loadRendererWithRecovery(rendererLoadRecoveryOptions),
    completeFallback: completeRendererFallback,
  };
}
