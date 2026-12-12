// Core regression: real preload VM -> sender-bound Main IPC -> isolated staging files.
// Run: node --test apps/desktop/electron/preload-file-import.test.mjs
// Does not start Core or prove native OS drop/clipboard event delivery.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { registerFileImportIpc, FILE_IMPORT_CHUNK_BYTES } from "./file-import-ipc.mjs";
import { createPptProFileImportHandlers } from "./ppt-pro-file-import.mjs";

async function harness(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-file-transfer-test-"));
  const handlers = new Map();
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const event = { sender, senderFrame: { processId: 1, routingId: 1 } };
  const calls = [];
  let writers = 0;
  const accepted = [];
  const imports = registerFileImportIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    tempRoot: () => root,
    runHostFileWriter: async (_operation, task) => { writers++; try { return await task(); } finally { writers--; } },
    nativeFailed: (_operation, code, error) => ({ status: "failed", code, message: error.message }),
    validatePptPro: createPptProFileImportHandlers({ cleanupStaleFiles: async () => {} }).validateImport,
    consumeAttachments: async (files) => {
      for (const file of files) assert.equal((await stat(file.path)).size, file.size);
      accepted.push(...files);
      return files.map((file) => ({ name: file.name, path: file.path, kind: "file" }));
    },
    consumePptPro: async (file, kind) => ({ id: "file-test", name: file.name, kind, sizeBytes: (await stat(file.path)).size }),
    ...overrides,
  });
  t.after(async () => { await imports.dispose(); await rm(root, { recursive: true, force: true }); });
  let bridge;
  const invoke = async (channel, request) => {
    calls.push(channel);
    if (!handlers.has(channel)) return undefined;
    return handlers.get(channel)(event, request);
  };
  vm.runInNewContext(await readFile(new URL("./preload.cjs", import.meta.url), "utf8"), {
    Buffer, Promise, process,
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      webUtils: { getPathForFile: (file) => file.path ?? "" },
      ipcRenderer: { invoke, on() {}, send() {} },
    }),
  });
  return { root, bridge, invoke, handlers, event, calls, accepted, writers: () => writers };
}

function virtualFile(name, size, observed = []) {
  return {
    name, size, type: "application/octet-stream",
    arrayBuffer: () => assert.fail("whole-file reads must never occur"),
    slice: (start, end) => ({ arrayBuffer: async () => {
      observed.push(end - start);
      assert.ok(end - start <= FILE_IMPORT_CHUNK_BYTES);
      return new Uint8Array(end - start).fill(97).buffer;
    } }),
  };
}

test("streams pathless archives beyond both old file limits and the aggregate limit", async (t) => {
  const h = await harness(t);
  const reads = [];
  const files = [virtualFile("资料.zip", 129 * 1024 * 1024, reads), virtualFile("archive.7z", 128 * 1024 * 1024, reads)];
  const result = await h.bridge.importTurnAttachments(files);
  assert.equal(result.length, 2);
  assert.equal(reads.reduce((sum, n) => sum + n, 0), 257 * 1024 * 1024);
  assert.equal(Math.max(...reads), FILE_IMPORT_CHUNK_BYTES);
  assert.equal(h.calls.filter((c) => c === "file-import:complete").length, 1);
  assert.equal(h.writers(), 0);
});

test("PPT uses the same chunk channel and removes staging after the backend owns the file", async (t) => {
  const h = await harness(t);
  const result = await h.bridge.importPptProFile(virtualFile("large.pptx", 101 * 1024 * 1024), "source");
  assert.equal(result.sizeBytes, 101 * 1024 * 1024);
  assert.deepEqual(await readdir(path.join(h.root, "Catalyst", "file-imports")), []);
  assert.equal(h.writers(), 0);
});

test("Main rejects invalid PPT metadata before reading or staging payloads", async (t) => {
  const h = await harness(t);
  for (const [name, size, kind] of [
    ["large.7z", 8 * 1024 ** 3, "reference"],
    ["document.pdf", 1, "source"],
    ["empty.pptx", 0, "template"],
  ]) {
    const result = await h.invoke("file-import:begin", {
      purpose: "ppt-pro", kind, files: [{ name, size, mimeType: "" }],
    });
    assert.equal(result.status, "failed");
  }
  assert.deepEqual(await readdir(h.root), []);
  assert.equal(h.writers(), 0);
});

