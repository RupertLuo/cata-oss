// Boundary: Electron desktop host; owns native artifact/file/recording policy and IPC handlers.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";
import { fileClipboardCommand } from "./native-file-clipboard.mjs";
import { readBoundedRegularFile, resolveExistingEntry, resolveReadableFile } from "./readable-file.mjs";
import { emitTelemetry, opaqueTelemetryId } from "./telemetry-hooks.mjs";

export const BLOCKED_ARTIFACT_OPEN_EXTENSIONS = new Set([
  ".app", ".bat", ".cmd", ".com", ".command", ".desktop", ".dmg", ".exe",
  ".jar", ".js", ".lnk", ".msi", ".pkg", ".ps1", ".scr", ".sh", ".url", ".vbs",
  ".hta", ".reg", ".wsf", ".ws", ".wsh", ".vbe", ".jse",
  ".scf", ".pif", ".cpl", ".msc", ".gadget", ".inf", ".chm", ".job",
  ".application", ".appref-ms", ".ps1xml", ".psc1", ".psm1",
]);

const IMAGE_MIME_TYPES = new Map([
  [".bmp", "image/bmp"], [".gif", "image/gif"], [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"], [".png", "image/png"], [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
]);
const TEXT_MIME_TYPES = new Map([
  [".css", "text/css"], [".csv", "text/csv"], [".html", "text/html"],
  [".js", "text/javascript"], [".json", "application/json"], [".jsx", "text/jsx"],
  [".md", "text/markdown"], [".mjs", "text/javascript"], [".py", "text/x-python"],
  [".rs", "text/x-rust"], [".toml", "text/plain"], [".ts", "text/typescript"],
  [".tsx", "text/tsx"], [".txt", "text/plain"], [".xml", "application/xml"],
  [".yaml", "text/yaml"], [".yml", "text/yaml"],
]);
const DOCUMENT_MIME_TYPES = new Map([
  [".pdf", "application/pdf"],
  [".doc", "application/msword"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xls", "application/vnd.ms-excel"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".ppt", "application/vnd.ms-powerpoint"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
]);

export const MAX_IMAGE_PREVIEW_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_PASTED_ATTACHMENT_BYTES = 256 * 1024 * 1024;
export const MAX_FILE_TRANSFER_BYTES = 48 * 1024 * 1024;

export function safeArtifactName(value) {
  return path.basename(String(value || ""))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .slice(0, 240);
}

export function validArtifactBase64(value, maxRawBytes = MAX_FILE_TRANSFER_BYTES) {
  return validCanonicalBase64(value, maxRawBytes);
}

export function validAttachmentBase64(value) {
  return validCanonicalBase64(value, MAX_PASTED_ATTACHMENT_BYTES);
}

function validCanonicalBase64(value, maxRawBytes) {
  const maxEncodedLength = Math.ceil(maxRawBytes / 3) * 4;
  if (value.length % 4 !== 0
      || value.length > maxEncodedLength
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    return false;
  }
  const paddingBytes = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const rawBytes = Math.floor(value.length * 3 / 4) - paddingBytes;
  if (rawBytes > maxRawBytes || paddingBytes === 0) return rawBytes <= maxRawBytes;
  const lastDataCharacter = value[value.length - paddingBytes - 1];
  const lastSextet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    .indexOf(lastDataCharacter);
  return paddingBytes === 2 ? (lastSextet & 0x0f) === 0 : (lastSextet & 0x03) === 0;
}

export function mimeTypeFor(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return IMAGE_MIME_TYPES.get(extension)
    || TEXT_MIME_TYPES.get(extension)
    || DOCUMENT_MIME_TYPES.get(extension)
    || "application/octet-stream";
}

export async function readPreview(filePath) {
  const metadata = await lstat(filePath);
  const mimeType = mimeTypeFor(filePath);
  if (mimeType.startsWith("image/") && metadata.size <= MAX_IMAGE_PREVIEW_BYTES) {
    const bytes = await readFile(filePath);
    return { kind: "image", mimeType, dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}` };
  }
  if (TEXT_MIME_TYPES.has(path.extname(filePath).toLowerCase())
      && metadata.size <= MAX_TEXT_PREVIEW_BYTES) {
    return { kind: "text", mimeType, text: await readFile(filePath, "utf8") };
  }
  return { kind: "unsupported", mimeType: mimeType || null };
}

export function createOpenFileWithSystemDialog({
  platform = process.platform,
  shell,
  spawnProcess = spawn,
}) {
  return (canonical) => new Promise((resolve) => {
    if (platform === "win32") {
      const child = spawnProcess(
        "rundll32.exe",
        ["shell32.dll,OpenAs_RunDLL", canonical],
        { windowsHide: true },
      );
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
      return;
    }
    shell.showItemInFolder(canonical);
    resolve(true);
  });
}

function copyFileReferenceToClipboard(canonical, {
  electronVendorProvider,
  platform = process.platform,
  spawnProcess = spawn,
}) {
  return new Promise((resolve) => {
    const command = fileClipboardCommand({
      platform,
      powershellExecutable: electronVendorProvider()?.powershellExecutable,
    });
    if (!command) {
      resolve(false);
      return;
    }
    const child = spawnProcess(command.executable, command.args, {
      windowsHide: platform === "win32",
      env: { ...process.env, CATALYST_CLIPBOARD_PATH: canonical },
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

export function registerNativeFileIpc({
  clipboard,
  dialog,
  electronVendorProvider,
  ipcMain,
  nativeFailed,
  nativeImage,
  openFileWithSystemDialog,
  platform = process.platform,
  runHostFileWriter,
  requestLocalBackend,
  shell,
  spawnProcess = spawn,
  maxFileTransferBytes = MAX_FILE_TRANSFER_BYTES,
  recordTelemetry,
}) {
  ipcMain.handle("artifact:save", (_event, request) => runHostFileWriter(
    "artifact:save",
    async () => {
      const artifactId = String(request?.artifactId || "");
      const name = safeArtifactName(request?.name);
      if (!name || !/^[A-Za-z0-9_-]{1,128}$/u.test(artifactId) || !requestLocalBackend) {
        return nativeFailed(
          "artifact.save",
          "artifact_save_invalid",
          new Error("The artifact identity or name is invalid."),
        );
      }
      const result = await dialog.showSaveDialog({ defaultPath: name });
      if (result.canceled || !result.filePath) return { status: "cancelled" };
      try {
        const response = await requestLocalBackend({
          method: "GET",
          path: `/v1/desktop/artifacts/${encodeURIComponent(artifactId)}/export-source`,
          headers: [],
          body: null,
        });
        if (response.status !== 200 || !response.body) {
          throw new Error("Local Backend rejected the artifact export.");
        }
        const source = JSON.parse(Buffer.from(response.body, "base64").toString("utf8"));
        await copyVerifiedArtifact(source, artifactId, result.filePath);
        return { status: "saved", path: result.filePath };
      } catch (error) {
        return nativeFailed("artifact.save", "artifact_save_failed", error);
      }
    },
  ));

  ipcMain.handle("dialog:save-artifact", (_event, request) => runHostFileWriter(
    "dialog:save-artifact",
    async () => {
      const name = safeArtifactName(request?.name);
      const contentBase64 = String(request?.contentBase64 || "");
      if (!name || !validArtifactBase64(contentBase64, maxFileTransferBytes)) {
        return nativeFailed(
          "artifact.save",
          "artifact_save_invalid",
          new Error("The artifact name or content is invalid."),
        );
      }
      try {
        const result = await dialog.showSaveDialog({ defaultPath: name });
        if (result.canceled || !result.filePath) return { status: "cancelled" };
        await writeFile(result.filePath, Buffer.from(contentBase64, "base64"));
        return { status: "saved", path: result.filePath };
      } catch (error) {
        return nativeFailed("artifact.save", "artifact_save_failed", error);
      }
    },
  ));

  ipcMain.handle("artifact:open", async (_event, request) => {
    const requestedPath = String(request?.materializedPath || "");
    const extension = path.extname(requestedPath).toLowerCase();
    if (!requestedPath || !extension || BLOCKED_ARTIFACT_OPEN_EXTENSIONS.has(extension)) {
      return nativeFailed(
        "artifact.open",
        "artifact_open_invalid",
        new Error("The artifact path or extension is invalid."),
      );
    }
    try {
      const metadata = await lstat(requestedPath);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        return nativeFailed(
          "artifact.open",
          "artifact_open_invalid",
          new Error("The artifact is not a regular file."),
          [requestedPath],
        );
      }
      const filePath = await realpath(requestedPath);
      const error = await shell.openPath(filePath);
      const result = error
        ? nativeFailed("artifact.open", "artifact_open_failed", new Error(error), [requestedPath])
        : { status: "opened", path: filePath };
      emitTelemetry(recordTelemetry, { eventId: `artifact-open:${opaqueTelemetryId(requestedPath)}`, module: "workspace_files", action: "file_opened", success: !error, errorCode: error ? "artifact_open_failed" : undefined });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `artifact-open:${opaqueTelemetryId(requestedPath)}`, module: "workspace_files", action: "file_opened", success: false, errorCode: "artifact_open_failed" });
      return nativeFailed("artifact.open", "artifact_open_failed", error, [requestedPath]);
    }
  });

  ipcMain.handle("file:read-bytes", async (_event, request) => {
    try {
      const { canonical, bytes } = await readBoundedRegularFile(
        request?.path,
        maxFileTransferBytes,
      );
      const result = {
        status: "ok",
        name: path.basename(canonical),
        mimeType: mimeTypeFor(canonical),
        base64: bytes.toString("base64"),
      };
      emitTelemetry(recordTelemetry, { eventId: `file-read:${opaqueTelemetryId(request?.path)}`, module: "workspace_files", action: "load_completed", success: true });
      return result;
    } catch (error) {
      if (error?.code === "FILE_TOO_LARGE") {
        emitTelemetry(recordTelemetry, { eventId: `file-read:${opaqueTelemetryId(request?.path)}`, module: "workspace_files", action: "load_failed", success: false, errorCode: "file_too_large" });
        return nativeFailed(
          "file.read",
          "file_too_large",
          error,
          [String(request?.path || "")],
        );
      }
      emitTelemetry(recordTelemetry, { eventId: `file-read:${opaqueTelemetryId(request?.path)}`, module: "workspace_files", action: "load_failed", success: false, errorCode: "file_read_failed" });
      return nativeFailed(
        "file.read",
        "file_read_failed",
        error,
        [String(request?.path || "")],
      );
    }
  });

  ipcMain.handle("file:copy-path", async (_event, request) => {
    try {
      const { canonical } = await resolveExistingEntry(request?.path);
      clipboard.writeText(canonical);
      return { status: "copied" };
    } catch (error) {
      return nativeFailed("file.copyPath", "copy_path_failed", error);
    }
  });

  ipcMain.handle("file:copy-content", async (_event, request) => {
    try {
      const { canonical, size } = await resolveReadableFile(request?.path);
      if (size > maxFileTransferBytes) {
        return nativeFailed(
          "file.copyContent",
          "file_too_large",
          new Error("The file exceeds the copy size limit."),
          [String(request?.path || "")],
        );
      }
      const extension = path.extname(canonical).toLowerCase();
      if (TEXT_MIME_TYPES.has(extension)) {
        clipboard.writeText(await readFile(canonical, "utf8"));
        return { status: "copied", mode: "text" };
      }
      if (IMAGE_MIME_TYPES.has(extension)) {
        const image = nativeImage.createFromPath(canonical);
        if (!image.isEmpty()) {
          clipboard.writeImage(image);
          return { status: "copied", mode: "image" };
        }
      }
      const copied = await copyFileReferenceToClipboard(canonical, {
        electronVendorProvider,
        platform,
        spawnProcess,
      });
      return copied
        ? { status: "copied", mode: "file" }
        : nativeFailed(
          "file.copyContent",
          "copy_content_unsupported",
          new Error("The host clipboard does not support this file type."),
          [String(request?.path || "")],
        );
    } catch (error) {
      return nativeFailed("file.copyContent", "copy_content_failed", error);
    }
  });

  ipcMain.handle("file:open-with", async (_event, request) => {
    try {
      const { canonical } = await resolveReadableFile(request?.path);
      if (BLOCKED_ARTIFACT_OPEN_EXTENSIONS.has(path.extname(canonical).toLowerCase())) {
        return nativeFailed(
          "file.openWith",
          "open_with_blocked",
          new Error("The file extension is blocked."),
        );
      }
      const shown = await openFileWithSystemDialog(canonical);
      const result = shown
        ? { status: "shown" }
        : nativeFailed(
          "file.openWith",
          "open_with_failed",
          new Error("The system application chooser was not shown."),
          [String(request?.path || "")],
        );
      emitTelemetry(recordTelemetry, { eventId: `file-open-with:${opaqueTelemetryId(request?.path)}`, module: "workspace_files", action: "file_opened", success: shown, errorCode: shown ? undefined : "open_with_failed" });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `file-open-with:${opaqueTelemetryId(request?.path)}`, module: "workspace_files", action: "file_opened", success: false, errorCode: "open_with_failed" });
      return nativeFailed("file.openWith", "open_with_failed", error);
    }
  });

  ipcMain.handle("dialog:save-recording", (_event, request) => runHostFileWriter(
    "dialog:save-recording",
    async () => {
      const name = safeArtifactName(request?.name);
      const requestedPath = String(request?.sourcePath || "");
      if (!name || path.extname(name).toLowerCase() !== ".wav" || !path.isAbsolute(requestedPath)) {
        return nativeFailed(
          "recording.save",
          "recording_save_invalid",
          new Error("The recording name or source path is invalid."),
        );
      }
      try {
        const sourcePath = await realpath(requestedPath);
        const metadata = await lstat(sourcePath);
        if (!metadata.isFile() || path.extname(sourcePath).toLowerCase() !== ".wav") {
          return nativeFailed(
            "recording.save",
            "recording_save_invalid",
            new Error("The recording source is not a WAV file."),
            [sourcePath],
          );
        }
        const result = await dialog.showSaveDialog({ defaultPath: name });
        if (result.canceled || !result.filePath) return { status: "cancelled" };
        await copyFile(sourcePath, result.filePath);
        return { status: "saved", path: result.filePath };
      } catch (error) {
        return nativeFailed("recording.save", "recording_save_failed", error, [requestedPath]);
      }
    },
  ));
}

async function copyVerifiedArtifact(source, artifactId, destination) {
  if (
    !source
    || Object.keys(source).sort().join(",") !== "artifactId,digest,name,path,size"
    || source.artifactId !== artifactId
    || typeof source.path !== "string"
    || !path.isAbsolute(source.path)
    || !/^[0-9a-f]{64}$/u.test(source.digest)
    || !Number.isSafeInteger(source.size)
    || source.size < 0
  ) {
    throw new Error("Artifact export source is invalid.");
  }
  const pathMetadata = await lstat(source.path);
  if (pathMetadata.isSymbolicLink() || !pathMetadata.isFile() || pathMetadata.size !== source.size) {
    throw new Error("Artifact export source is not a stable regular file.");
  }
  const canonical = await realpath(source.path);
  const handle = await open(canonical, "r");
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${randomUUID()}.part`);
  let committed = false;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size !== source.size) {
      throw new Error("Artifact export source changed before it was opened.");
    }
    const digest = createHash("sha256");
    let copied = 0;
    const verify = new Transform({
      transform(chunk, _encoding, callback) {
        copied += chunk.length;
        digest.update(chunk);
        callback(null, chunk);
      },
    });
    const readOptions = { fd: handle.fd, start: 0, autoClose: false };
    if (source.size > 0) readOptions.end = source.size - 1;
    await pipeline(
      createReadStream(canonical, readOptions),
      verify,
      createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
    );
    const finalSource = await handle.stat();
    if (copied !== source.size
        || finalSource.size !== source.size
        || digest.digest("hex") !== source.digest) {
      throw new Error("Artifact export source failed integrity verification.");
    }
    await publishArtifactFile(temporary, destination);
    committed = true;
  } finally {
    await handle.close().catch((error) => {
      // error-policy: best-effort source-handle cleanup cannot replace the authoritative export result
      recordElectronBestEffortFailure("artifact.export.source-close", error);
    });
    await rm(temporary, { force: true }).catch((error) => {
      // error-policy: best-effort staging cleanup cannot replace the authoritative export result
      recordElectronBestEffortFailure("artifact.export.staging-cleanup", error);
    });
  }
  if (!committed) throw new Error("Artifact export did not commit.");
}

async function publishArtifactFile(temporary, destination) {
  let existing = null;
  try {
    existing = await lstat(destination);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error("Artifact export destination is not a regular file.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  try {
    await rename(temporary, destination);
    return;
  } catch (error) {
    if (!existing || (error?.code !== "EEXIST" && error?.code !== "EPERM")) throw error;
  }

  const backup = `${destination}.${randomUUID()}.backup`;
  await rename(destination, backup);
  try {
    await rename(temporary, destination);
  } catch (error) {
    try {
      await rename(backup, destination);
    } catch (rollbackError) {
      // Preserve the backup rather than overwrite a path another process created concurrently.
      // error-policy: best-effort rollback diagnostics preserve the backup and the primary publish failure
      recordElectronBestEffortFailure("artifact.export.rollback", rollbackError);
    }
    throw error;
  }
  await rm(backup, { force: true }).catch((error) => {
    // error-policy: best-effort backup cleanup cannot replace the committed export result
    recordElectronBestEffortFailure("artifact.export.backup-cleanup", error);
  });
}
