import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createCataOfficeEditorFileSessions } from "./editor-file-session.mjs";
import { createCataOfficeEditorHost } from "./editor-host.mjs";

class Contents extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.destroyed = false;
    this.sent = [];
  }

  isDestroyed() {
    return this.destroyed;
  }

  close() {
    this.destroyed = true;
    this.emit("destroyed");
  }

  send(...value) {
    this.sent.push(value);
  }
}

function harness({ closeGuard = async () => true, afterSave } = {}) {
  let nextContentsId = 40;
  let nextSessionId = 0;
  const views = [];
  const children = [];
  const sessions = new Map();
  const closedSessions = [];
  const saves = [];
  const partitions = [];
  const kindForPath = (filePath) =>
    filePath.endsWith(".xlsx")
      ? "spreadsheet"
      : filePath.endsWith(".pptx")
        ? "presentation"
        : "document";
  const fileSessions = {
    open: async (filePath) => {
      const id = `session-${++nextSessionId}`;
      const session = {
        id,
        canonicalPath: filePath.replace("alias", "one"),
        kind: kindForPath(filePath),
        revision: 0,
        digest: `sha256:${id}`,
        bytes: Buffer.from(`PK\x03\x04:${filePath}`),
      };
      sessions.set(id, session);
      return { ...session };
    },
    load: async (id) => {
      const session = sessions.get(id);
      if (!session) throw new Error("unknown session");
      return { ...session, bytes: Buffer.from(session.bytes) };
    },
    save: async (id, { expectedRevision, bytes }) => {
      const session = sessions.get(id);
      if (!session || expectedRevision !== session.revision) throw new Error("stale");
      session.bytes = Buffer.from(bytes);
      session.revision += 1;
      session.digest = `sha256:${id}:${session.revision}`;
      saves.push({ id, expectedRevision, bytes: Buffer.from(bytes) });
      await afterSave?.();
      return { ...session };
    },
    close: (id) => {
      if (!sessions.has(id)) return false;
      sessions.delete(id);
      closedSessions.push(id);
      return true;
    },
  };
  const factory = (options) => {
    partitions.push(options.partition);
    const view = {
      webContents: new Contents(++nextContentsId),
      bounds: [],
      setBounds(value) {
        this.bounds.push(value);
      },
    };
    options.beforeLoad(view);
    views.push(view);
    return view;
  };
  const mainWindow = {
    webContents: new Contents(1),
    isDestroyed: () => false,
    contentView: {
      addChildView: (view) => children.push(view),
      removeChildView: (view) => {
        const index = children.indexOf(view);
        if (index >= 0) children.splice(index, 1);
      },
    },
  };
  const host = createCataOfficeEditorHost({
    mainWindowProvider: () => mainWindow,
    fileSessions,
    editorFactories: {
      document: factory,
      presentation: factory,
      spreadsheet: factory,
    },
    closeGuard,
    rendererIdFactory: (() => {
      let id = 0;
      return () => `renderer-${++id}`;
    })(),
    leaseIdFactory: (() => {
      let id = 0;
      return () => `lease-${++id}`;
    })(),
  });
  return { children, closedSessions, host, mainWindow, partitions, saves, sessions, views };
}

function realFileSessionHarness({ closeGuard = async () => true } = {}) {
  let nextContentsId = 400;
  let nextRendererId = 0;
  let nextLeaseId = 0;
  let nextSessionId = 0;
  let nextTemporaryId = 0;
  const fileSessions = createCataOfficeEditorFileSessions({
    sessionIdFactory: () => `real-session-${++nextSessionId}`,
    temporaryIdFactory: () => `real-temporary-${++nextTemporaryId}`,
  });
  const factory = (options) => {
    const view = {
      webContents: new Contents(++nextContentsId),
      setBounds() {},
    };
    options.beforeLoad(view);
    return view;
  };
  const host = createCataOfficeEditorHost({
    mainWindowProvider: () => ({
      isDestroyed: () => false,
      contentView: {
        addChildView() {},
        removeChildView() {},
      },
    }),
    fileSessions,
    editorFactories: {
      document: factory,
      presentation: factory,
      spreadsheet: factory,
    },
    closeGuard,
    rendererIdFactory: () => `real-renderer-${++nextRendererId}`,
    leaseIdFactory: () => `real-lease-${++nextLeaseId}`,
  });
  return { host };
}

