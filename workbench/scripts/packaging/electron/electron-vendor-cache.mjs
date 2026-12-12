import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { validateContainedFileSymlink } from "../runtime/desktop-bundled-runtime.mjs";

const MAX_RELATIVE_BYTES = 512;
const FUNASR_PAYLOAD = {
  "windows-x64": {
    sidecar: "funasr/bin/nano/catalyst-funasr-nano-sidecar.exe",
    nativeLibrary: "funasr/bin/funasr.dll",
    license: "funasr/licenses/FunASR-LICENSE.txt",
  },
  "darwin-arm64": {
    sidecar: "funasr/funasr-nano-sidecar",
    nativeLibrary: "funasr/lib/libfunasr.dylib",
    license: "funasr/licenses/FunASR-LICENSE.txt",
  },
};

export async function funAsrPayloadMatches(root, active) {
  try {
    const payload = FUNASR_PAYLOAD[active?.platform];
    if (!payload) return false;
    const required = [active?.funasrBinary, active?.funasrConfig, ...Object.values(payload)];
    for (const relative of required) {
      if (!await isRegularNonemptyFile(resolveContained(root, relative))) return false;
    }
    const funasrRoot = path.dirname(resolveContained(root, active.funasrConfig));
    return await directoryIsMissingOrEmpty(path.join(funasrRoot, "models"));
  } catch {
    // error-policy: expected-failure an incomplete FunASR tree must be restaged
    return false;
  }
}

async function directoryIsMissingOrEmpty(directory) {
  try {
    return (await readdir(directory)).length === 0;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
}

export async function vendorPayloadMatches(root, active, skills) {
  try {
    if (active?.schemaVersion === 4) return await compositeVendorPayloadMatches(root, active, skills);
    for (const field of ["core", "appServer"]) {
      if (!await isRegularNonemptyFile(resolveContained(root, active?.[field]))) return false;
    }
    if (!await funAsrPayloadMatches(root, active)) return false;

    const skillsRoot = resolveContained(root, active?.privateSkillsRelease);
    const skillsMetadata = await lstat(skillsRoot);
    if (!skillsMetadata.isDirectory() || skillsMetadata.isSymbolicLink()) return false;
    const manifest = path.join(skillsRoot, "private-skills-manifest.json");
    const bundle = path.join(skillsRoot, "private-skills.bundle");
    if (!await matchesLockedFile(manifest, skills?.manifest)) return false;
    if (!await matchesLockedFile(bundle, skills?.bundle)) return false;
    JSON.parse(await readFile(manifest, "utf8"));
    return true;
  } catch {
    // error-policy: expected-failure any invalid vendor payload is represented by a false integrity probe
    return false;
  }
}

async function compositeVendorPayloadMatches(root, active, skills) {
  const paths = active?.bundled?.paths;
  for (const field of ["core", "appServer"]) {
    if (!await isRegularNonemptyFile(resolveContained(root, paths?.[field]))) return false;
  }
  const skillsRoot = resolveContained(root, paths?.privateSkillsRelease);
  const skillsMetadata = await lstat(skillsRoot);
  if (!skillsMetadata.isDirectory() || skillsMetadata.isSymbolicLink()) return false;
  if (!await matchesLockedFile(path.join(skillsRoot, "private-skills-manifest.json"), skills?.manifest)) {
    return false;
  }
  if (!await matchesLockedFile(path.join(skillsRoot, "private-skills.bundle"), skills?.bundle)) {
    return false;
  }

  const manifestPath = resolveContained(root, active?.bundled?.manifestPath);
  if (await sha256File(manifestPath) !== active?.bundled?.manifestDigest) return false;
  const manifestBytes = await readFile(manifestPath);
  if (manifestBytes.length === 0 || manifestBytes.length > 16 * 1024 * 1024) return false;
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (manifest?.schemaVersion !== 2 || manifest.platform !== active.platform
    || manifest.sourceCommit !== active.bundled?.sourceCommit
    || manifest.codexRevision !== active.bundled?.codexRevision
    || !Array.isArray(manifest.files) || !Array.isArray(manifest.links)) return false;
  const expected = new Set();
  for (const file of manifest.files) {
    if (!validManifestFile(file) || expected.has(file.path)) return false;
    expected.add(file.path);
    const target = resolveContained(root, file.path);
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== file.length) return false;
    if (await sha256File(target) !== file.sha256) return false;
    if (process.platform !== "win32" && Boolean(metadata.mode & 0o111) !== file.executable) return false;
  }
  for (const link of manifest.links) {
    if (!validManifestLink(link) || expected.has(link.path)) return false;
    expected.add(link.path);
    await validateContainedFileSymlink(root, link.path, link.target);
  }
  const actual = await collectPaths(root);
  actual.delete("active.json");
  actual.delete(active.bundled.manifestPath);
  actual.delete(active.external.lockRelativePath);
  return actual.size === expected.size && [...actual].every((relative) => expected.has(relative));
}

async function isRegularNonemptyFile(file) {
  const metadata = await lstat(file);
  return metadata.isFile() && !metadata.isSymbolicLink() && metadata.size > 0;
}

async function matchesLockedFile(file, lock) {
  if (!Number.isSafeInteger(lock?.length) || lock.length <= 0
    || typeof lock?.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(lock.sha256)) return false;
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== lock.length) return false;
  const digest = await sha256File(file);
  return digest === lock.sha256;
}

function validManifestFile(file) {
  return file && typeof file === "object" && !Array.isArray(file)
    && typeof file.path === "string" && file.path.length > 0
    && Number.isSafeInteger(file.length) && file.length >= 0
    && typeof file.sha256 === "string" && /^[0-9a-f]{64}$/u.test(file.sha256)
    && typeof file.executable === "boolean";
}

function validManifestLink(link) {
  return link && typeof link === "object" && !Array.isArray(link)
    && Object.keys(link).sort().join("\0") === ["path", "target"].join("\0")
    && typeof link.path === "string" && link.path.length > 0
    && typeof link.target === "string" && link.target.length > 0;
}

async function sha256File(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    digest.update(chunk);
  }
  return digest.digest("hex");
}

async function collectPaths(root, relative = "", result = new Set()) {
  const directory = relative ? resolveContained(root, relative) : root;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink() || entry.isFile()) result.add(child);
    else if (entry.isDirectory()) await collectPaths(root, child, result);
    else throw new Error("Electron vendor contains a special file.");
  }
  return result;
}

function resolveContained(root, relative) {
  if (typeof relative !== "string" || relative.length < 1
    || Buffer.byteLength(relative, "utf8") > MAX_RELATIVE_BYTES
    || path.isAbsolute(relative) || /[\u0000-\u001f\u007f]/u.test(relative)) {
    throw new Error("Electron vendor relative path is invalid.");
  }
  const absoluteRoot = path.resolve(root);
  const resolved = path.resolve(absoluteRoot, relative);
  if (!resolved.startsWith(`${absoluteRoot}${path.sep}`)) {
    throw new Error("Electron vendor path escaped its root.");
  }
  return resolved;
}
