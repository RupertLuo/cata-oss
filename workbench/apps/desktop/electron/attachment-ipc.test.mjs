import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { registerAttachmentIpc } from "./attachment-ipc.mjs";

const fileMetadata = (size = 5) => ({
  isDirectory: () => false,
  isFile: () => true,
  isSymbolicLink: () => false,
  mtimeMs: 7,
  size,
});

const directoryMetadata = () => ({
  isDirectory: () => true,
  isFile: () => false,
  isSymbolicLink: () => false,
  mtimeMs: 7,
  size: 0,
});

function harness(overrides = {}) {
  const handlers = new Map();
  const failures = [];
  const bestEffortFailures = [];
  const writerChannels = [];
  const clipboardWrites = [];
  const shownPaths = [];
  const openedPaths = [];
  const writes = [];
  const createdDirectories = [];
  const metadata = new Map();
  const directoryEntries = new Map();
  const canonicalPaths = new Map();
  const fs = {
    lstat: async (filePath) => {
      if (!metadata.has(filePath)) throw new Error(`missing: ${filePath}`);
      return metadata.get(filePath);
    },
    mkdir: async (filePath, options) => { createdDirectories.push([filePath, options]); },
    readFile: async () => Buffer.from("image"),
    readdir: async (filePath) => directoryEntries.get(filePath) ?? [],
    realpath: async (filePath) => canonicalPaths.get(filePath) ?? filePath,
    writeFile: async (filePath, bytes, options) => {
      writes.push([filePath, bytes, options]);
      metadata.set(filePath, fileMetadata(bytes.length));
    },
    ...overrides.fs,
  };
  const nativeImage = {
    createFromPath: () => ({
      getSize: () => ({ height: 80, width: 160 }),
      isEmpty: () => false,
      resize: ({ height, width }) => ({
        getSize: () => ({ height, width }),
        isEmpty: () => false,
        toDataURL: () => "data:image/png;base64,dGh1bWI=",
      }),
    }),
    ...overrides.nativeImage,
  };
  registerAttachmentIpc({
    attachmentAdmissionLimits: overrides.attachmentAdmissionLimits,
    clipboard: { writeImage: (image) => clipboardWrites.push(image) },
    createRequestId: () => "request-id",
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      ...overrides.dialog,
    },
    fs,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    maxAttachmentFileBytes: overrides.maxAttachmentFileBytes,
    nativeBestEffortFailure: (...args) => bestEffortFailures.push(args),
    nativeFailed: (operation, code, error, authorizedPaths = []) => {
      const result = {
        status: "failed",
        operation,
        code,
        error: error.message,
        authorizedPaths,
      };
      failures.push(result);
      return result;
    },
    nativeFailure: (operation, code, error, authorizedPaths = []) => ({
      operation,
      code,
      diagnostic: { rawMessage: error.message },
      authorizedPaths,
    }),
    nativeImage,
    readBoundedFile: async (filePath, maxBytes) => {
      const file = await fs.lstat(filePath);
      if (file.size > maxBytes) throw new Error("file exceeds the byte limit");
      const bytes = await fs.readFile(filePath);
      return { canonical: filePath, bytes };
    },
    runHostFileWriter: (channel, operation) => {
      writerChannels.push(channel);
      return operation();
    },
    shell: {
      openPath: async (filePath) => { openedPaths.push(filePath); return ""; },
      showItemInFolder: (filePath) => shownPaths.push(filePath),
      ...overrides.shell,
    },
    tempRoot: () => "/tmp",
  });
  return {
    bestEffortFailures,
    canonicalPaths,
    clipboardWrites,
    createdDirectories,
    directoryEntries,
    failures,
    fs,
    handlers,
    metadata,
    openedPaths,
    shownPaths,
    writerChannels,
    writes,
  };
}

test("registers the complete attachment IPC surface", () => {
  const { handlers } = harness();
  assert.deepEqual([...handlers.keys()], [
    "dialog:pick-turn-attachments",
    "dialog:pick-turn-attachment-directories",
    "attachment:inspect",
    "attachment:inspect-batch",
    "attachment:thumbnail",
    "attachment:copy-image",
    "attachment:open",
    "attachment:reveal",
  ]);
});

test("rejects an oversized directory without following symlinks", async () => {
  const root = "/attachments";
  const fixture = harness();
  fixture.metadata.set(root, directoryMetadata());
  fixture.directoryEntries.set(root, [
    {
      name: "00-link",
      isDirectory: () => false,
      isFile: () => false,
      isSymbolicLink: () => true,
    },
    ...Array.from({ length: 35 }, (_, index) => ({
      name: `${String(34 - index).padStart(2, "0")}${index % 2 ? ".png" : ".txt"}`,
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
    })),
  ]);
  for (const entry of fixture.directoryEntries.get(root)) {
    if (entry.isFile()) fixture.metadata.set(path.join(root, entry.name), fileMetadata());
  }

  const result = await fixture.handlers.get("attachment:inspect")({}, { path: root });

  assert.equal(result.code, "attachment_count_limit_exceeded");
});

test("preserves a partial selection failure instead of hiding unreadable attachments", async () => {
  const good = "/attachments/good.txt";
  const bad = "/attachments/bad.txt";
  const fixture = harness({
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [good, bad] }),
    },
  });
  fixture.metadata.set(good, fileMetadata());

  const result = await fixture.handlers.get("dialog:pick-turn-attachments")();

  assert.equal(result.status, "failed");
  assert.equal(result.code, "attachment_inspect_partial_failed");
  assert.equal(result.diagnostic.rawMessage, `missing: ${bad}`);
});