test("binds direct workspace load and save to the embedded WebContents", async () => {
  const { host, saves } = harness();
  const opened = await host.open("C:\\workspace\\one.docx");
  const workspace = host.workspaceForWebContents(opened.webContentsId);

  assert.deepEqual(workspace, {
    displayName: "one.docx",
    sessionId: opened.fileId,
    kind: "document",
    revision: 0,
  });
  assert.equal(Object.hasOwn(workspace, "gatewayUrl"), false);
  const loaded = await host.loadForWebContents(opened.webContentsId);
  assert.deepEqual(loaded.bytes, Buffer.from("PK\x03\x04:C:\\workspace\\one.docx"));

  const saved = await host.saveForWebContents(opened.webContentsId, {
    expectedRevision: 0,
    bytes: Buffer.from("PK\x03\x04:edited"),
  });
  assert.deepEqual(saved, {
    revision: 1,
    digest: `sha256:${opened.fileId}:1`,
  });
  assert.equal(saves.length, 1);
  assert.deepEqual(host.workspaceForWebContents(opened.webContentsId), {
    displayName: "one.docx",
    sessionId: opened.fileId,
    kind: "document",
    revision: 1,
  });
  await assert.rejects(
    () => host.loadForWebContents(999),
    /renderer is unavailable/u,
  );
});

test("persists each Office format through the Host before an approved close and reopens the saved bytes", async (t) => {
  const temporaryDirectory = await mkdtemp(
    path.join(os.tmpdir(), "cata-office-host-roundtrip-"),
  );
  t.after(async () => rm(temporaryDirectory, { force: true, recursive: true }));

  let allowClose = false;
  const closeKinds = [];
  const { host } = realFileSessionHarness({
    closeGuard: async (kind) => {
      closeKinds.push(kind);
      return allowClose;
    },
  });
  const formats = [
    ["document", "docx"],
    ["spreadsheet", "xlsx"],
    ["presentation", "pptx"],
  ];

  for (const [kind, extension] of formats) {
    const filePath = path.join(temporaryDirectory, `roundtrip.${extension}`);
    const initialBytes = Buffer.from(`PK\x03\x04:${extension}:initial`);
    const savedBytes = Buffer.from(`PK\x03\x04:${extension}:saved`);
    await writeFile(filePath, initialBytes);

    const opened = await host.open(filePath);
    assert.equal(host.workspaceForWebContents(opened.webContentsId)?.kind, kind);
    assert.deepEqual(
      (await host.loadForWebContents(opened.webContentsId)).bytes,
      initialBytes,
    );
    const saved = await host.saveForWebContents(opened.webContentsId, {
      expectedRevision: 0,
      bytes: savedBytes,
    });
    assert.equal(saved.revision, 1);
    assert.match(saved.digest, /^sha256:/u);
    assert.deepEqual(await readFile(filePath), savedBytes);

    // The format-specific renderer vetoes the final close: Host must retain its session.
    assert.equal(await host.close(opened.id), false);
    assert.equal(host.workspaceForWebContents(opened.webContentsId)?.revision, 1);
    assert.equal(closeKinds.at(-1), kind);

    allowClose = true;
    assert.equal(await host.close(opened.id), true);
    assert.equal(host.workspaceForWebContents(opened.webContentsId), null);

    const reopened = await host.open(filePath);
    const loaded = await host.loadForWebContents(reopened.webContentsId);
    assert.equal(loaded.kind, kind);
    assert.deepEqual(loaded.bytes, savedBytes);
    assert.equal(await host.close(reopened.id), true);
    allowClose = false;
  }
});

