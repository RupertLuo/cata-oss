// Opens a synthetic file through the production embedded Office host and IPC.
import { app, BrowserWindow, ipcMain } from "electron";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { loadCataOfficeEditors } from "../../apps/desktop/electron/cata-office/editor-runtime-loader.mjs";
import { createCataOfficeEditorHost } from "../../apps/desktop/electron/cata-office/editor-host.mjs";
import { createCataOfficeEditorFileSessions } from "../../apps/desktop/electron/cata-office/editor-file-session.mjs";
import { registerCataOfficeEditorIpc } from "../../apps/desktop/electron/cata-office/editor-ipc.mjs";
const [
  kind,
  file,
  layoutPath = "target/finance-office-gui/layout.json",
  output = "apps/desktop/test-results/finance-components",
] = process.argv.slice(2);
assert(["docs", "sheets", "slides"].includes(kind));
assert(file);
app.setPath(
  "userData",
  mkdtempSync(path.join(tmpdir(), "cata-office-finance-")),
);
app.disableHardwareAcceleration();
setTimeout(() => {
  console.error("Office preview timeout");
  app.exit(2);
}, 45000).unref();
void (async () => {
  await app.whenReady();
  const runtime = await loadCataOfficeEditors(
    JSON.parse(readFileSync(layoutPath, "utf8")),
  );
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 820,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadURL(
    'data:text/html,<body style="margin:0;background:white"></body>',
  );
  win.showInactive();
  const host = createCataOfficeEditorHost({
    mainWindowProvider: () => win,
    fileSessions: createCataOfficeEditorFileSessions(),
    editorFactories: runtime.factories,
    closeGuard: runtime.requestClose,
  });
  registerCataOfficeEditorIpc({
    ipcMain,
    workbenchIpc: ipcMain,
    hostProvider: () => host,
  });
  const lease = await host.open(path.resolve(file));
  host.show(lease.id, { x: 0, y: 0, width: 1200, height: 820 });
  const guest = win.contentView.children[0].webContents;
  for (let attempt = 0; attempt < 200; attempt++) {
    if (!guest.isLoading()) {
      const text = await guest.executeJavaScript("document.body.innerText");
      if (
        !text.includes("正在打开") &&
        text.length > (kind === "slides" ? 10 : 100)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const actual = await guest.executeJavaScript("document.body.innerText");
        assert(!actual.includes("No handler registered"), actual);
        mkdirSync(output, { recursive: true });
        const base = path.join(output, "cata-office-" + kind);
        writeFileSync(base + ".png", (await guest.capturePage()).toPNG());
        writeFileSync(base + ".txt", actual);
        console.log("PASS embedded Office render", kind);
        app.exit(0);
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  writeFileSync(
    path.join(output, "cata-office-" + kind + "-failed.png"),
    (await guest.capturePage()).toPNG(),
  );
  throw new Error(
    "Office document did not finish opening: " +
      (await guest.executeJavaScript("document.body.innerText")),
  );
})().catch((error) => {
  console.error(error);
  app.exit(1);
});
