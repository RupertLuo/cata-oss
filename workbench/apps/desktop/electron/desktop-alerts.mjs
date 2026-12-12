// Boundary: Electron desktop host; owns the tray icon plus native "task complete / needs approval"
// alerts and the taskbar/dock badge. The Renderer only asks (over IPC) to alert — the host stays the
// authority on window state, deciding whether the window is truly backgrounded before disturbing the
// user, and owns every native-surface lifecycle (tray, notification, badge).

import { app, Menu, Notification, Tray, nativeImage } from "electron";

// Reuse the packaged app icon (build/icon.png) rather than shipping a second art asset. A colored logo
// (not a macOS template mask) reads fine in both the Windows notification area and the macOS menu bar;
// resizing keeps the menu bar / tray from rendering the full-resolution icon.
function trayImage(iconPath) {
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) return image;
  return image.resize({ width: 16, height: 16 });
}

export function installDesktopAlerts({ window, ipcMain, iconPath, platform = process.platform }) {
  let pending = 0; // Unseen "completed / needs-approval" alerts; drives the dock badge / taskbar flash.

  const showWindow = () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    window.focus();
  };

  const toggleWindow = () => {
    if (window.isDestroyed()) return;
    if (window.isVisible() && window.isFocused()) window.hide();
    else showWindow();
  };

  // Reset every unseen-work indicator once the user is actually looking at the window again.
  const clearBadge = () => {
    pending = 0;
    if (platform === "darwin") app.dock?.setBadge("");
    else if (platform === "win32" && !window.isDestroyed()) window.flashFrame(false);
  };

  const raiseBadge = () => {
    pending += 1;
    if (platform === "darwin") app.dock?.setBadge(String(pending));
    else if (platform === "win32" && !window.isDestroyed()) window.flashFrame(true);
  };

  // Only ever disturb the user when the window is genuinely backgrounded. The Renderer already gates on
  // document visibility/focus, but re-check isFocused() here because focus can change between the
  // Renderer's check and this IPC arriving — the host is the authority on live window state.
  const alert = (title, body) => {
    if (window.isDestroyed() || window.isFocused()) return { shown: false };
    if (Notification.isSupported()) {
      const notification = new Notification({ title, body, icon: iconPath });
      notification.on("click", showWindow);
      notification.show();
    }
    raiseBadge();
    return { shown: true };
  };

  ipcMain.handle("notify:turn-complete", (_event, payload) => (
    payload?.failed
      ? alert("任务失败", "长投研任务已结束(失败),点击查看")
      : alert("任务已完成", "长投研任务已完成,点击查看")
  ));
  ipcMain.handle("notify:approval", () => alert("需要你的审批", "有一个待审批请求,点击查看"));

  window.on("focus", clearBadge);

  let tray = null;
  try {
    tray = new Tray(trayImage(iconPath));
    tray.setToolTip(app.getName());
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "显示窗口", click: showWindow },
      { type: "separator" },
      { label: "退出", click: () => app.quit() },
    ]));
    // Left-click toggles the window on Windows/Linux; macOS opens the context menu on click, so there
    // the menu's "显示窗口" item is the primary affordance.
    tray.on("click", toggleWindow);
  } catch {
    // A system tray/indicator can be unavailable (e.g. a bare Linux session); never let it crash boot.
    tray = null;
  }

  const dispose = () => {
    window.removeListener("focus", clearBadge);
    if (tray && !tray.isDestroyed()) tray.destroy();
    tray = null;
  };
  app.on("before-quit", dispose);
  return dispose;
}