test("deduplicates one canonical file into one BrowserView while preserving independent preview leases", async () => {
  const { closedSessions, host, views } = harness();
  const first = await host.open("C:\\workspace\\one.docx");
  const second = await host.open("C:\\workspace\\alias.docx");

  assert.notEqual(first.id, second.id);
  assert.equal(first.rendererId, second.rendererId);
  assert.equal(first.fileId, second.fileId);
  assert.equal(views.length, 1);
  // The duplicate temporary session is closed immediately; the live native session remains.
  assert.deepEqual(closedSessions, ["session-2"]);
  assert.equal(await host.close(first.id), true);
  assert.equal(host.workspaceForWebContents(second.webContentsId)?.sessionId, second.fileId);
  assert.equal(await host.close(second.id), true);
  assert.deepEqual(closedSessions, ["session-2", "session-1"]);
});

test("uses an isolated nonpersistent renderer partition for each embedded editor", async () => {
  const { host, partitions } = harness();
  const document = await host.open("C:\\workspace\\one.docx");
  const spreadsheet = await host.open("C:\\workspace\\two.xlsx");

  assert.deepEqual(partitions, [
    "cata-office-renderer-1",
    "cata-office-renderer-2",
  ]);
  assert.equal(partitions.some((partition) => partition.startsWith("persist:")), false);
  await host.close(document.id);
  await host.close(spreadsheet.id);
});

test("uses the format close guard only when the final editor owner closes", async () => {
  const calls = [];
  let allowClose = false;
  const { host } = harness({
    closeGuard: async (...args) => {
      calls.push(args);
      return allowClose;
    },
  });
  const first = await host.open("C:\\workspace\\one.docx");
  const second = await host.open("C:\\workspace\\alias.docx");

  assert.equal(await host.close(first.id), true);
  assert.equal(calls.length, 0);
  assert.equal(await host.close(second.id), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "document");
  allowClose = true;
  assert.equal(await host.close(second.id), true);
});

test("reclaims a detached dirty lease after an unmounted preview cancels close", async () => {
  let allowClose = false;
  let closeGuardCalls = 0;
  const { children, closedSessions, host, views } = harness({
    closeGuard: async () => {
      closeGuardCalls += 1;
      return allowClose;
    },
  });
  const opened = await host.open("C:\\workspace\\one.docx");
  await host.show(opened.id, { x: 20, y: 32, width: 640, height: 480 });
  // React hides before it asks to close so a BrowserView cannot cover an
  // unmounted surface. The dirty editor stays as a detached Main lease when
  // the user chooses Cancel.
  assert.equal(host.hide(opened.id), true);
  assert.equal(await host.close(opened.id, { retainOnCancel: true }), false);
  assert.equal(children.length, 0);

  const reopened = await host.open("C:\\workspace\\alias.docx");
  assert.equal(reopened.id, opened.id);
  assert.equal(reopened.rendererId, opened.rendererId);
  assert.equal(views.length, 1);
  assert.deepEqual(closedSessions, ["session-2"]);

  // Reclaiming does not approve or bypass the original dirty close guard.
  assert.equal(await host.close(reopened.id), false);
  assert.equal(closeGuardCalls, 2);
  allowClose = true;
  assert.equal(await host.close(reopened.id), true);
  assert.deepEqual(closedSessions, ["session-2", "session-1"]);
});

