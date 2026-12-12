// Boundary: Electron host adapter for PPT Pro file ingress; reads native files and transfers bytes
// through the existing authenticated Local Backend broker without exposing host paths to the Renderer.

import path from "node:path";
import { constants, createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const MAX_CONCURRENT_UPLOADS = 3;
const MAX_IN_FLIGHT_UPLOAD_BYTES = 100 * 1024 * 1024;
const STAGING_MARKER = ".catalyst-ppt-pro-import-staging.json";
const STAGING_MARKER_CONTENT = '{"purpose":"catalyst-ppt-pro-import-staging","schemaVersion":1}\n';

export function createPptProFileImportHandlers({
  canonicalize,
  cleanupStaleFiles = cleanupStaleStaging,
  createRequestId,
  requestLocalBackend,
  showOpenDialog,
  stageLocalFile,
  statFile,
  tempRoot = os.tmpdir(),
}) {
  void cleanupStaleFiles(tempRoot).catch((error) => {
    // error-policy: best-effort stale staging cleanup cannot block a new PPT Pro import
    recordElectronBestEffortFailure("ppt-pro.staging.cleanup", error);
  });
  const uploadPath = async (name, filePath, sizeBytes, sha256) => {
    const response = await requestLocalBackend({
      method: "POST",
      path: "/v1/ppt-pro/files/import-host-path",
      headers: [
        ["content-type", "application/json"],
        ["x-catalyst-request-id", createRequestId()],
      ],
      body: Buffer.from(JSON.stringify({
        name,
        path: filePath,
        sha256,
        sizeBytes,
      }), "utf8").toString("base64"),
    });
    if (response.status !== 201 || !response.body) {
      const error = new Error("Local Backend rejected the PPT Pro file.");
      error.terminal = true;
      throw error;
    }
    try {
      return JSON.parse(Buffer.from(response.body, "base64").toString("utf8"));
    } catch (cause) {
      const error = new Error("Local Backend returned an invalid PPT Pro file response.", { cause });
      error.terminal = true;
      throw error;
    }
  };
  const inspectPath = async (requestedPath, config) => {
    if (!path.isAbsolute(requestedPath)) throw new Error("PPT Pro file must be local.");
    const requestedMetadata = await statFile(requestedPath);
    if (requestedMetadata.isSymbolicLink() || !requestedMetadata.isFile()) {
      throw new Error("PPT Pro file must be a regular file.");
    }
    // Staging streams the file through a hash into a staging copy, so peak memory is one
    // chunk regardless of how large the document is. Main-owned pathless imports
    // use importStagedFile instead, since their bytes are already hashed and staged.
    if (requestedMetadata.size === 0) {
      throw new Error("PPT Pro file size is invalid.");
    }
    const canonical = await canonicalize(requestedPath);
    const metadata = await statFile(canonical);
    if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size !== requestedMetadata.size) {
      throw new Error("PPT Pro file changed during inspection.");
    }
    const name = path.basename(canonical);
    assertFileName(name, config);
    return { canonical, name, size: metadata.size, dev: metadata.dev, ino: metadata.ino };
  };
  const stageInspectedPath = stageLocalFile ?? (async (file) => {
    const stagingRoot = await createStagingRoot(tempRoot);
    const stagedPath = path.join(stagingRoot, file.name);
    const source = await open(file.canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await source.stat();
      if (!opened.isFile()
          || opened.size !== file.size
          || (file.dev !== undefined && opened.dev !== file.dev)
          || (file.ino !== undefined && opened.ino !== file.ino)) {
        throw new Error("PPT Pro file changed before staging.");
      }
      const digest = createHash("sha256");
      let copied = 0;
      await pipeline(
        source.createReadStream({ start: 0, end: file.size - 1, autoClose: false }),
        new Transform({
          transform(chunk, _encoding, callback) {
            copied += chunk.length;
            digest.update(chunk);
            callback(null, chunk);
          },
        }),
        createWriteStream(stagedPath, { flags: "wx", mode: 0o600 }),
      );
      const finalMetadata = await source.stat();
      if (copied !== file.size || finalMetadata.size !== file.size) {
        throw new Error("PPT Pro file changed while staging.");
      }
      return { root: stagingRoot, path: stagedPath, sha256: digest.digest("hex") };
    } catch (error) {
      await rm(stagingRoot, { recursive: true, force: true });
      throw error;
    } finally {
      await source.close();
    }
  });
  const importStagedPath = async (file, staged) => {
    try {
      const imported = await uploadPath(file.name, staged.path, file.size, staged.sha256);
      if (staged.root) await rm(staged.root, { recursive: true, force: true });
      return imported;
    } catch (error) {
      if (error?.terminal && staged.root) {
        await rm(staged.root, { recursive: true, force: true });
      } else if (staged.root) {
        scheduleStagingCleanup(staged.root);
      }
      throw error;
    }
  };
  const importInspectedPath = async (file) => importStagedPath(file, await stageInspectedPath(file));
  // Main-only handoff: this path and digest come from the completed chunk writer,
  // never from a Renderer request. Rename transfers ownership without another copy.
  const importStagedFile = async (file, kind) => {
    assertFileName(file.name, fileConfig(kind));
    if (!Number.isSafeInteger(file.size) || file.size <= 0 || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      throw new Error("PPT Pro staged file metadata is invalid.");
    }
    const root = await createStagingRoot(tempRoot);
    const staged = { root, path: path.join(root, file.name), sha256: file.sha256 };
    try { await rename(file.path, staged.path); }
    catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
    // From here the existing upload owner retains the source on an ambiguous reply.
    return importStagedPath(file, staged);
  };
  const importPath = async (requestedPath, config) => {
    const file = await inspectPath(requestedPath, config);
    return importInspectedPath(file);
  };
  const release = async (fileId) => {
    if (!/^file-[0-9a-f]{64}$/.test(fileId)) throw new Error("PPT Pro file ID is invalid.");
    const response = await requestLocalBackend({
      method: "DELETE",
      path: `/v1/ppt-pro/files/${fileId}`,
      headers: [["x-catalyst-request-id", createRequestId()]],
      body: null,
    });
    if (response.status !== 204) throw new Error("Local Backend could not release the PPT Pro file.");
  };
  return {
    importStagedFile,
    validateImport: ({ name, size, kind }) => {
      assertFileName(name, fileConfig(kind));
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error("PPT Pro file size is invalid.");
    },
    pickFiles: async (request) => {
      const config = fileConfig(request?.kind);
      const result = await showOpenDialog({
        properties: config.multiple ? ["openFile", "multiSelections"] : ["openFile"],
        filters: [{ name: config.label, extensions: config.extensions }],
      });
      if (result.canceled) return null;
      const files = await Promise.all(result.filePaths.map((filePath) => (
        inspectPath(filePath, config)
      )));
      const outcomes = await settleWithByteBudget(
        files,
        MAX_CONCURRENT_UPLOADS,
        MAX_IN_FLIGHT_UPLOAD_BYTES,
        (file) => file.size,
        importInspectedPath,
      );
      const imported = outcomes.flatMap((outcome) => (
        outcome.status === "fulfilled" ? [outcome.value] : []
      ));
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure?.status === "rejected") {
        await Promise.allSettled(imported.map((file) => release(String(file?.id || ""))));
        throw failure.reason;
      }
      return imported;
    },
    importLocalFile: (request) => importPath(
      String(request?.filePath || ""),
      fileConfig(request?.kind),
    ),
    releaseFile: async (request) => release(String(request?.fileId || "")),
  };
}

