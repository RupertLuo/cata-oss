import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

export async function regularFile(pathname, label) {
  let stat;
  try {
    stat = await lstat(pathname);
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(label + " does not exist: " + pathname);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(label + " must be a regular non-symlink file: " + pathname);
  }
  return stat;
}

export async function fileFingerprint(pathname, label) {
  const absolute = path.resolve(pathname);
  const stat = await regularFile(absolute, label);
  const bytes = await readFile(absolute);
  return {
    path: absolute,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: stat.size,
  };
}

export function sameFingerprint(left, right) {
  return Boolean(
    left
    && right
    && path.resolve(left.path) === path.resolve(right.path)
    && left.sha256 === right.sha256
    && left.size === right.size,
  );
}
