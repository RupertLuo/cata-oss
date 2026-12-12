export function registerExternalBrowserIpc({ ipcMain, shell, nativeFailed }) {
  ipcMain.handle("browser:open-external", async (_event, value) => {
    try {
      if (typeof value !== "string" || value.length > 8192) throw new Error("Invalid web address.");
      const url = new URL(value);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("Only HTTP and HTTPS web addresses are supported.");
      }
      await shell.openExternal(url.href);
      return { status: "opened" };
    } catch (error) {
      return nativeFailed("browser.openExternal", "browser_open_external_failed", error);
    }
  });
}
