// Boundary: unit tests for storage-ipc.mjs — IPC handler registration, request
// validation, scan progress forwarding, clean dispatch, and reveal routing.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { registerStorageIpc } from "./storage-ipc.mjs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-storage-ipc-test-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

async function writeBlob(filePath, size) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.alloc(size, 0x41));
}

function setup(root, overrides = {}, host = {}) {
  const handlers = new Map();
  const revealed = [];
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
  const shell = { showItemInFolder: (p) => revealed.push(p) };
  const buildContext = () => ({
    dataRoot: root,
    homedir: os.homedir(),
    cachePath: null,
    session: null,
    runtimePreparationActive: false,
    ...overrides,
  });
  registerStorageIpc({
    ipcMain,
    buildContext,
    shell,
    dialog: host.dialog,
    parentWindow: host.parentWindow,
  });
  const event = { sender: { send: () => {} } };
  return { handlers, revealed, event };
}

// ---------------------------------------------------------------------------
// Channel registration
// ---------------------------------------------------------------------------

test("registers the three storage IPC channels", async (context) => {
  const root = await fixture(context);
  const { handlers } = setup(root);

  assert.deepEqual([...handlers.keys()].sort(), [
    "storage:clean",
    "storage:reveal",
    "storage:scan",
  ]);
});

// ---------------------------------------------------------------------------
// storage:scan
// ---------------------------------------------------------------------------

test("storage:scan returns status ok with modules and totalBytes", async (context) => {
  const root = await fixture(context);
  await writeBlob(path.join(root, "Cache", "data.bin"), 2048);
  const { handlers, event } = setup(root);

  const result = await handlers.get("storage:scan")(event);

  assert.equal(result.status, "ok");
  assert.equal(typeof result.totalBytes, "number");
  assert.ok(Array.isArray(result.modules));
  assert.ok(result.modules.length > 0);
  const appCache = result.modules.find((m) => m.id === "app-cache");
  assert.ok(appCache);
  assert.equal(appCache.sizeBytes >= 2048, true);
});

test("storage:scan sends progress events via event.sender.send", async (context) => {
  const root = await fixture(context);
  const progressMessages = [];
  const { handlers } = setup(root);
  const event = { sender: { send: (channel, payload) => progressMessages.push({ channel, payload }) } };

  await handlers.get("storage:scan")(event);

  assert.ok(progressMessages.length > 0, "at least one progress message sent");
  assert.equal(progressMessages[0].channel, "storage:scan-progress");
  assert.ok(progressMessages[0].payload.id, "progress payload has module id");
});

// ---------------------------------------------------------------------------
// storage:clean
// ---------------------------------------------------------------------------

test("storage:clean rejects missing moduleIds", async (context) => {
  const root = await fixture(context);
  const { handlers, event } = setup(root);

  const empty = await handlers.get("storage:clean")(event, {});
  assert.equal(empty.status, "failed");
  assert.equal(empty.code, "storage_clean_invalid_request");

  const noArray = await handlers.get("storage:clean")(event, { moduleIds: "not-array" });
  assert.equal(noArray.status, "failed");

  const emptyArray = await handlers.get("storage:clean")(event, { moduleIds: [] });
  assert.equal(emptyArray.status, "failed");
});

test("storage:clean returns ok and freedBytes for safe modules", async (context) => {
  const root = await fixture(context);
  await writeBlob(path.join(root, "logs", "error.log"), 4096);
  const { handlers, event } = setup(root);

  const result = await handlers.get("storage:clean")(event, { moduleIds: ["logs"] });

  assert.equal(result.status, "ok");
  assert.equal(result.cleaned.length, 1);
  assert.equal(result.cleaned[0].moduleId, "logs");
  assert.equal(result.cleaned[0].freedBytes >= 4096, true);
  assert.equal(result.errors.length, 0);
});

test("storage:clean returns partial when some modules fail", async (context) => {
  const root = await fixture(context);
  await writeBlob(path.join(root, "logs", "error.log"), 1024);
  const { handlers, event } = setup(root);

  const result = await handlers.get("storage:clean")(event, {
    moduleIds: ["nonexistent", "logs"],
  });

  assert.equal(result.status, "partial");
  assert.equal(result.cleaned.length, 1);
  assert.equal(result.errors.length, 1);
});

test("storage:clean refuses readonly modules", async (context) => {
  const root = await fixture(context);
  const { handlers, event } = setup(root);

  const result = await handlers.get("storage:clean")(event, {
    moduleIds: ["conversations"],
  });

  assert.equal(result.status, "partial");
  assert.equal(result.cleaned.length, 0);
  assert.equal(result.errors.length, 1);
});

test("storage:clean requires Main-owned confirmation for caution modules", async (context) => {
  const root = await fixture(context);
  const source = path.join(root, "Local Storage", "account.bin");
  await writeBlob(source, 128);
  const dialogs = [];
  const { handlers, event } = setup(root, {}, {
    dialog: {
      async showMessageBox(options) {
        dialogs.push(options);
        return { response: 0 };
      },
    },
  });

  const result = await handlers.get("storage:clean")(event, {
    moduleIds: ["browser-data"],
  });

  assert.equal(result.status, "cancelled");
  assert.equal((await readFile(source)).byteLength, 128);
  assert.match(dialogs[0].detail, /Local Storage/u);
});

test("storage:clean runs a caution cleanup after native confirmation", async (context) => {
  const root = await fixture(context);
  const source = path.join(root, "Local Storage", "account.bin");
  await writeBlob(source, 128);
  const { handlers, event } = setup(root, {}, {
    dialog: { showMessageBox: async () => ({ response: 1 }) },
  });

  const result = await handlers.get("storage:clean")(event, {
    moduleIds: ["browser-data"],
  });

  assert.equal(result.status, "ok");
  assert.deepEqual(result.pendingRestart, ["browser-data"]);
  await assert.rejects(readFile(source), { code: "ENOENT" });
});

// ---------------------------------------------------------------------------
// storage:reveal
// ---------------------------------------------------------------------------

test("storage:reveal calls shell.showItemInFolder for existing module directory", async (context) => {
  const root = await fixture(context);
  await mkdir(path.join(root, "cw"));
  const { handlers, revealed, event } = setup(root);

  const result = await handlers.get("storage:reveal")(event, { moduleId: "workspaces" });

  assert.equal(result.status, "shown");
  assert.equal(revealed.length, 1);
  assert.equal(revealed[0], path.join(root, "cw"));
});

test("storage:reveal returns not_found when directory does not exist", async (context) => {
  const root = await fixture(context);
  const { handlers, revealed, event } = setup(root);

  const result = await handlers.get("storage:reveal")(event, { moduleId: "workspaces" });

  assert.equal(result.status, "failed");
  assert.equal(result.code, "storage_reveal_not_found");
  assert.equal(revealed.length, 0);
});

test("storage:reveal rejects invalid moduleId", async (context) => {
  const root = await fixture(context);
  const { handlers, event } = setup(root);

  const noId = await handlers.get("storage:reveal")(event, {});
  assert.equal(noId.status, "failed");
  assert.equal(noId.code, "storage_reveal_invalid");

  const numericId = await handlers.get("storage:reveal")(event, { moduleId: 42 });
  assert.equal(numericId.status, "failed");
});