test("waits for an in-flight canceled close before reopening the same detached editor", async () => {
  let allowClose = false;
  let closeGuardCalls = 0;
  let enterGuard;
  let settleGuard;
  const guardEntered = new Promise((resolve) => {
    enterGuard = resolve;
  });
  const firstDecision = new Promise((resolve) => {
    settleGuard = resolve;
  });
  const { closedSessions, host, views } = harness({
    closeGuard: async () => {
      closeGuardCalls += 1;
      if (closeGuardCalls === 1) {
        enterGuard();
        return firstDecision;
      }
      return allowClose;
    },
  });
  const opened = await host.open("C:\\workspace\\one.docx");
  const closing = host.close(opened.id, { retainOnCancel: true });
  await guardEntered;

  // Reopening during the Save/Don't Save/Cancel prompt must wait. Otherwise
  // it creates a second lease, and that new tab can later skip the old dirty
  // lease's close guard.
  const reopening = host.open("C:\\workspace\\alias.docx");
  await Promise.resolve();
  settleGuard(false);
  assert.equal(await closing, false);

  const reopened = await reopening;
  assert.equal(reopened.id, opened.id);
  assert.equal(views.length, 1);
  assert.deepEqual(closedSessions, ["session-2"]);
  assert.equal(await host.closeMany([reopened.id]), false);
  assert.equal(closeGuardCalls, 2);

  allowClose = true;
  assert.equal(await host.closeMany([reopened.id]), true);
  assert.deepEqual(closedSessions, ["session-2", "session-1"]);
});

test("requires an explicit format close guard instead of silently discarding dirty edits", () => {
  assert.throws(
    () =>
      createCataOfficeEditorHost({
        fileSessions: {
          open: async () => undefined,
          load: async () => undefined,
          save: async () => undefined,
          close: () => false,
        },
        closeGuard: undefined,
      }),
    /close guard is invalid/u,
  );
});

test("updates BrowserView bounds when the Workbench preview container changes", async () => {
  const { children, host, views } = harness();
  const opened = await host.open("C:\\workspace\\one.docx");
  await host.show(opened.id, { x: 20, y: 32, width: 640, height: 480 });
  host.resize(opened.id, { x: 12, y: 20, width: 980, height: 720 });

  assert.equal(children.length, 1);
  assert.deepEqual(views[0].bounds, [
    { x: 20, y: 32, width: 640, height: 480 },
    { x: 12, y: 20, width: 980, height: 720 },
  ]);
});

test("ignores stale lease cleanup and resize after a shared editor changes preview owner", async () => {
  const { children, host, views } = harness();
  const first = await host.open("C:\\workspace\\one.docx");
  const second = await host.open("C:\\workspace\\alias.docx");

  await host.show(first.id, { x: 20, y: 32, width: 640, height: 480 });
  await host.show(second.id, { x: 60, y: 80, width: 900, height: 640 });

  assert.equal(host.hide(first.id), false);
  assert.equal(host.resize(first.id, { x: 1, y: 1, width: 1, height: 1 }), false);
  assert.equal(children.length, 1);
  assert.deepEqual(views[0].bounds, [
    { x: 20, y: 32, width: 640, height: 480 },
    { x: 60, y: 80, width: 900, height: 640 },
  ]);

  assert.equal(await host.close(second.id), true);
  assert.equal(children.length, 0);
  assert.equal(await host.close(first.id), true);
});

test("detaches the visible BrowserView when the Workbench renderer reloads or crashes", async () => {
  const { children, host, mainWindow } = harness();
  const bounds = { x: 20, y: 32, width: 640, height: 480 };
  const opened = await host.open("C:\\workspace\\one.docx");
  await host.show(opened.id, bounds);

  // Same-document and subframe navigations keep the React host, so the view stays.
  mainWindow.webContents.emit("did-start-navigation", {}, "url#hash", true, true);
  mainWindow.webContents.emit("did-start-navigation", {}, "url", false, false);
  assert.equal(children.length, 1);

  // A reload replaces the React tree without running preview cleanup.
  mainWindow.webContents.emit("did-start-navigation", {}, "url", false, true);
  assert.equal(children.length, 0);

  // The replacement renderer can open and show the same retained editor again.
  const reopened = await host.open("C:\\workspace\\one.docx");
  await host.show(reopened.id, bounds);
  assert.equal(children.length, 1);

  mainWindow.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(children.length, 0);
});

