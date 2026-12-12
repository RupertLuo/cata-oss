// Boundary: Electron desktop host; owns attachment inspection and native attachment IPC.

import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { createAttachmentInspector } from "./attachment-inspector.mjs";
import { createAttachmentThumbnailReader } from "./attachment-thumbnail.mjs";
import {
  BLOCKED_ARTIFACT_OPEN_EXTENSIONS,
} from "./native-file-ipc.mjs";
import { readBoundedRegularFile } from "./readable-file.mjs";

export const ATTACHMENT_FAILURE_MESSAGES = {
  attachment_aggregate_size_limit_exceeded: "Selected attachments must total 256 MiB or less.",
  attachment_copy_image_failed: "The image could not be copied.",
  attachment_count_limit_exceeded: "No more than 32 attachments can be selected at once.",
  attachment_inspect_failed: "The attachment could not be inspected.",
  attachment_pick_failed: "The attachment chooser could not be opened.",
  attachment_directory_pick_failed: "The attachment directory chooser could not be opened.",
  attachment_open_blocked: "This attachment type cannot be opened.",
  attachment_open_failed: "The attachment could not be opened.",
  attachment_unavailable: "The attachment is unavailable.",
  attachment_thumbnail_failed: "The image thumbnail could not be loaded.",
  attachment_thumbnail_native_failed: "The native thumbnail decoder failed; a fallback was used.",
  attachment_persist_failed: "The pasted attachment could not be saved.",
  attachment_size_limit_exceeded: "Each attachment must be 48 MiB or smaller.",
};

async function attemptOptionalVisual(action) {
  try {
    return { status: "available", value: await action() };
  } catch (error) {
    return { status: "unavailable", error };
  }
}

