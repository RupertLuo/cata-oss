import path from "node:path";

export const VISIBLE_SHELL_FALLBACK_MS = 10_000;

export function createStartupShellWindow({
  BrowserWindowClass,
  htmlPath,
  iconPath = undefined,
  windowOptions = {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof BrowserWindowClass !== "function" || !path.isAbsolute(htmlPath)) {
    throw new TypeError("Startup shell configuration is invalid.");
  }
  const window = new BrowserWindowClass({
    title: "Cata 正在启动",
    icon: iconPath,
    width: 620,
    height: 420,
    minWidth: 520,
    minHeight: 360,
    show: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: "#ffffff",
    ...windowOptions,
    webPreferences: {
      ...windowOptions.webPreferences,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  let closed = false;
  let loadSettled = false;
  const show = () => {
    if (closed || window.isDestroyed() || window.isVisible()) return;
    window.show();
  };
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const fallback = setTimer(() => {
    show();
    if (loadSettled) return;
    loadSettled = true;
    try {
      window.webContents?.stop?.();
    } catch {
      /* cancellation is best effort; the bounded startup result remains authoritative */
    }
    resolveReady({ status: "timed-out" });
  }, VISIBLE_SHELL_FALLBACK_MS);
  window.once("ready-to-show", show);
  window.once("closed", () => {
    closed = true;
    clearTimer(fallback);
  });
  Promise.resolve()
    .then(() => window.loadFile(htmlPath))
    .then(
      () => {
        if (loadSettled) return;
        loadSettled = true;
        resolveReady({ status: "loaded" });
      },
      (error) => {
        if (loadSettled) return;
        loadSettled = true;
        rejectReady(error);
      },
    );

  return {
    ready,
    window,
    finish() {
      if (closed || window.isDestroyed()) return;
      show();
      clearTimer(fallback);
      window.removeListener("ready-to-show", show);
    },
    close() {
      if (closed || window.isDestroyed()) return;
      clearTimer(fallback);
      window.close();
    },
  };
}