test("a later read failure aborts the entire batch and releases the writer", async (t) => {
  const h = await harness(t);
  const broken = virtualFile("broken.bin", 1);
  broken.slice = () => ({ arrayBuffer: async () => { throw new Error("source disappeared"); } });
  await assert.rejects(h.bridge.importTurnAttachments([virtualFile("first.bin", 3), broken]), /source disappeared/);
  assert.equal(h.accepted.length, 0);
  assert.deepEqual(await readdir(path.join(h.root, "Catalyst", "file-imports")), []);
  assert.equal(h.writers(), 0);
});

const requestFor = (size = 3) => ({
  purpose: "attachments", files: [{ name: "file.bin", size, mimeType: "" }],
});

test("binds import IDs to their originating sender and frame", async (t) => {
  const h = await harness(t);
  const { id } = await h.invoke("file-import:begin", requestFor());
  assert.equal(h.writers(), 1);
  for (const foreign of [
    { ...h.event, sender: new EventEmitter() },
    { ...h.event, senderFrame: { processId: 1, routingId: 2 } },
  ]) {
    assert.equal((await h.handlers.get("file-import:abort")(foreign, { id })).status, "failed");
    assert.equal((await h.handlers.get("file-import:append")(foreign, {
      id, index: 0, offset: 0, contentBase64: "YWJj",
    })).status, "failed");
  }
  assert.equal(h.writers(), 1);
  await h.invoke("file-import:append", { id, index: 0, offset: 0, contentBase64: "YWJj" });
  const [result] = await h.invoke("file-import:complete", { id });
  assert.equal(await readFile(result.path, "utf8"), "abc");
  assert.equal(h.writers(), 1);
  await h.invoke("file-import:retain", { id });
  assert.equal(h.writers(), 0);
});

test("invalid, oversized, repeated chunks and incomplete completion discard the entire staging batch", async (t) => {
  const h = await harness(t);
  for (const chunk of [
    { offset: 1, contentBase64: "YWJj" },
    { offset: 0, contentBase64: "!invalid" },
    { offset: 0, contentBase64: Buffer.alloc(FILE_IMPORT_CHUNK_BYTES + 1).toString("base64") },
  ]) {
    const { id } = await h.invoke("file-import:begin", requestFor());
    assert.equal((await h.invoke("file-import:append", { id, index: 0, ...chunk })).status, "failed");
    assert.deepEqual(await readdir(path.join(h.root, "Catalyst", "file-imports")), []);
  }
  const { id } = await h.invoke("file-import:begin", requestFor());
  assert.equal((await h.invoke("file-import:complete", { id })).status, "failed");
  const next = await h.invoke("file-import:begin", requestFor());
  await h.invoke("file-import:append", { id: next.id, index: 0, offset: 0, contentBase64: "YWJj" });
  assert.equal((await h.invoke("file-import:append", { id: next.id, index: 0, offset: 0, contentBase64: "YWJj" })).status, "failed");
  assert.equal(h.writers(), 0);
  assert.equal(h.accepted.length, 0);
});

test("empty files and same names are preserved, with no extension filtering", async (t) => {
  const h = await harness(t);
  const result = await h.bridge.importTurnAttachments([
    virtualFile("data.custom", 0), virtualFile("data.custom", 3), virtualFile("no-extension", 2),
  ]);
  assert.equal(result.length, 3);
  assert.notEqual(result[0].path, result[1].path);
  assert.equal(await readFile(result[1].path, "utf8"), "aaa");
});

test("paste snapshots image bytes even if a path exists, while drop keeps the path", async (t) => {
  const h = await harness(t);
  const source = { ...virtualFile("image.png", 3), path: "/clipboard/image.png", type: "image/png" };
  h.handlers.set("attachment:inspect-batch", async (_event, request) => request.paths.map((p) => ({ path: p })));
  const pasted = await h.bridge.importTurnAttachments([source], "paste");
  assert.notEqual(pasted[0].path, source.path);
  assert.equal(await readFile(pasted[0].path, "utf8"), "aaa");
  const dropped = await h.bridge.importTurnAttachments([source]);
  assert.equal(dropped[0].path, source.path);
});

