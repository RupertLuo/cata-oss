// Boundary: attachment admission, directory enumeration and bounded preview materialization.

import path from "node:path";

import {
  ATTACHMENT_ADMISSION_DEFAULTS,
  createAttachmentAdmissionScheduler,
  inspectAttachmentBatch,
} from "./attachment-inspection-batch.mjs";
import { MAX_IMAGE_PREVIEW_BYTES, mimeTypeFor } from "./native-file-ipc.mjs";

const MAX_DIRECTORY_FILES = 32;

export function createAttachmentInspector({
  attachmentAdmissionLimits,
  fs,
  readBoundedFile,
  reportFailure,
}) {
  const admissionLimits =
    attachmentAdmissionLimits ?? ATTACHMENT_ADMISSION_DEFAULTS;
  const attachmentScheduler =
    createAttachmentAdmissionScheduler(admissionLimits);

  const collectDirectoryAttachments = async (root) => {
    const result = [];
    const pending = [root];
    const maxFiles = admissionLimits.maxCount ?? MAX_DIRECTORY_FILES;
    while (pending.length > 0 && result.length <= maxFiles) {
      const directory = pending.shift();
      const entries = await fs.readdir(directory, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (result.length > maxFiles || entry.isSymbolicLink()) continue;
        const candidate = path.join(directory, entry.name);
        if (entry.isDirectory()) pending.push(candidate);
        else if (entry.isFile()) {
          const mimeType = mimeTypeFor(candidate);
          const metadata = await fs.lstat(candidate);
          if (!metadata.isFile() || metadata.isSymbolicLink()) continue;
          result.push({
            descriptor: {
              name: entry.name,
              path: candidate,
              kind: mimeType.startsWith("image/") ? "image" : "file",
            },
            size: metadata.size,
          });
        }
      }
    }
    return result;
  };

  const admitAttachmentPath = async (requestedPath, declaredMimeType = "") => {
    if (!path.isAbsolute(requestedPath))
      throw new Error("attachment path must be absolute");
    const metadata = await fs.lstat(requestedPath);
    if (metadata.isSymbolicLink())
      throw new Error("attachment symlinks are not allowed");
    const canonical = await fs.realpath(requestedPath);
    const name = path.basename(canonical);
    if (metadata.isDirectory()) {
      const files = await collectDirectoryAttachments(canonical);
      return {
        canonical,
        descriptor: {
          name,
          path: canonical,
          kind: "file",
          entryKind: "directory",
        },
        directory: true,
        files,
        size: files.reduce((total, file) => total + file.size, 0),
      };
    }
    if (!metadata.isFile())
      throw new Error("attachment must be a file or directory");
    const mimeType = declaredMimeType || mimeTypeFor(canonical);
    const image = mimeType.startsWith("image/");
    return {
      canonical,
      descriptor: {
        name,
        path: canonical,
        kind: image ? "image" : "file",
        entryKind: "file",
      },
      directory: false,
      image,
      mimeType,
      size: metadata.size,
    };
  };

  const materializeAttachment = async (admitted) => {
    if (admitted.directory) {
      return {
        ...admitted.descriptor,
        files: admitted.files.map((file) => file.descriptor),
      };
    }
    if (!admitted.previewBytes)
      return admitted.descriptor;
    const { bytes } = await readBoundedFile(
      admitted.canonical,
      MAX_IMAGE_PREVIEW_BYTES,
    );
    if (bytes.length !== admitted.size)
      throw new Error("attachment changed during admission");
    return {
      ...admitted.descriptor,
      previewUrl: `data:${admitted.mimeType};base64,${bytes.toString("base64")}`,
    };
  };

  const materializationBytesOf = (admitted) =>
    !admitted.directory &&
    admitted.image &&
    admitted.size <= MAX_IMAGE_PREVIEW_BYTES
      ? admitted.size
      : 0;

  const inspect = (paths, declaredMimeType = "") => {
    // Eager image previews are optional. Exhausting their memory budget must not
    // reject an otherwise readable attachment; the UI can request a thumbnail later.
    let previewBytesRemaining = Math.min(MAX_IMAGE_PREVIEW_BYTES, admissionLimits.maxAggregateBytes);
    return inspectAttachmentBatch(paths, {
      admit: async (filePath) => {
        const admitted = await admitAttachmentPath(filePath, Array.isArray(declaredMimeType)
          ? declaredMimeType[paths.indexOf(filePath)] : declaredMimeType);
        const bytes = materializationBytesOf(admitted);
        admitted.previewBytes = bytes <= Math.min(previewBytesRemaining,
          admissionLimits.maxItemBytes, admissionLimits.maxInFlightBytes) ? bytes : 0;
        previewBytesRemaining -= admitted.previewBytes;
        return admitted;
      },
      itemSizesOf: (admitted) => admitted.directory
        ? admitted.files.map((file) => file.size) : [admitted.size],
      limits: admissionLimits,
      materialize: materializeAttachment,
      reportFailure,
      scheduler: attachmentScheduler,
      sizeOf: (admitted) => admitted.previewBytes,
    });
  };

  return {
    inspectAttachmentPaths: (paths, mimeTypes = []) => inspect(paths, mimeTypes),
    async inspectAttachmentPath(requestedPath, declaredMimeType = "") {
      const result = await inspect([requestedPath], declaredMimeType);
      return Array.isArray(result) ? result[0] : result;
    },
  };
}