test("omits eager previews instead of rejecting files when their byte budgets are exhausted", async () => {
  let reads = 0;
  const limits = {
    maxAggregateBytes: 5,
    maxConcurrent: 2,
    maxCount: 2,
    maxInFlightBytes: 4,
    maxItemBytes: 4,
  };
  const fixture = harness({
    attachmentAdmissionLimits: limits,
    dialog: {
      showOpenDialog: async () => ({
        canceled: false,
        filePaths: ["/attachments/a.png", "/attachments/b.png"],
      }),
    },
    fs: { readFile: async () => { reads += 1; return Buffer.alloc(3); } },
  });
  fixture.metadata.set("/attachments/a.png", fileMetadata(3));
  fixture.metadata.set("/attachments/b.png", fileMetadata(3));

  const aggregate = await fixture.handlers.get("dialog:pick-turn-attachments")();
  assert.equal(aggregate.length, 2);
  assert.equal(aggregate.filter((file) => file.previewUrl).length, 1);
  assert.equal(reads, 1);

  fixture.metadata.set("/attachments/a.png", fileMetadata(5));
  fixture.metadata.set("/attachments/b.png", fileMetadata(0));
  const item = await fixture.handlers.get("dialog:pick-turn-attachments")();
  assert.equal(item.length, 2);
  assert.equal(item.filter((file) => file.previewUrl).length, 0);
  assert.equal(reads, 1);
});

test("keeps every file when a batch exceeds the optional preview budget", async () => {
  let reads = 0;
  const fixture = harness({
    attachmentAdmissionLimits: {
      maxAggregateBytes: 5,
      maxConcurrent: 2,
      maxCount: 2,
      maxInFlightBytes: 4,
      maxItemBytes: 4,
    },
    fs: { readFile: async () => { reads += 1; return Buffer.alloc(3); } },
  });
  fixture.metadata.set("/attachments/a.png", fileMetadata(3));
  fixture.metadata.set("/attachments/b.png", fileMetadata(3));

  const result = await fixture.handlers.get("attachment:inspect-batch")({}, {
    paths: ["/attachments/a.png", "/attachments/b.png"],
  });

  assert.equal(result.length, 2);
  assert.equal(result.filter((file) => file.previewUrl).length, 1);
  assert.equal(reads, 1);
});

test("rejects too many picked paths without filesystem inspection", async () => {
  let stats = 0;
  const fixture = harness({
    attachmentAdmissionLimits: {
      maxAggregateBytes: 10,
      maxConcurrent: 2,
      maxCount: 1,
      maxInFlightBytes: 10,
      maxItemBytes: 10,
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: ["/a", "/b"] }),
    },
    fs: { lstat: async () => { stats += 1; return fileMetadata(); } },
  });

  const result = await fixture.handlers.get("dialog:pick-turn-attachments")();
  assert.equal(result.code, "attachment_count_limit_exceeded");
  assert.equal(stats, 0);
});

test("falls back after native thumbnail decoding fails and records both failure paths", async () => {
  const imagePath = "/attachments/photo.png";
  const fixture = harness({
    nativeImage: {
      createThumbnailFromPath: async () => { throw new Error("native decoder failed"); },
    },
  });
  fixture.metadata.set(imagePath, fileMetadata());

  const result = await fixture.handlers.get("attachment:thumbnail")({}, { path: imagePath });

  assert.equal(result.previewUrl, "data:image/png;base64,dGh1bWI=");
  assert.deepEqual(result.width, 160);
  assert.deepEqual(result.height, 80);
  assert.equal(fixture.bestEffortFailures.length, 1);
  assert.deepEqual(fixture.bestEffortFailures[0].slice(0, 2), [
    "attachment.thumbnail.native",
    "attachment_thumbnail_native_failed",
  ]);
  assert.equal(fixture.bestEffortFailures[0][3].message, "native decoder failed");
  assert.deepEqual(fixture.bestEffortFailures[0][4], [imagePath]);

  const unavailable = await fixture.handlers.get("attachment:thumbnail")({}, { path: "relative" });
  assert.equal(unavailable, null);
  assert.equal(fixture.bestEffortFailures.length, 2);
  assert.deepEqual(fixture.bestEffortFailures[1].slice(0, 2), [
    "attachment.thumbnail",
    "attachment_thumbnail_failed",
  ]);
  assert.equal(fixture.bestEffortFailures[1][3].message, "attachment path must be absolute");
  assert.deepEqual(fixture.bestEffortFailures[1][4], ["relative"]);
});

test("keeps copy, blocked open, successful open, and reveal policies", async () => {
  const imagePath = "/attachments/photo.png";
  const blockedPath = "/attachments/run.exe";
  const documentPath = "/attachments/report.pdf";
  const fixture = harness();
  fixture.metadata.set(imagePath, fileMetadata());
  fixture.metadata.set(blockedPath, fileMetadata());
  fixture.metadata.set(documentPath, fileMetadata());

  assert.deepEqual(
    await fixture.handlers.get("attachment:copy-image")({}, { path: imagePath }),
    { status: "copied" },
  );
  assert.equal(fixture.clipboardWrites.length, 1);

  const blocked = await fixture.handlers.get("attachment:open")({}, { path: blockedPath });
  assert.equal(blocked.code, "attachment_open_blocked");
  assert.deepEqual(fixture.openedPaths, []);

  assert.deepEqual(
    await fixture.handlers.get("attachment:open")({}, { path: documentPath }),
    { status: "opened" },
  );
  assert.deepEqual(fixture.openedPaths, [documentPath]);

  assert.deepEqual(
    await fixture.handlers.get("attachment:reveal")({}, { path: documentPath }),
    { status: "shown" },
  );
  assert.deepEqual(fixture.shownPaths, [documentPath]);
});