test("navigation, renderer failure, destruction and idle expiry release incomplete sessions", async (t) => {
  const h = await harness(t, { idleTimeoutMs: 15 });
  for (const name of ["did-start-navigation", "render-process-gone", "destroyed", "timeout"]) {
    const { id } = await h.invoke("file-import:begin", requestFor());
    if (name !== "timeout") h.event.sender.emit(name, {}, "about:blank", false, true);
    // The timeout cleanup is asynchronous; this bounded wait is local test synchronization.
    for (let i = 0; h.writers() !== 0 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(h.writers(), 0, name);
    assert.equal((await h.invoke("file-import:complete", { id })).status, "failed");
    assert.deepEqual(await readdir(path.join(h.root, "Catalyst", "file-imports")), []);
  }
});

test("limits simultaneous sessions without imposing a declared-byte ceiling and recovers after abort", async (t) => {
  const h = await harness(t, { maxSessions: 1 });
  const first = await h.invoke("file-import:begin", requestFor(8 * 1024 ** 3));
  assert.equal(typeof first.id, "string");
  assert.equal((await h.invoke("file-import:begin", requestFor())).status, "failed");
  await h.invoke("file-import:abort", { id: first.id });
  const next = await h.invoke("file-import:begin", requestFor());
  assert.equal(typeof next.id, "string");
  await h.invoke("file-import:abort", { id: next.id });
  assert.equal(h.writers(), 0);
});

test("serializes concurrent imports and releases the queue after a failed read", async (t) => {
  const h = await harness(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = virtualFile("first.zip", 1);
  first.slice = () => ({ arrayBuffer: async () => {
    started.resolve(); await release.promise; throw new Error("read failed");
  } });
  const importing = h.bridge.importTurnAttachments([first]);
  const rejected = assert.rejects(importing, /read failed/);
  await started.promise;
  const reads = [];
  const queued = h.bridge.importTurnAttachments([virtualFile("second.zip", 3, reads)]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, []);
  release.resolve();
  await rejected;
  assert.equal((await queued)[0].name, "second.zip");
  assert.deepEqual(reads, [3]);
  assert.equal(h.writers(), 0);
});

test("a rejected or partial consumer result cleans every staged file", async (t) => {
  for (const consumeAttachments of [async () => [], async () => { throw new Error("inspection failed"); }]) {
    const h = await harness(t, { consumeAttachments });
    const result = await h.bridge.importTurnAttachments([virtualFile("data.zip", 3)]);
    assert.equal(result.status, "failed");
    assert.deepEqual(await readdir(path.join(h.root, "Catalyst", "file-imports")), []);
    assert.equal(h.writers(), 0);
  }
});

test("bounds queued file references before reading them and recovers after release", async (t) => {
  const h = await harness(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = virtualFile("first.zip", 1);
  first.slice = () => ({ arrayBuffer: async () => {
    started.resolve(); await release.promise; return new Uint8Array([97]).buffer;
  } });
  const importing = h.bridge.importTurnAttachments([first]);
  await started.promise;
  const reads = [];
  const rejected = await h.bridge.importTurnAttachments(Array.from(
    { length: 32 }, (_, index) => virtualFile(`queued-${index}.zip`, 1, reads),
  ));
  assert.equal(rejected.code, "attachment_admission_overloaded");
  assert.deepEqual(reads, []);
  release.resolve();
  await importing;
  assert.equal((await h.bridge.importTurnAttachments([virtualFile("retry.zip", 1)]))[0].name, "retry.zip");
});


test("cancelling a stalled chunk stops further reads and lets the next import run", async (t) => {
  const h = await harness(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let reads = 0;
  const file = virtualFile("cancel.zip", FILE_IMPORT_CHUNK_BYTES * 2);
  file.slice = () => ({ arrayBuffer: () => { reads++; started.resolve(); return release.promise; } });
  const pending = h.bridge.importTurnAttachments([file], "paste", "cancel-active");
  const rejected = assert.rejects(pending, /cancelled/);
  await started.promise;
  await h.bridge.cancelAttachmentImport("cancel-active");
  await rejected;
  assert.equal(h.writers(), 0);
  assert.deepEqual(await readdir(path.join(h.root, "Catalyst", "file-imports")), []);
  assert.equal((await h.bridge.importTurnAttachments([virtualFile("next.zip", 3)]))[0].name, "next.zip");
  release.resolve(new Uint8Array(FILE_IMPORT_CHUNK_BYTES).buffer);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
});

test("cancelling queued files releases their queue budget before the active read finishes", async (t) => {
  const h = await harness(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = virtualFile("first.zip", 1);
  first.slice = () => ({ arrayBuffer: () => { started.resolve(); return release.promise; } });
  const active = h.bridge.importTurnAttachments([first]);
  await started.promise;
  const reads = [];
  const queued = h.bridge.importTurnAttachments(Array.from({ length: 31 }, () => virtualFile("cancel.zip", 1, reads)), "drop", "cancel-queue");
  const rejected = assert.rejects(queued, /cancelled/);
  await h.bridge.cancelAttachmentImport("cancel-queue");
  await rejected;
  const next = h.bridge.importTurnAttachments(Array.from({ length: 31 }, () => virtualFile("next.zip", 1)));
  release.resolve(new Uint8Array([97]).buffer);
  await active;
  assert.equal((await next).length, 31);
  assert.deepEqual(reads, []);
});

test("draft receipt discards unclaimed files but retained references survive renderer exit", async (t) => {
  const h = await harness(t);
  const [discarded] = await h.bridge.importTurnAttachments([virtualFile("discard.zip", 3)], "drop", "discard");
  assert.equal(h.writers(), 1);
  await h.bridge.finishAttachmentImport("discard", false);
  await assert.rejects(stat(discarded.path), { code: "ENOENT" });
  assert.equal(h.writers(), 0);
  const [kept] = await h.bridge.importTurnAttachments([virtualFile("keep.zip", 3)], "drop", "keep");
  await h.bridge.finishAttachmentImport("keep", true);
  h.event.sender.emit("destroyed");
  await h.bridge.cancelAttachmentImport("keep");
  assert.equal(await readFile(kept.path, "utf8"), "aaa");
  assert.equal(h.writers(), 0);
});

test("finished but unaccepted staging expires and cannot be retained by another frame", async (t) => {
  const h = await harness(t, { idleTimeoutMs: 15 });
  const { id } = await h.invoke("file-import:begin", requestFor());
  await h.invoke("file-import:append", { id, index: 0, offset: 0, contentBase64: "YWJj" });
  const [file] = await h.invoke("file-import:complete", { id });
  const result = await h.handlers.get("file-import:retain")({ ...h.event, senderFrame: { processId: 9, routingId: 9 } }, { id });
  assert.equal(result.status, "failed");
  for (let i = 0; h.writers() !== 0 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(h.writers(), 0);
  await assert.rejects(stat(file.path), { code: "ENOENT" });
});

test("PPT handoff renames already hashed staging and retains its source on ambiguous Backend failure", async (t) => {
  for (const ambiguous of [false, true]) {
    let host, originalInode, originalPath, backendPath;
    const h = await harness(t, { consumePptPro: async (file, kind) => {
      originalPath = file.path;
      originalInode = (await stat(file.path)).ino;
      return host.importStagedFile(file, kind);
    } });
    host = createPptProFileImportHandlers({
      tempRoot: h.root, cleanupStaleFiles: async () => {}, createRequestId: () => "request",
      stageLocalFile: () => assert.fail("pathless staging must not be copied again"),
      requestLocalBackend: async (request) => {
        const metadata = JSON.parse(Buffer.from(request.body, "base64").toString());
        backendPath = metadata.path;
        assert.equal((await stat(backendPath)).ino, originalInode);
        await assert.rejects(stat(originalPath), { code: "ENOENT" });
        assert.equal(metadata.sha256, createHash("sha256").update(await readFile(backendPath)).digest("hex"));
        assert.equal(metadata.sizeBytes, FILE_IMPORT_CHUNK_BYTES + 7);
        if (ambiguous) throw new Error("backend transport interrupted");
        return { status: 201, body: Buffer.from(JSON.stringify({ id: "file-test", name: metadata.name })).toString("base64") };
      },
    });
    const importing = h.bridge.importPptProFile(virtualFile("source.pptx", FILE_IMPORT_CHUNK_BYTES + 7), "source");
    if (ambiguous) {
      await assert.rejects(importing, /backend transport interrupted/);
      assert.equal((await stat(backendPath)).size, FILE_IMPORT_CHUNK_BYTES + 7);
    } else {
      assert.equal((await importing).id, "file-test");
      await assert.rejects(stat(backendPath), { code: "ENOENT" });
    }
    assert.deepEqual(await readdir(path.join(h.root, "Catalyst", "file-imports")), []);
    assert.equal(h.writers(), 0);
  }
});


test("failed or malformed draft receipts discard unaccepted staging", async (t) => {
  for (const receipt of [{ status: "failed", message: "retention failed" }, undefined]) {
    const h = await harness(t);
    const [file] = await h.bridge.importTurnAttachments([virtualFile("unclaimed.zip", 3)], "drop", "receipt");
    h.handlers.set("file-import:retain", async () => receipt);
    if (receipt) assert.equal((await h.bridge.finishAttachmentImport("receipt", true)).status, "failed");
    else await assert.rejects(h.bridge.finishAttachmentImport("receipt", true), /receipt is invalid/);
    await assert.rejects(stat(file.path), { code: "ENOENT" });
    assert.equal(h.writers(), 0);
  }
});
