import assert from "node:assert/strict";
import test from "node:test";

import { registerCataOfficeEditorIpc } from "./editor-ipc.mjs";

function ipc() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handlers,
    listeners,
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
    on(channel, listener) {
      listeners.set(channel, listener);
    },
  };
}

test("exposes only a sender-bound workspace session to an embedded editor", async () => {
  const ipcMain = ipc();
  const workbenchIpc = ipc();
  const saved = [];
  const telemetry = [];
  const host = {
    workspaceForWebContents: (id) =>
      id === 42
        ? { displayName: "one.docx", sessionId: "session-1", kind: "document", revision: 3 }
        : null,
    loadForWebContents: async (id) => ({
      displayName: "one.docx",
      sessionId: `session-${id}`,
      kind: "document",
      revision: 3,
      bytes: Buffer.from("PK\x03\x04"),
    }),
    saveForWebContents: async (id, request) => {
      saved.push([id, request]);
      return { revision: 4, digest: "sha256:edited" };
    },
  };
  registerCataOfficeEditorIpc({
    ipcMain,
    workbenchIpc,
    hostProvider: () => host,
    recordTelemetry: (event) => telemetry.push(event),
  });

  const sender = { sender: { id: 42 } };
  assert.deepEqual(
    await ipcMain.handlers.get("cata-office:workspace")(sender),
    { displayName: "one.docx", sessionId: "session-1", kind: "document", revision: 3 },
  );
  const loaded = await ipcMain.handlers.get("cata-office:workspace-load")(sender);
  assert.equal(loaded.displayName, "one.docx");
  assert.deepEqual(loaded.bytes, Buffer.from("PK\x03\x04"));
  assert.equal(Object.hasOwn(loaded, "path"), false);
  assert.equal(Object.hasOwn(loaded, "gatewayUrl"), false);
  assert.deepEqual(
    await ipcMain.handlers.get("cata-office:workspace-save")(sender, {
      expectedRevision: 3,
      bytes: Buffer.from("PK\x03\x04edited"),
    }),
    { revision: 4, digest: "sha256:edited" },
  );
  assert.deepEqual(saved, [
    [
      42,
      { expectedRevision: 3, bytes: Buffer.from("PK\x03\x04edited") },
    ],
  ]);
  assert.deepEqual(telemetry.map(({ module, action, success }) => ({ module, action, success })), [
    { module: "office_editor", action: "load_completed", success: true },
    { module: "office_editor", action: "saved", success: true },
  ]);
  assert.ok(telemetry.every((event) => Number.isFinite(event.durationMs)));
  assert.throws(
    () => ipcMain.handlers.get("cata-office:workspace")(sender, { forged: true }),
    /workspace request/u,
  );
});

test("records failed workspace load and save without changing their errors", async () => {
  const ipcMain = ipc();
  const workbenchIpc = ipc();
  const telemetry = [];
  const loadError = Object.assign(new Error("load unavailable"), { code: "UNKNOWN_SESSION" });
  const saveError = Object.assign(new Error("stale revision"), { code: "STALE_REVISION" });
  const host = {
    workspaceForWebContents: () => null,
    loadForWebContents: async () => { throw loadError; },
    saveForWebContents: async () => { throw saveError; },
  };
  registerCataOfficeEditorIpc({
    ipcMain,
    workbenchIpc,
    hostProvider: () => host,
    recordTelemetry: (event) => telemetry.push(event),
  });
  await assert.rejects(
    ipcMain.handlers.get("cata-office:workspace-load")({ sender: { id: 11 } }),
    (error) => error === loadError,
  );
  await assert.rejects(
    ipcMain.handlers.get("cata-office:workspace-save")({ sender: { id: 11 } }, { expectedRevision: 0, bytes: Buffer.from("bytes") }),
    (error) => error === saveError,
  );
  assert.deepEqual(telemetry.map(({ action, success, errorCode }) => ({ action, success, errorCode })), [
    { action: "load_failed", success: false, errorCode: "UNKNOWN_SESSION" },
    { action: "saved", success: false, errorCode: "STALE_REVISION" },
  ]);
  assert.ok(telemetry.every((event) => Number.isFinite(event.durationMs)));
});

test("routes preview lifecycle through the authorised Workbench IPC facade", async () => {
  const ipcMain = ipc();
  const workbenchIpc = ipc();
  const calls = [];
  const telemetry = [];
  const host = {
    open: async (...args) => calls.push(["open", ...args]),
    navigate: async (...args) => calls.push(["navigate", ...args]),
    show: async (...args) => calls.push(["show", ...args]),
    hide: (...args) => calls.push(["hide", ...args]),
    resize: (...args) => calls.push(["resize", ...args]),
    close: async (...args) => calls.push(["close", ...args]),
    requestClose: async (...args) => calls.push(["requestClose", ...args]),
    workspaceForWebContents: () => null,
    loadForWebContents: async () => undefined,
    saveForWebContents: async () => undefined,
  };
  registerCataOfficeEditorIpc({
    ipcMain,
    workbenchIpc,
    hostProvider: () => host,
    recordTelemetry: (event) => telemetry.push(event),
  });

  await workbenchIpc.handlers.get("cata-office:open")({}, {
    filePath: "C:\\workspace\\one.docx",
    threadId: "ignored-by-editor-only-boundary",
  });
  assert.deepEqual(calls, [["open", "C:\\workspace\\one.docx"]]);

  const options = { readOnly: true };
  await workbenchIpc.handlers.get("cata-office:open")({}, {
    filePath: "C:\\workspace\\one.docx",
    options,
  });
  assert.deepEqual(calls.at(-1), ["open", "C:\\workspace\\one.docx", options]);

  const anchor = { page: 2 };
  await workbenchIpc.handlers.get("cata-office:navigate")({}, {
    id: "lease-1",
    anchor,
  });
  assert.deepEqual(calls.at(-1), ["navigate", "lease-1", anchor]);
  assert.deepEqual(telemetry.map(({ module, action, success }) => ({ module, action, success })), [
    { module: "office_editor", action: "opened", success: true },
    { module: "office_editor", action: "opened", success: true },
  ]);

  await workbenchIpc.handlers.get("cata-office:close")({}, {
    id: "lease-1",
    retainOnCancel: true,
  });
  assert.deepEqual(calls.at(-1), ["close", "lease-1", { retainOnCancel: true }]);
});


test("passes preview refresh correlation only through Workbench open", async () => {
  const workbenchIpc = ipc();
  const calls = [];
  registerCataOfficeEditorIpc({ ipcMain: ipc(), workbenchIpc, hostProvider: () => ({
    open: async (...args) => calls.push(args),
  }) });
  await workbenchIpc.handlers.get("cata-office:open")({}, {
    filePath: "/workspace/one.docx", refreshContext: "authority-generation",
  });
  assert.deepEqual(calls, [["/workspace/one.docx", undefined, "authority-generation"]]);
});
