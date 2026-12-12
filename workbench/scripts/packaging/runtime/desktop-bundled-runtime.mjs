import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

const SOURCE_MANIFEST = "bundled-runtime-manifest.json";
const SOURCE_FIELDS = [
  "schemaVersion", "artifactClass", "platform", "sourceCommit", "codexRevision",
  "catalystPackageVersion", "privateProtocolVersion", "protocolSchemaDigest", "files",
];
const SOURCE_FILE_FIELDS = ["path", "length", "sha256"];

export async function validateDesktopBundledRuntime(root, expected) {
  const absoluteRoot = path.resolve(root);
  const manifestPath = path.join(absoluteRoot, SOURCE_MANIFEST);
  const bytes = await readFile(manifestPath);
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (!hasExactFields(manifest, SOURCE_FIELDS)
    || manifest.schemaVersion !== 1
    || manifest.artifactClass !== "desktop-bundled-runtime"
    || !["windows-x64", "darwin-arm64"].includes(manifest.platform)) {
    throw new Error("Desktop bundled Runtime manifest is invalid.");
  }
  for (const field of [
    "platform", "sourceCommit", "codexRevision", "catalystPackageVersion",
    "privateProtocolVersion", "protocolSchemaDigest",
  ]) {
    if (manifest[field] !== expected?.[field]) {
      throw new Error(`Desktop bundled Runtime identity mismatch: ${field}.`);
    }
  }
  if (!/^[0-9a-f]{40}$/u.test(manifest.sourceCommit)
    || !/^[0-9a-f]{40}$/u.test(manifest.codexRevision)
    || !/^[0-9a-f]{64}$/u.test(manifest.protocolSchemaDigest)
    || !Number.isSafeInteger(manifest.privateProtocolVersion)
    || manifest.privateProtocolVersion <= 0
    || !Number.isSafeInteger(expected?.privateSkillBundleFormat)
    || expected.privateSkillBundleFormat <= 0
    || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("Desktop bundled Runtime identity is invalid.");
  }
  const expectedFiles = new Set();
  for (const file of manifest.files) {
    if (!hasExactFields(file, SOURCE_FILE_FIELDS)
      || !Number.isSafeInteger(file.length) || file.length < 0
      || !/^[0-9a-f]{64}$/u.test(file.sha256)
      || expectedFiles.has(file.path)) {
      throw new Error("Desktop bundled Runtime file metadata is invalid.");
    }
    expectedFiles.add(file.path);
    const target = resolveContained(absoluteRoot, file.path, "Desktop bundled Runtime path");
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== file.length) {
      throw new Error(`Desktop bundled Runtime length mismatch: ${file.path}.`);
    }
    if (await sha256File(target) !== file.sha256) {
      throw new Error(`Desktop bundled Runtime digest mismatch: ${file.path}.`);
    }
  }
  const actualFiles = await collectRegularFiles(absoluteRoot);
  actualFiles.delete(SOURCE_MANIFEST);
  if (actualFiles.size !== expectedFiles.size
    || [...actualFiles].some((relative) => !expectedFiles.has(relative))) {
    throw new Error("Desktop bundled Runtime inventory does not match its manifest.");
  }
  const agentRuntime = manifest.platform === "windows-x64"
    ? "bin/catalyst-app-server.exe"
    : "bin/catalyst-app-server";
  if (!expectedFiles.has(agentRuntime)) {
    throw new Error("Desktop bundled Runtime Agent Runtime is missing.");
  }
  return {
    root: absoluteRoot,
    manifest,
    manifestPath,
    manifestDigest: createHash("sha256").update(bytes).digest("hex"),
    // `appServer` remains the signed manifest field for compatibility.
    paths: { appServer: agentRuntime },
  };
}

