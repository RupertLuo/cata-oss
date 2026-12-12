// Boundary: Electron desktop host; resolves a Renderer-supplied path to a canonical readable file.

import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Resolve a Renderer-supplied absolute path to a canonical file or directory.
 *
 * `file:copy-path` resolves through here rather than {@link resolveReadableFile}: copying the path
 * of a folder reads none of its contents, and the file tree offers the action on folders and on its
 * own root row. Every other content IPC keeps the regular-file limit, so relaxing this one does not
 * let a caller point a read at a directory.
 */
export async function resolveExistingEntry(requestedPath) {
  const value = String(requestedPath || "");
  if (!path.isAbsolute(value)) throw new Error("path must be absolute");
  const metadata = await lstat(value);
  if (metadata.isSymbolicLink() || (!metadata.isFile() && !metadata.isDirectory())) {
    throw new Error("not a file or directory");
  }
  return { canonical: await realpath(value), size: metadata.size, isFile: metadata.isFile() };
}

/**
 * Resolve a Renderer-supplied absolute path to a canonical regular file for the content IPCs
 * (`file:read-bytes` / `file:copy-content` / `file:open-with`).
 *
 * Deliberately NOT confined to the data root. A deliverable reaches the user as a markdown link to
 * the file the agent wrote in the conversation workspace, and where that workspace lives depends on
 * the conversation's placement (core-service `command_port.rs`): a Temporary conversation gets a
 * managed workspace under the data root, but a ProjectRoot/Task conversation runs in the user's own
 * project directory, wherever they put it. Confining reads to the data root therefore made every
 * project conversation's chat link fail with "无法读取文件内容" while temporary ones worked.
 * `artifact:open` had already dropped the same confinement for the same reason.
 *
 * This is not the control that stops a compromised Renderer from reading arbitrary files, and
 * removing it does not open a new hole: `project-file:preview` already accepts an arbitrary
 * caller-supplied root (`project-file-operations.mjs` only checks the relative path stays inside
 * whatever root it was handed). Restoring a real limit means allowlisting user-granted roots across
 * ALL of these IPCs, which is a separate piece of work.
 *
 * Symlinks stay refused: a link planted inside a workspace must not redirect a read somewhere else.
 */
export async function resolveReadableFile(requestedPath) {
  const { canonical, size, isFile } = await resolveExistingEntry(requestedPath);
  if (!isFile) throw new Error("not a regular file");
  return { canonical, size };
}

export async function readBoundedRegularFile(requestedPath, maxBytes, {
  openFile = open,
  pathLstat = lstat,
  resolveFile = resolveReadableFile,
} = {}) {
  const { canonical } = await resolveFile(requestedPath);
  const handle = await openFile(canonical, "r");
  try {
    const [opened, current] = await Promise.all([handle.stat(), pathLstat(canonical)]);
    if (!opened.isFile() || !current.isFile() || current.isSymbolicLink()
        || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw new Error("file changed during admission");
    }
    if (opened.size > maxBytes) throw fileTooLargeError();

    const bytes = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    if (offset !== opened.size) throw new Error("file changed during bounded read");
    const probe = Buffer.allocUnsafe(1);
    if ((await handle.read(probe, 0, 1, offset)).bytesRead > 0) {
      throw new Error("file changed during bounded read");
    }
    return { canonical, bytes: offset === bytes.length ? bytes : bytes.subarray(0, offset) };
  } finally {
    await handle.close();
  }
}

function fileTooLargeError() {
  const error = new Error("file exceeds the byte limit");
  error.code = "FILE_TOO_LARGE";
  return error;
}