test("preflights all shared leases before closing tabs so a canceled dirty close leaves every lease intact", async () => {
  const calls = [];
  const { children, closedSessions, host } = harness({
    closeGuard: async (...args) => {
      calls.push(args);
      return false;
    },
  });
  const first = await host.open("C:\\workspace\\one.docx");
  const second = await host.open("C:\\workspace\\alias.docx");
  await host.show(second.id, { x: 60, y: 80, width: 900, height: 640 });

  assert.equal(await host.closeMany([first.id, second.id]), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "document");
  assert.equal(children.length, 1);
  assert.deepEqual(closedSessions, ["session-2"]);
  assert.equal(host.workspaceForWebContents(second.webContentsId)?.sessionId, second.fileId);
});

test("releases all selected shared leases after their one final-owner close guard approves", async () => {
  const { closedSessions, host } = harness();
  const first = await host.open("C:\\workspace\\one.docx");
  const second = await host.open("C:\\workspace\\alias.docx");

  assert.equal(await host.closeMany([first.id, second.id]), true);
  assert.deepEqual(closedSessions, ["session-2", "session-1"]);
  assert.equal(host.workspaceForWebContents(second.webContentsId), null);
});

test("read-only leases cannot reuse writable editors or save and close without a dirty prompt", async () => {
  let prompts = 0;
  const h = harness({ closeGuard: async () => { prompts++; return true; } });
  const edit = await h.host.open("/workspace/one.xlsx");
  const source = await h.host.open("/workspace/one.xlsx", { readOnly: true, anchor: { sheet: "Source", row: 8, column: 3 } });
  assert.notEqual(edit.webContentsId, source.webContentsId);
  assert.deepEqual(h.host.workspaceForWebContents(source.webContentsId).anchor, { sheet: "Source", row: 8, column: 3 });
  await assert.rejects(h.host.saveForWebContents(source.webContentsId, { expectedRevision: 0, bytes: Buffer.from("PK\x03\x04source") }), /read-only/);
  assert.equal(await h.host.requestClose(source.id), true);
  await h.host.close(source.id);
  assert.equal(prompts, 0);
});

test("navigating sources reuses one readonly view, and inactive leases retain their own location", async () => {
  const h = harness();
  const a = await h.host.open("/workspace/one.xlsx", { readOnly: true, anchor: { row: 2, column: 4 } });
  const b = await h.host.open("/workspace/one.xlsx", { readOnly: true, anchor: { row: 3, column: 5 } });
  assert.equal(a.webContentsId, b.webContentsId);
  const bounds = { x: 0, y: 0, width: 800, height: 600 };
  await h.host.show(a.id, bounds);
  h.host.navigate(a.id, { row: 9, column: 6 });
  assert.deepEqual(h.host.workspaceForWebContents(a.webContentsId).anchor, { row: 9, column: 6 });
  await h.host.show(b.id, bounds);
  assert.deepEqual(h.host.workspaceForWebContents(b.webContentsId).anchor, { row: 3, column: 5 });
  await h.host.show(a.id, bounds);
  assert.deepEqual(h.host.workspaceForWebContents(a.webContentsId).anchor, { row: 9, column: 6 });
  assert.throws(() => h.host.navigate(a.id, { row: -1 }), /Invalid Office source/);
});

test("paragraph and element quotes reach the same readonly editor without reopening it", async () => {
  const h = harness();
  const opened = await h.host.open("/workspace/source.docx", { readOnly: true, anchor: { page: 2, quote: "Email SLA 91.7%" } });
  await h.host.show(opened.id, { x: 0, y: 0, width: 800, height: 600 });
  h.host.navigate(opened.id, { page: 3, quote: "Sources and assumptions" });
  assert.deepEqual(h.host.workspaceForWebContents(opened.webContentsId).anchor, { page: 3, quote: "Sources and assumptions" });
  assert.equal(h.views.length, 1);
  for (const quote of ["", " ", "x".repeat(2001), 123]) {
    assert.throws(() => h.host.navigate(opened.id, { quote }), /Invalid Office source/);
  }
});


