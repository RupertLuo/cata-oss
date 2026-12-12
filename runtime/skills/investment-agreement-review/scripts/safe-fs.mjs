// Boundary: Skill-local filesystem safety helpers; owns private artifact permissions and exclusive writes, not storage policy, legal judgment, or customer-facing content.

import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

export async function ensurePrivateDirectory(directoryPath) {
  const absolute = path.resolve(directoryPath);
  await mkdir(absolute, { recursive: true, mode: 0o700 });
  const stat = await lstat(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Private artifact directory must be a regular non-symlink directory: ${absolute}`);
  }
  if (process.platform !== "win32") await chmod(absolute, 0o700);
  return absolute;
}

export async function assertPathAbsent(filePath, label = "Output") {
  const absolute = path.resolve(filePath);
  try {
    await lstat(absolute);
  } catch (error) {
    if (error?.code === "ENOENT") return absolute;
    throw error;
  }
  throw new Error(`${label} already exists and will not be overwritten: ${absolute}`);
}

export async function writePrivateFileExclusive(filePath, contents) {
  const absolute = await assertPathAbsent(filePath);
  const directory = await ensurePrivateDirectory(path.dirname(absolute));
  const temporary = path.join(directory, `.${path.basename(absolute)}.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = null;
    await link(temporary, absolute);
    if (process.platform !== "win32") await chmod(absolute, 0o600);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporary).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
  return absolute;
}

export async function writePrivateJsonExclusive(filePath, value) {
  return writePrivateFileExclusive(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function writePrivateFileAtomic(filePath, contents) {
  const absolute = path.resolve(filePath);
  const directory = await ensurePrivateDirectory(path.dirname(absolute));
  try {
    const stat = await lstat(absolute);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Private output must be a regular non-symlink file: ${absolute}`);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const temporary = path.join(directory, `.${path.basename(absolute)}.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, absolute);
    if (process.platform !== "win32") await chmod(absolute, 0o600);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporary).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
  return absolute;
}

export async function writePrivateJsonAtomic(filePath, value) {
  return writePrivateFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
