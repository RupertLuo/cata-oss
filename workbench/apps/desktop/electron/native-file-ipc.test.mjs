import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BLOCKED_ARTIFACT_OPEN_EXTENSIONS,
  createOpenFileWithSystemDialog,
  registerNativeFileIpc,
  safeArtifactName,
  validAttachmentBase64,
  validArtifactBase64,
} from "./native-file-ipc.mjs";
import { readBoundedRegularFile } from "./readable-file.mjs";

const CHANNELS = [
  "artifact:save",
  "dialog:save-artifact",
  "artifact:open",
  "file:read-bytes",
  "file:copy-path",
  "file:copy-content",
  "file:open-with",
  "dialog:save-recording",
];

function createHarness(overrides = {}) {
  const handlers = new Map();
  const clipboardWrites = [];
  const hostWrites = [];
  const opened = [];
  const telemetry = [];
  const savePaths = [...(overrides.savePaths ?? [])];
  const harness = {
    clipboard: {
      writeImage: (value) => clipboardWrites.push(["image", value]),
      writeText: (value) => clipboardWrites.push(["text", value]),
    },
    dialog: {
      showSaveDialog: async () => {
        const filePath = savePaths.shift();
        return filePath ? { canceled: false, filePath } : { canceled: true };
      },
    },
    electronVendorProvider: () => null,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    nativeFailed: (operation, code, error, authorizedPaths = []) => ({
      status: "failed",
      operation,
      code,
      error: error.message,
      authorizedPaths,
    }),
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    openFileWithSystemDialog: async () => true,
    runHostFileWriter: async (operation, task) => {
      hostWrites.push(operation);
      return task();
    },
    shell: {
      openPath: async (filePath) => {
        opened.push(filePath);
        return "";
      },
    },
    recordTelemetry: (event) => telemetry.push(event),
    ...overrides,
  };
  registerNativeFileIpc(harness);
  return {
    clipboardWrites,
    handlers,
    hostWrites,
    invoke: (channel, request) => handlers.get(channel)({}, request),
    opened,
    telemetry,
  };
}

test("registers the complete native file surface behind the supplied IPC facade", () => {
  const { handlers } = createHarness();
  assert.deepEqual([...handlers.keys()], CHANNELS);
});

test("keeps filename, base64, and executable-extension policy", () => {
  assert.equal(safeArtifactName("../bad:name.txt..."), "bad_name.txt");
  assert.equal(validArtifactBase64("dGVzdA=="), true);
  assert.equal(validArtifactBase64("A="), false);
  assert.equal(validArtifactBase64("AB=="), false);
  assert.equal(validArtifactBase64("AAF="), false);
  assert.equal(validArtifactBase64("not base64"), false);
  assert.equal(validAttachmentBase64("dGVzdA=="), true);
  assert.equal(validAttachmentBase64("dGVzdA"), false);
  assert.equal(validAttachmentBase64("AB=="), false);
  for (const extension of [".exe", ".ps1", ".app", ".command", ".desktop"]) {
    assert.equal(BLOCKED_ARTIFACT_OPEN_EXTENSIONS.has(extension), true);
  }
});

test("uses one raw-byte limit for file reads and artifact saves", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-native-file-"));
  const sourcePath = path.join(root, "meeting.docx");
  const targetPath = path.join(root, "exported.docx");
  await writeFile(sourcePath, "abc");
  const harness = createHarness({ maxFileTransferBytes: 3, savePaths: [targetPath] });

  const read = await harness.invoke("file:read-bytes", { path: sourcePath });
  assert.equal(read.status, "ok");
  assert.deepEqual(await harness.invoke("dialog:save-artifact", {
    name: "meeting.docx",
    contentBase64: read.base64,
  }), { status: "saved", path: targetPath });
  assert.equal(await readFile(targetPath, "utf8"), "abc");

  await writeFile(sourcePath, "abcd");
  assert.equal((await harness.invoke("file:read-bytes", { path: sourcePath })).code, "file_too_large");
  assert.equal((await harness.invoke("dialog:save-artifact", {
    name: "meeting.docx",
    contentBase64: Buffer.from("abcd").toString("base64"),
  })).code, "artifact_save_invalid");
  assert.deepEqual(harness.hostWrites, ["dialog:save-artifact", "dialog:save-artifact"]);
});