test("notifies Workbench after each successful shared-file save with only Host-owned identities", async () => {
  const { host, mainWindow } = harness();
  const first = await host.open("/workspace/one.docx");
  const second = await host.open("/workspace/alias.docx");
  for (const expectedRevision of [0, 1]) {
    await host.saveForWebContents(first.webContentsId, {
      expectedRevision, bytes: Buffer.from("PK\x03\x04edited"),
    });
  }
  assert.deepEqual(mainWindow.webContents.sent, [1, 2].map((revision) => [
    "cata-office:file-saved",
    { filePath: "/workspace/one.docx", fileId: first.fileId, revision, refreshContexts: [] },
  ]));
  await assert.rejects(host.saveForWebContents(first.webContentsId, {
    expectedRevision: 0, bytes: Buffer.from("PK\x03\x04stale"),
  }), /stale/);
  const readOnly = await host.open("/workspace/one.docx", { readOnly: true });
  await assert.rejects(host.saveForWebContents(readOnly.webContentsId, {
    expectedRevision: 0, bytes: Buffer.from("PK\x03\x04readonly"),
  }), /read-only/);
  assert.equal(mainWindow.webContents.sent.length, 2);
});


test("notifies a save completed by the final shared lease's close guard before destroying it", async () => {
  const { host, mainWindow } = harness({
    closeGuard: async (_kind, contents) => {
      await host.saveForWebContents(contents.id, {
        expectedRevision: 0, bytes: Buffer.from("PK\x03\x04close-save"),
      });
      return true;
    },
  });
  const first = await host.open("/workspace/one.docx", undefined, "context-a");
  const second = await host.open("/workspace/alias.docx", undefined, "context-b");
  assert.equal(await host.closeMany([first.id, second.id]), true);
  assert.deepEqual(mainWindow.webContents.sent, [["cata-office:file-saved", {
    filePath: "/workspace/one.docx", fileId: first.fileId, revision: 1, refreshContexts: ["context-a", "context-b"],
  }]]);
  assert.equal(host.workspaceForWebContents(first.webContentsId), null);
});


test("does not notify a replacement context after the saving editor was closed", async () => {
  const saving = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { host, mainWindow } = harness({ afterSave: () => {
    saving.resolve();
    return resume.promise;
  } });
  const opened = await host.open("/workspace/one.docx");
  const pending = host.saveForWebContents(opened.webContentsId, {
    expectedRevision: 0, bytes: Buffer.from("PK\x03\x04saved"),
  });
  await saving.promise;
  await host.closeAll({ force: true });
  resume.resolve();
  assert.equal((await pending).revision, 1);
  assert.deepEqual(mainWindow.webContents.sent, []);
});

test("a lost Workbench notification does not report a committed save as failed", async () => {
  const { host, mainWindow, saves } = harness();
  const opened = await host.open("/workspace/one.docx");
  mainWindow.webContents.send = () => { throw new Error("renderer exited"); };
  assert.equal((await host.saveForWebContents(opened.webContentsId, {
    expectedRevision: 0, bytes: Buffer.from("PK\x03\x04saved"),
  })).revision, 1);
  assert.equal(saves.length, 1);
});


test("save notifications retain their starting context when a detached lease is reclaimed", async () => {
  const saving = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { host, mainWindow } = harness({ closeGuard: async () => false, afterSave: () => {
    saving.resolve();
    return resume.promise;
  } });
  const opened = await host.open("/workspace/one.docx", undefined, "old-authority");
  const pending = host.saveForWebContents(opened.webContentsId, {
    expectedRevision: 0, bytes: Buffer.from("saved"),
  });
  await saving.promise;
  assert.equal(await host.close(opened.id, { retainOnCancel: true }), false);
  const reopened = await host.open("/workspace/one.docx", undefined, "new-authority");
  assert.equal(reopened.id, opened.id);
  resume.resolve();
  await pending;
  assert.deepEqual(mainWindow.webContents.sent[0][1].refreshContexts, ["old-authority"]);
  await host.saveForWebContents(reopened.webContentsId, {
    expectedRevision: 1, bytes: Buffer.from("new save"),
  });
  assert.deepEqual(mainWindow.webContents.sent[1][1].refreshContexts, ["new-authority"]);
});
