// Core host lifecycle with fixture-owned disk and fake Electron. Does not
// launch a Backend or prove native extension registration / authorization.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { registerShareInboxIpc } from "./ipc.mjs";

test("source launches and Windows do not read installed share configuration or register channels", async () => {
  for (const [platform, isPackaged] of [["darwin", false], ["win32", true]]) {
    await registerShareInboxIpc({ platform, app: { isPackaged }, resourcesPath: "/not-present", ipcMain: { handle: () => assert.fail("unexpected registration") } });
  }
});

test("opt-in source sharing rejects a production or other-worktree inbox", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cata-share-dev-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesPath = path.join(root, "resources");
  await mkdir(resourcesPath);
  const options = {
    platform: "darwin", app: { isPackaged: false, getPath: () => root, on: () => {} },
    developmentWorktreeRoot: root, resourcesPath, ipcMain: { handle: () => {} },
  };
  for (const suffix of ["production", "development-00000000000000000000"]) {
    await writeFile(path.join(resourcesPath, "cata-share.json"), JSON.stringify({ version: 1, relativeInboxPath: `Library/Application Support/CataShare/${suffix}` }));
    await assert.rejects(registerShareInboxIpc(options), /must belong to this worktree/u);
  }
  const identity = createHash("sha256").update(root).digest("hex").slice(0, 20);
  await writeFile(path.join(resourcesPath, "cata-share.json"), JSON.stringify({ version: 1, relativeInboxPath: `Library/Application Support/CataShare/development-${identity}` }));
  assert.equal(await registerShareInboxIpc(options), true);
});

test("packaged macOS registers bounded inbox operations, checks lifecycle and closes its watcher", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cata-share-ipc-")));
  const events = new Map(), handlers = new Map(), required = [];
  t.after(async () => { events.get("before-quit")?.(); await rm(root, { recursive: true, force: true }); });
  const relativeInboxPath = "Library/Application Support/CataShare/development-0123456789abcdef0123";
  await writeFile(path.join(root, "cata-share.json"), JSON.stringify({ version: 1, relativeInboxPath }));
  let revealed;
  await registerShareInboxIpc({
    platform: "darwin", app: { isPackaged: true, getPath: () => root, on: (event, callback) => events.set(event, callback) },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) }, resourcesPath: root,
    shell: { openPath: async (value) => { revealed = value; return ""; } }, inspectAttachmentPaths: async () => [],
    notify: () => {}, requireWork: (channel) => required.push(channel), reportFailure: () => {},
  });
  assert.deepEqual(await handlers.get("share-inbox:list")({}), []);
  await handlers.get("share-inbox:reveal")({});
  assert.equal(revealed, path.join(root, relativeInboxPath));
  assert.deepEqual(required, ["share-inbox:list", "share-inbox:reveal"]);
  await assert.rejects(handlers.get("share-inbox:attachments")({}, "../outside"));
});