const STAGING_RETENTION_MS = 10 * 60 * 1000;
const AMBIGUOUS_REQUEST_CLEANUP_MS = 3 * 60 * 1000;

function scheduleStagingCleanup(root, delayMs = AMBIGUOUS_REQUEST_CLEANUP_MS) {
  const timer = setTimeout(() => {
    void rm(root, { recursive: true, force: true });
  }, delayMs);
  timer.unref?.();
}

async function cleanupStaleStaging(tempRoot) {
  const entries = await readdir(tempRoot, { withFileTypes: true });
  const cutoff = Date.now() - STAGING_RETENTION_MS;
  await Promise.all(entries.flatMap((entry) => {
    if (!entry.isDirectory() || !entry.name.startsWith("catalyst-ppt-pro-import-")) return [];
    const root = path.join(tempRoot, entry.name);
    return [(async () => {
      const metadata = await lstat(root);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) return;
      const markerPath = path.join(root, STAGING_MARKER);
      const markerMetadata = await lstat(markerPath);
      if (markerMetadata.isSymbolicLink()
          || !markerMetadata.isFile()
          || await readFile(markerPath, "utf8") !== STAGING_MARKER_CONTENT) return;
      if (metadata.mtimeMs < cutoff) {
        await rm(root, { recursive: true, force: true });
      } else {
        scheduleStagingCleanup(root, Math.max(1, metadata.mtimeMs - cutoff));
      }
    })()];
  }));
}

async function writeStagingMarker(root) {
  await writeFile(path.join(root, STAGING_MARKER), STAGING_MARKER_CONTENT, {
    flag: "wx",
    mode: 0o600,
  });
}

async function settleWithByteBudget(values, countLimit, byteLimit, sizeOf, operation) {
  if (values.length === 0) return [];
  const results = new Array(values.length);
  return new Promise((resolve, reject) => {
    let activeBytes = 0;
    let activeCount = 0;
    let completed = 0;
    let nextIndex = 0;
    const launch = () => {
      while (nextIndex < values.length && activeCount < countLimit) {
        const value = values[nextIndex];
        const bytes = Math.max(1, sizeOf(value));
        if (activeCount > 0 && activeBytes + bytes > byteLimit) break;
        const index = nextIndex;
        nextIndex += 1;
        activeCount += 1;
        activeBytes += bytes;
        const settle = async () => {
          const [outcome] = await Promise.allSettled([
            Promise.resolve().then(() => operation(value)),
          ]);
          results[index] = outcome;
          activeCount -= 1;
          activeBytes -= bytes;
          completed += 1;
          if (completed === values.length) resolve(results);
          else launch();
        };
        void settle().catch(reject);
      }
    };
    launch();
  });
}

function fileConfig(kind) {
  if (kind === "template") {
    return { label: "PowerPoint 模板", extensions: ["pptx"], multiple: false };
  }
  if (kind === "source") {
    return { label: "PowerPoint 原稿", extensions: ["pptx"], multiple: false };
  }
  if (kind === "reference") {
    return {
      label: "PPT 参考资料",
      extensions: [
        "csv", "tsv",
        "doc", "docx", "htm", "html", "jpeg", "jpg", "md", "pdf", "png",
        "ppt", "pptx", "webp", "xls", "xlsx", "zip",
      ],
      multiple: true,
    };
  }
  throw new Error("PPT Pro file kind is invalid.");
}

function assertFileName(name, config) {
  if (!name || name !== path.basename(name) || name.length > 640) {
    throw new Error("PPT Pro file name is invalid.");
  }
  const extension = path.extname(name).slice(1).toLowerCase();
  if (!config.extensions.includes(extension)) {
    throw new Error("PPT Pro file type is invalid.");
  }
}

async function createStagingRoot(tempRoot) {
  const root = await mkdtemp(path.join(tempRoot, "catalyst-ppt-pro-import-"));
  try { await writeStagingMarker(root); return root; }
  catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}