export async function createPackagedBundledManifest(root, {
  identity,
  excludedPaths = [],
  outputRelativePath = "bundled-manifest.json",
}) {
  const absoluteRoot = path.resolve(root);
  resolveContained(absoluteRoot, outputRelativePath, "Packaged bundled Runtime path");
  const excluded = new Set([...excludedPaths, outputRelativePath, "active.json", "desktop-runtime.lock.json"]);
  const inventory = await collectPackagedInventory(absoluteRoot);
  const relativeFiles = [...inventory.files]
    .filter((relative) => !excluded.has(relative))
    .sort((left, right) => left.localeCompare(right));
  const files = [];
  for (const relative of relativeFiles) {
    const target = resolveContained(absoluteRoot, relative, "Packaged bundled Runtime path");
    const metadata = await lstat(target);
    files.push({
      path: relative,
      length: metadata.size,
      sha256: await sha256File(target),
      executable: Boolean(metadata.mode & 0o111),
    });
  }
  const links = [...inventory.links.entries()]
    .filter(([relative]) => !excluded.has(relative))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([relative, target]) => ({ path: relative, target }));
  const manifest = {
    schemaVersion: 2,
    artifactClass: "desktop-packaged-bundled-runtime",
    platform: identity.platform,
    sourceCommit: identity.sourceCommit,
    codexRevision: identity.codexRevision,
    catalystPackageVersion: identity.catalystPackageVersion,
    privateSkillBundleFormat: identity.privateSkillBundleFormat,
    privateProtocolVersion: identity.privateProtocolVersion,
    protocolSchemaDigest: identity.protocolSchemaDigest,
    files,
    links,
  };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(absoluteRoot, outputRelativePath), bytes);
  return {
    manifest,
    path: outputRelativePath,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

export async function removePackagedFunAsrModels(root) {
  const absoluteRoot = path.resolve(root);
  const modelsRoot = resolveContained(
    absoluteRoot,
    "funasr/models",
    "Packaged FunASR model path",
  );
  await rm(modelsRoot, { recursive: true, force: true });
}

export async function removePackagedNodeRuntime(root) {
  const absoluteRoot = path.resolve(root);
  for (const relative of [
    "runtime/node",
    // The retired managed document renderer owned this manifest. Keeping it after removing its
    // Node entrypoint would advertise a runtime that can never pass its own preflight.
    "runtime/runtime-manifest.json",
    "codex-path/node",
    "codex-path/npm",
    "codex-path/npx",
    "codex-path/corepack",
  ]) {
    await rm(resolveContained(absoluteRoot, relative, "Packaged Node Runtime path"), {
      recursive: true,
      force: true,
    });
  }
}

async function collectRegularFiles(root, relative = "", result = new Set()) {
  const directory = relative ? resolveContained(root, relative, "Desktop bundled Runtime path") : root;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error("Desktop bundled Runtime contains a symbolic link.");
    if (entry.isDirectory()) await collectRegularFiles(root, child, result);
    else if (entry.isFile()) result.add(child);
    else throw new Error("Desktop bundled Runtime contains a special file.");
  }
  return result;
}

async function collectPackagedInventory(root, relative = "", result = { files: new Set(), links: new Map() }) {
  const directory = relative ? resolveContained(root, relative, "Packaged bundled Runtime path") : root;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      result.links.set(child, await validateContainedFileSymlink(root, child));
    } else if (entry.isDirectory()) {
      await collectPackagedInventory(root, child, result);
    } else if (entry.isFile()) {
      result.files.add(child);
    } else {
      throw new Error("Desktop bundled Runtime contains a special file.");
    }
  }
  return result;
}

export async function validateContainedFileSymlink(root, relative, expectedTarget) {
  const absoluteRoot = path.resolve(root);
  const link = resolveContained(absoluteRoot, relative, "Desktop bundled Runtime symlink path");
  const metadata = await lstat(link);
  if (!metadata.isSymbolicLink()) {
    throw new Error("Desktop bundled Runtime symlink record does not reference a symbolic link.");
  }
  const target = await readlink(link);
  if (typeof target !== "string" || !target || path.isAbsolute(target)
    || target.includes("\\") || /[\u0000-\u001f\u007f]/u.test(target)) {
    throw new Error("Desktop bundled Runtime symlink target is invalid.");
  }
  if (expectedTarget !== undefined && target !== expectedTarget) {
    throw new Error("Desktop bundled Runtime symlink target mismatch.");
  }
  const resolved = path.resolve(path.dirname(link), target);
  if (resolved === absoluteRoot || !resolved.startsWith(`${absoluteRoot}${path.sep}`)) {
    throw new Error("Desktop bundled Runtime symlink escaped its root.");
  }
  const targetMetadata = await lstat(resolved);
  if (!targetMetadata.isFile() || targetMetadata.isSymbolicLink()) {
    throw new Error("Desktop bundled Runtime symlink must target a regular file directly.");
  }
  return target;
}

async function sha256File(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) digest.update(chunk);
  return digest.digest("hex");
}

function resolveContained(root, relative, label) {
  if (typeof relative !== "string" || relative.length === 0 || path.isAbsolute(relative)
    || relative.includes("\\") || relative.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${label} is invalid.`);
  }
  const absoluteRoot = path.resolve(root);
  const resolved = path.resolve(absoluteRoot, relative);
  if (!resolved.startsWith(`${absoluteRoot}${path.sep}`)) throw new Error(`${label} escaped its root.`);
  return resolved;
}

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}
