import { lstat, realpath, rename } from "node:fs/promises";
import path from "node:path";

export async function resolveProjectEntry(rootValue, relativeValue) {
  const root = String(rootValue || "");
  const relativePath = String(relativeValue || "");
  if (!path.isAbsolute(root) || !relativePath || path.isAbsolute(relativePath)) {
    throw new Error("invalid project entry path");
  }
  const rootCanonical = await realpath(root);
  const requested = path.resolve(rootCanonical, relativePath);
  assertInsideRoot(rootCanonical, requested);
  const metadata = await lstat(requested);
  if (metadata.isSymbolicLink() || (!metadata.isFile() && !metadata.isDirectory())) {
    throw new Error("project entry must be a real file or directory");
  }
  const canonical = await realpath(requested);
  const canonicalRelative = assertInsideRoot(rootCanonical, canonical);
  return {
    kind: metadata.isDirectory() ? "directory" : "file",
    path: canonical,
    relativePath: canonicalRelative,
    root: rootCanonical,
  };
}

export async function renameProjectEntry(rootValue, relativeValue, nameValue) {
  const source = await resolveProjectEntry(rootValue, relativeValue);
  const name = validEntryName(nameValue);
  if (name === path.basename(source.path)) return source;
  const target = path.join(path.dirname(source.path), name);
  const targetRelative = assertInsideRoot(source.root, target);
  try {
    await lstat(target);
    throw new Error("project entry already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await rename(source.path, target);
  return { ...source, path: target, relativePath: targetRelative };
}

function validEntryName(value) {
  const name = String(value || "").trim();
  if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) {
    throw new Error("invalid project entry name");
  }
  return name;
}

function assertInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("project entry escaped root");
  }
  return relative;
}