export function registerAttachmentIpc({
  attachmentAdmissionLimits,
  clipboard,
  dialog,
  fs = { lstat, readFile, readdir, realpath },
  ipcMain,
  nativeBestEffortFailure,
  nativeFailed,
  nativeFailure,
  nativeImage,
  readBoundedFile = readBoundedRegularFile,
  shell,
}) {
  const createNativeAttachmentThumbnail = async (filePath, requestedSize) => {
    let image = null;
    if (typeof nativeImage.createThumbnailFromPath === "function") {
      const attempt = await attemptOptionalVisual(
        () => nativeImage.createThumbnailFromPath(filePath, requestedSize),
      );
      if (attempt.status === "available") image = attempt.value;
      else {
        nativeBestEffortFailure(
          "attachment.thumbnail.native",
          "attachment_thumbnail_native_failed",
          ATTACHMENT_FAILURE_MESSAGES.attachment_thumbnail_native_failed,
          attempt.error,
          [filePath],
        );
      }
    }
    if (!image || image.isEmpty()) {
      const source = nativeImage.createFromPath(filePath);
      if (source.isEmpty()) throw new Error("image could not be decoded");
      const sourceSize = source.getSize();
      const scale = Math.min(
        1,
        requestedSize.width / sourceSize.width,
        requestedSize.height / sourceSize.height,
      );
      image = source.resize({
        height: Math.max(1, Math.round(sourceSize.height * scale)),
        quality: "good",
        width: Math.max(1, Math.round(sourceSize.width * scale)),
      });
    }
    const size = image.getSize();
    return {
      height: size.height,
      previewUrl: image.toDataURL(),
      width: size.width,
    };
  };

  const inspectAttachmentThumbnail = createAttachmentThumbnailReader({
    createThumbnail: createNativeAttachmentThumbnail,
    lstat: fs.lstat,
    realpath: fs.realpath,
  });

  const { inspectAttachmentPath, inspectAttachmentPaths } = createAttachmentInspector({
    attachmentAdmissionLimits,
    fs,
    readBoundedFile,
    reportFailure: (filePath, error) => nativeFailure(
      "attachment.inspect",
      "attachment_inspect_failed",
      error,
      [filePath],
    ),
  });

  ipcMain.handle("dialog:pick-turn-attachments", async () => {
    try {
      const result = await dialog.showOpenDialog({ properties: ["openFile", "multiSelections"] });
      return result.canceled ? null : inspectAttachmentPaths(result.filePaths);
    } catch (error) {
      return nativeFailed("attachment.pick", "attachment_pick_failed", error);
    }
  });

  ipcMain.handle("dialog:pick-turn-attachment-directories", async () => {
    try {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory", "multiSelections"],
      });
      return result.canceled ? null : inspectAttachmentPaths(result.filePaths);
    } catch (error) {
      return nativeFailed(
        "attachment.pickDirectory",
        "attachment_directory_pick_failed",
        error,
      );
    }
  });

  ipcMain.handle("attachment:inspect", async (_event, request) => {
    const requestedPath = String(request?.path || "");
    try {
      return await inspectAttachmentPath(requestedPath);
    } catch (error) {
      return nativeFailed(
        "attachment.inspect",
        "attachment_inspect_failed",
        error,
        [requestedPath],
      );
    }
  });

  ipcMain.handle("attachment:inspect-batch", async (_event, request) => {
    const requestedPaths = Array.isArray(request?.paths)
      ? request.paths.map((filePath) => String(filePath || ""))
      : [];
    try {
      return await inspectAttachmentPaths(requestedPaths);
    } catch (error) {
      return nativeFailed(
        "attachment.inspect",
        "attachment_inspect_failed",
        error,
        requestedPaths,
      );
    }
  });

  ipcMain.handle("attachment:thumbnail", async (_event, request) => {
    const requestedPath = String(request?.path || "");
    const attempt = await attemptOptionalVisual(
      () => inspectAttachmentThumbnail(requestedPath),
    );
    if (attempt.status === "available") return attempt.value;
    nativeBestEffortFailure(
      "attachment.thumbnail",
      "attachment_thumbnail_failed",
      ATTACHMENT_FAILURE_MESSAGES.attachment_thumbnail_failed,
      attempt.error,
      [requestedPath],
    );
    return null;
  });

  ipcMain.handle("attachment:copy-image", async (_event, request) => {
    const requestedPath = String(request?.path || "");
    try {
      const attachment = await inspectAttachmentPath(requestedPath);
      if (attachment?.status === "failed") return attachment;
      if (attachment.kind !== "image") throw new Error("attachment must be an image");
      const image = nativeImage.createFromPath(attachment.path);
      if (image.isEmpty()) throw new Error("image could not be decoded");
      clipboard.writeImage(image);
      return { status: "copied" };
    } catch (error) {
      return nativeFailed(
        "attachment.copyImage",
        "attachment_copy_image_failed",
        error,
        [requestedPath],
      );
    }
  });

  ipcMain.handle("attachment:open", async (_event, request) => {
    try {
      const requestedPath = String(request?.path || "");
      if (!path.isAbsolute(requestedPath)) throw new Error("attachment path must be absolute");
      const metadata = await fs.lstat(requestedPath);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new Error("attachment must be a file");
      }
      const canonical = await fs.realpath(requestedPath);
      if (BLOCKED_ARTIFACT_OPEN_EXTENSIONS.has(path.extname(canonical).toLowerCase())) {
        return nativeFailed(
          "attachment.open",
          "attachment_open_blocked",
          new Error("The attachment extension is blocked."),
        );
      }
      const error = await shell.openPath(canonical);
      return error
        ? nativeFailed(
            "attachment.open",
            "attachment_open_failed",
            new Error(error),
            [requestedPath],
          )
        : { status: "opened" };
    } catch (error) {
      return nativeFailed(
        "attachment.open",
        "attachment_unavailable",
        error,
        [String(request?.path || "")],
      );
    }
  });

  ipcMain.handle("attachment:reveal", async (_event, request) => {
    try {
      const requestedPath = String(request?.path || "");
      if (!path.isAbsolute(requestedPath)) throw new Error("attachment path must be absolute");
      const metadata = await fs.lstat(requestedPath);
      if ((!metadata.isFile() && !metadata.isDirectory()) || metadata.isSymbolicLink()) {
        throw new Error("attachment must exist");
      }
      shell.showItemInFolder(await fs.realpath(requestedPath));
      return { status: "shown" };
    } catch (error) {
      return nativeFailed(
        "attachment.reveal",
        "attachment_unavailable",
        error,
        [String(request?.path || "")],
      );
    }
  });

  return { inspectAttachmentPath, inspectAttachmentPaths };
}
