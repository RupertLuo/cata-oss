import { readFile, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import path from "node:path";
import { createShareInbox, resolveShareInbox } from "./inbox.mjs";

export async function registerShareInboxIpc({ app, ipcMain, shell, resourcesPath, inspectAttachmentPaths, notify, requireWork, reportFailure, platform = process.platform, developmentWorktreeRoot }) {
  // Source launches never read the installed application's exchange directory.
  if (platform !== "darwin" || (!app.isPackaged && !developmentWorktreeRoot)) return false;
  const configuration = JSON.parse(await readFile(path.join(resourcesPath, "cata-share.json"), "utf8"));
  if (!app.isPackaged) {
    const worktree = await realpath(developmentWorktreeRoot);
    const resources = await realpath(resourcesPath);
    const identity = createHash("sha256").update(worktree).digest("hex").slice(0, 20);
    if (!resources.startsWith(`${worktree}${path.sep}`)
      || configuration.relativeInboxPath !== `Library/Application Support/CataShare/development-${identity}`) {
      throw new Error("Development Share Extension must belong to this worktree.");
    }
  }
  const root = resolveShareInbox(app.getPath("home"), configuration);
  const inbox = createShareInbox({ root, inspectAttachmentPaths });
  let watcher;
  let preparation;
  const prepare = () => preparation ??= inbox.prepare().then(() => {
    watcher = watch(root, { persistent: false }, () => notify());
    watcher.on("error", (error) => reportFailure(error));
  }).catch((error) => { preparation = undefined; throw error; });
  const handle = (channel, action) => ipcMain.handle(channel, async (_event, ...args) => {
    requireWork(channel);
    await prepare();
    return action(...args);
  });
  handle("share-inbox:list", () => inbox.list());
  handle("share-inbox:attachments", (id) => inbox.attachments(id));
  handle("share-inbox:acknowledge", (id) => inbox.acknowledge(id));
  handle("share-inbox:reveal", async () => {
    const error = await shell.openPath(root);
    if (error) throw new Error(error);
  });
  handle("share-inbox:settings", () => shell.openExternal("x-apple.systempreferences:com.apple.ExtensionsPreferences"));
  app.on("before-quit", () => watcher?.close());
  return true;
}
