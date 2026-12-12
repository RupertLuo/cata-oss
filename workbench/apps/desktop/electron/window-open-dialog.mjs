// Boundary: native file selection belongs to the visible Workbench window.
export function createWindowOpenDialog({ getWindow, dialog }) {
  let pending = false;
  return async (options) => {
    const window = getWindow();
    if (!window || window.isDestroyed()) throw new Error("The file chooser window is unavailable.");
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (pending) throw new Error("A file chooser is already open. Complete or cancel it first.");
    pending = true;
    try {
      return await dialog.showOpenDialog(window, options);
    } finally {
      pending = false;
    }
  };
}