test("records native file outcomes with opaque identifiers only", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-native-file-telemetry-"));
  const sourcePath = path.join(root, "memo.txt");
  await writeFile(sourcePath, "abc");
  const harness = createHarness();
  assert.equal((await harness.invoke("file:read-bytes", { path: sourcePath })).status, "ok");
  assert.equal((await harness.invoke("file:open-with", { path: sourcePath })).status, "shown");
  assert.deepEqual(harness.telemetry.map(({ module, action, success }) => ({ module, action, success })), [
    { module: "workspace_files", action: "load_completed", success: true },
    { module: "workspace_files", action: "file_opened", success: true },
  ]);
  assert.ok(harness.telemetry.every((event) => !Object.hasOwn(event, "path")));
});

test("streams an owner-authorized artifact source without returning bytes to Renderer", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-artifact-export-"));
  const sourcePath = path.join(root, "source.md");
  const targetPath = path.join(root, "saved.md");
  const bytes = Buffer.from("authoritative artifact");
  await writeFile(sourcePath, bytes);
  const requests = [];
  const harness = createHarness({
    requestLocalBackend: async (request) => {
      requests.push(request);
      return {
        status: 200,
        body: Buffer.from(JSON.stringify({
          artifactId: "artifact-1",
          digest: createHash("sha256").update(bytes).digest("hex"),
          name: "report.md",
          path: sourcePath,
          size: bytes.length,
        })).toString("base64"),
      };
    },
    savePaths: [targetPath],
  });

  assert.deepEqual(await harness.invoke("artifact:save", {
    artifactId: "artifact-1",
    name: "report.md",
  }), { status: "saved", path: targetPath });
  assert.equal(await readFile(targetPath, "utf8"), bytes.toString());
  assert.deepEqual(requests, [{
    method: "GET",
    path: "/v1/desktop/artifacts/artifact-1/export-source",
    headers: [],
    body: null,
  }]);
});

test("safely publishes an owner-authorized zero-byte artifact after sha256 verification", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-empty-artifact-export-"));
  const sourcePath = path.join(root, "empty.txt");
  const targetPath = path.join(root, "saved.txt");
  await writeFile(sourcePath, "");
  await writeFile(targetPath, "preserve until verified");
  const sources = [
    {
      artifactId: "artifact-empty",
      digest: "0".repeat(64),
      name: "empty.txt",
      path: sourcePath,
      size: 0,
    },
    {
      artifactId: "artifact-empty",
      digest: createHash("sha256").update("").digest("hex"),
      name: "empty.txt",
      path: sourcePath,
      size: 0,
    },
  ];
  const requests = [];
  const harness = createHarness({
    requestLocalBackend: async (request) => {
      requests.push(request);
      return {
        status: 200,
        body: Buffer.from(JSON.stringify(sources.shift())).toString("base64"),
      };
    },
    savePaths: [targetPath, targetPath],
  });

  assert.equal((await harness.invoke("artifact:save", {
    artifactId: "artifact-empty",
    name: "empty.txt",
  })).code, "artifact_save_failed");
  assert.equal(await readFile(targetPath, "utf8"), "preserve until verified");

  assert.deepEqual(await harness.invoke("artifact:save", {
    artifactId: "artifact-empty",
    name: "empty.txt",
  }), { status: "saved", path: targetPath });
  assert.equal((await readFile(targetPath)).length, 0);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((request) => (
    request.path === "/v1/desktop/artifacts/artifact-empty/export-source"
  )));
});

test("fails bounded reads when the opened file grows or shrinks", async () => {
  const metadata = {
    dev: 1,
    ino: 2,
    isFile: () => true,
    isSymbolicLink: () => false,
    size: 3,
  };
  const readWith = (reads) => readBoundedRegularFile("/fixture", 3, {
    resolveFile: async () => ({ canonical: "/fixture", size: 3 }),
    pathLstat: async () => metadata,
    openFile: async () => ({
      close: async () => {},
      read: async () => reads.shift(),
      stat: async () => metadata,
    }),
  });

  await assert.rejects(
    readWith([{ bytesRead: 2 }, { bytesRead: 0 }]),
    /file changed during bounded read/u,
  );
  await assert.rejects(
    readWith([{ bytesRead: 3 }, { bytesRead: 1 }]),
    /file changed during bounded read/u,
  );
});

test("saves artifacts and recordings through the host file-writer lifecycle", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-native-file-"));
  const artifactTarget = path.join(root, "artifact.txt");
  const recordingSource = path.join(root, "source.wav");
  const recordingTarget = path.join(root, "saved.wav");
  await writeFile(recordingSource, "wave");
  const harness = createHarness({ savePaths: [artifactTarget, recordingTarget] });

  assert.deepEqual(await harness.invoke("dialog:save-artifact", {
    name: "artifact.txt",
    contentBase64: Buffer.from("evidence").toString("base64"),
  }), { status: "saved", path: artifactTarget });
  assert.equal(await readFile(artifactTarget, "utf8"), "evidence");

  assert.deepEqual(await harness.invoke("dialog:save-recording", {
    name: "recording.wav",
    sourcePath: recordingSource,
  }), { status: "saved", path: recordingTarget });
  assert.equal(await readFile(recordingTarget, "utf8"), "wave");
  assert.deepEqual(harness.hostWrites, ["dialog:save-artifact", "dialog:save-recording"]);
});

test("reads and copies canonical regular files while blocking executable opens", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-native-file-"));
  const textPath = path.join(root, "report.txt");
  const blockedPath = path.join(root, "script.exe");
  await writeFile(textPath, "report");
  await writeFile(blockedPath, "blocked");
  const canonicalTextPath = await realpath(textPath);
  const harness = createHarness();

  assert.deepEqual(await harness.invoke("file:read-bytes", { path: textPath }), {
    status: "ok",
    name: "report.txt",
    mimeType: "text/plain",
    base64: Buffer.from("report").toString("base64"),
  });
  assert.deepEqual(await harness.invoke("file:copy-path", { path: textPath }), { status: "copied" });
  assert.deepEqual(await harness.invoke("file:copy-content", { path: textPath }), {
    status: "copied",
    mode: "text",
  });
  assert.deepEqual(harness.clipboardWrites, [["text", canonicalTextPath], ["text", "report"]]);
  assert.equal((await harness.invoke("file:open-with", { path: blockedPath })).code, "open_with_blocked");
  assert.deepEqual(await harness.invoke("artifact:open", { materializedPath: textPath }), {
    status: "opened",
    path: canonicalTextPath,
  });
  assert.deepEqual(harness.opened, [canonicalTextPath]);
});

test("copies a directory path while keeping content reads limited to regular files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-native-file-"));
  const directoryPath = path.join(root, "sources");
  const linkPath = path.join(root, "shortcut");
  await mkdir(directoryPath);
  await symlink(directoryPath, linkPath, "junction");
  const canonicalDirectoryPath = await realpath(directoryPath);
  const harness = createHarness();

  assert.deepEqual(await harness.invoke("file:copy-path", { path: directoryPath }), {
    status: "copied",
  });
  assert.deepEqual(harness.clipboardWrites, [["text", canonicalDirectoryPath]]);

  assert.equal((await harness.invoke("file:copy-path", { path: linkPath })).code, "copy_path_failed");
  assert.equal(
    (await harness.invoke("file:copy-path", { path: path.join(root, "missing") })).code,
    "copy_path_failed",
  );
  assert.equal((await harness.invoke("file:copy-path", { path: "sources" })).code, "copy_path_failed");

  assert.equal(
    (await harness.invoke("file:copy-content", { path: directoryPath })).code,
    "copy_content_failed",
  );
  assert.equal(
    (await harness.invoke("file:read-bytes", { path: directoryPath })).code,
    "file_read_failed",
  );
  assert.equal(
    (await harness.invoke("file:open-with", { path: directoryPath })).code,
    "open_with_failed",
  );
  assert.deepEqual(harness.clipboardWrites, [["text", canonicalDirectoryPath]]);
});

test("resolves the bundled Windows clipboard executable when the handler runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-native-file-"));
  const documentPath = path.join(root, "report.pdf");
  await writeFile(documentPath, "pdf");
  const canonicalDocumentPath = await realpath(documentPath);
  let vendor = null;
  let spawned = null;
  const spawnProcess = (executable, args, options) => {
    spawned = { executable, args, options };
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  };
  const harness = createHarness({
    electronVendorProvider: () => vendor,
    platform: "win32",
    spawnProcess,
  });
  vendor = { powershellExecutable: "C:\\Cata\\pwsh.exe" };

  assert.deepEqual(await harness.invoke("file:copy-content", { path: documentPath }), {
    status: "copied",
    mode: "file",
  });
  assert.equal(spawned.executable, vendor.powershellExecutable);
  assert.equal(spawned.options.env.CATALYST_CLIPBOARD_PATH, canonicalDocumentPath);
});

test("creates platform-specific open-with behavior without capturing Electron globals", async () => {
  const shown = [];
  const open = createOpenFileWithSystemDialog({
    platform: "darwin",
    shell: { showItemInFolder: (value) => shown.push(value) },
  });
  assert.equal(await open("/tmp/report.pdf"), true);
  assert.deepEqual(shown, ["/tmp/report.pdf"]);
});
