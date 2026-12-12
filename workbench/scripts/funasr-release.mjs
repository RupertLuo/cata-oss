import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  chmod,
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";

import * as tar from "tar";

const SHA256 = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const RELEASE_ASSET_URL = /^https:\/\/api\.github\.com\/repos\/RupertLuo\/catalyst-funasr-runtime-private\/releases\/assets\/\d+$/u;
const ALLOWED_ENTRY_TYPES = new Set(["File", "Directory", "SymbolicLink", "Link"]);

export function validateFunAsrLock(lock, platform) {
  if (lock?.schemaVersion !== 3) throw new Error("FunASR lock schema is invalid.");
  if (typeof lock.signingKeyId !== "string" || !lock.signingKeyId) {
    throw new Error("FunASR signing key ID is invalid.");
  }
  try {
    if (createPublicKey(lock.signingPublicKeyPem).asymmetricKeyType !== "ed25519") {
      throw new Error("wrong key type");
    }
  } catch {
    throw new Error("FunASR signing public key is invalid.");
  }
  const selected = lock.platforms?.[platform];
  if (!selected) throw new Error(`FunASR release does not support ${platform}.`);
  if (typeof selected.releaseTag !== "string" || selected.releaseTag !== `v${selected.version}`) {
    throw new Error("FunASR release tag and version do not match.");
  }
  if (!COMMIT.test(selected.sourceCommit || "")) throw new Error("FunASR source commit is invalid.");
  if (!/^[A-Za-z0-9._-]+$/u.test(selected.packageRoot || "")) {
    throw new Error("FunASR package root is invalid.");
  }
  const archiveSuffix = platform === "windows-x64" ? ".zip" : ".tar.gz";
  validateAsset(selected.archive, "archive", archiveSuffix);
  validateAsset(selected.manifest, "manifest", ".json");
  if (platform === "windows-x64") {
    if (!COMMIT.test(selected.sourceRevision || "")) {
      throw new Error("FunASR Windows source revision is invalid.");
    }
    validateAsset(selected.signature, "signature", ".sig.json");
  }
  return selected;
}

export function validateFunAsrManifest({ manifestBytes, signatureBytes, lock, platform }) {
  const selected = validateFunAsrLock(lock, platform);
  if (platform === "windows-x64") {
    const document = JSON.parse(Buffer.from(signatureBytes).toString("utf8"));
    if (document?.keyId !== lock.signingKeyId || typeof document.signature !== "string") {
      throw new Error("FunASR manifest signature key is not trusted.");
    }
    let valid = false;
    try {
      valid = verify(
        null,
        manifestBytes,
        createPublicKey(lock.signingPublicKeyPem),
        Buffer.from(document.signature, "base64url"),
      );
    } catch {
      valid = false;
    }
    if (!valid) throw new Error("FunASR manifest signature verification failed.");
  }
  if (manifestBytes.length !== selected.manifest.length || sha256(manifestBytes) !== selected.manifest.sha256) {
    throw new Error("FunASR manifest asset identity does not match the release lock.");
  }
  if (signatureBytes && (
    signatureBytes.length !== selected.signature.length
    || sha256(signatureBytes) !== selected.signature.sha256
  )) throw new Error("FunASR signature asset identity does not match the release lock.");
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
  validateCanonicalManifest(manifest, lock, selected, platform);
  return manifest;
}

export function funAsrContentId(lock, platform) {
  return validateFunAsrLock(lock, platform).manifest.sha256;
}

export function validateArchiveEntry(entry, packageRoot) {
  if (!ALLOWED_ENTRY_TYPES.has(entry?.type)) throw new Error("Unsupported FunASR archive entry type.");
  const entryPath = normalizedRelative(entry.path);
  if (entryPath !== packageRoot && !entryPath.startsWith(`${packageRoot}/`)) {
    throw new Error("FunASR archive entry escaped the package root.");
  }
  if (entry.type === "SymbolicLink" || entry.type === "Link") {
    const linkPath = normalizedRelative(entry.linkpath);
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(entryPath), linkPath));
    if (target !== packageRoot && !target.startsWith(`${packageRoot}/`)) {
      throw new Error("FunASR archive link escaped the package root.");
    }
  }
}

export async function materializeFunAsrRelease({
  lock,
  platform,
  cacheRoot,
  outputRoot,
  token,
  readAsset,
  localPackageRoot,
  localManifestPath,
  verifyPackage,
}) {
  const selected = validateFunAsrLock(lock, platform);
  const contentId = funAsrContentId(lock, platform);
  await mkdir(cacheRoot, { recursive: true });
  await mkdir(outputRoot, { recursive: true });
  const packageVerifier = verifyPackage ?? (
    platform === "windows-x64" ? verifyWindowsX64Package : verifyDarwinArm64Package
  );
  if (Boolean(localPackageRoot) !== Boolean(localManifestPath)) {
    throw new Error("Local FunASR package and manifest must be provided together.");
  }
  if (localPackageRoot) {
    return materializeLocalPackage({
      lock,
      selected,
      platform,
      contentId,
      outputRoot,
      localPackageRoot,
      localManifestPath,
      verifyPackage: packageVerifier,
    });
  }
  const manifestPath = path.join(cacheRoot, `${selected.manifest.sha256}-${selected.manifest.name}`);
  const archivePath = path.join(cacheRoot, `${selected.archive.sha256}-${selected.archive.name}`);
  await materializeAsset(selected.manifest, manifestPath, token, readAsset);
  await materializeAsset(selected.archive, archivePath, token, readAsset);
  let signatureBytes;
  if (selected.signature) {
    const signaturePath = path.join(cacheRoot, `${selected.signature.sha256}-${selected.signature.name}`);
    await materializeAsset(selected.signature, signaturePath, token, readAsset);
    signatureBytes = await readFile(signaturePath);
  }
  const manifestBytes = await readFile(manifestPath);
  const manifest = validateFunAsrManifest({ manifestBytes, signatureBytes, lock, platform });
  const zipEntries = platform === "windows-x64"
    ? await readZipEntries(archivePath, selected.packageRoot, manifest)
    : null;
  if (!zipEntries) await validateTarEntries(archivePath, selected.packageRoot, manifest);

  const destination = path.join(outputRoot, contentId);
  const incoming = path.join(outputRoot, `.incoming-${contentId}-${process.pid}`);
  await rm(incoming, { recursive: true, force: true });
  await mkdir(incoming, { recursive: true });
  try {
    if (zipEntries) await extractZipEntries(archivePath, incoming, selected.packageRoot, zipEntries);
    else await tar.extract({ cwd: incoming, file: archivePath, strip: 1, strict: true });
    if (platform === "darwin-arm64") await normalizeOwnerWritableFiles(incoming);
    await verifyManifestFiles(incoming, manifest.files);
    await verifyRequiredLayout(incoming, platform);
    await packageVerifier(incoming, manifest);
    await rm(destination, { recursive: true, force: true });
    await rename(incoming, destination);
  } catch (error) {
    await rm(incoming, { recursive: true, force: true });
    throw error;
  }
  return { contentId, root: destination, version: selected.version };
}

async function materializeLocalPackage({
  lock,
  selected,
  platform,
  contentId,
  outputRoot,
  localPackageRoot,
  localManifestPath,
  verifyPackage,
}) {
  await assertAsset(localManifestPath, selected.manifest);
  const manifest = JSON.parse(await readFile(localManifestPath, "utf8"));
  validateCanonicalManifest(manifest, lock, selected, platform);
  const destination = path.join(outputRoot, contentId);
  const incoming = path.join(outputRoot, `.incoming-${contentId}-${process.pid}`);
  await rm(incoming, { recursive: true, force: true });
  try {
    await cp(localPackageRoot, incoming, { recursive: true });
    if (platform === "darwin-arm64") await normalizeOwnerWritableFiles(incoming);
    const actualFiles = (await walkFiles(incoming)).sort();
    const expectedFiles = manifest.files.map((entry) => entry.path).sort();
    if (actualFiles.join("\n") !== expectedFiles.join("\n")) {
      throw new Error("Local FunASR file set does not match the canonical manifest.");
    }
    await verifyManifestFiles(incoming, manifest.files);
    await verifyRequiredLayout(incoming, platform);
    await verifyPackage(incoming, manifest);
    await rm(destination, { recursive: true, force: true });
    await rename(incoming, destination);
  } catch (error) {
    await rm(incoming, { recursive: true, force: true });
    throw error;
  }
  return { contentId, root: destination, version: selected.version };
}

export async function normalizeOwnerWritableFiles(root) {
  const { readdir } = await import("node:fs/promises");
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    const metadata = await lstat(target);
    if (metadata.isSymbolicLink()) continue;
    if (metadata.isDirectory()) {
      await normalizeOwnerWritableFiles(target);
    } else if (metadata.isFile() && (metadata.mode & 0o200) === 0) {
      await chmod(target, metadata.mode | 0o200);
    }
  }
}

function validateAsset(asset, label, suffix) {
  if (!asset || !RELEASE_ASSET_URL.test(asset.url || "")) throw new Error(`FunASR ${label} URL is invalid.`);
  if (typeof asset.name !== "string" || !asset.name.endsWith(suffix) || path.basename(asset.name) !== asset.name) {
    throw new Error(`FunASR ${label} name is invalid.`);
  }
  if (!Number.isSafeInteger(asset.length) || asset.length < 1) throw new Error(`FunASR ${label} length is invalid.`);
  if (!SHA256.test(asset.sha256 || "")) throw new Error(`FunASR ${label} SHA-256 is invalid.`);
}

function normalizedRelative(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || path.posix.isAbsolute(value)) {
    throw new Error("Invalid FunASR archive path.");
  }
  const normalized = path.posix.normalize(value);
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new Error("FunASR archive path contains traversal.");
  }
  return normalized.replace(/^\.\//u, "").replace(/\/$/u, "");
}

async function materializeAsset(asset, destination, token, readAsset) {
  if (await matchesAsset(destination, asset)) return;
  const temporary = `${destination}.incoming-${process.pid}`;
  await rm(temporary, { force: true });
  if (readAsset) {
    const bytes = await readAsset(asset);
    await writeFile(temporary, bytes);
  } else {
    await downloadAsset(asset.url, temporary, token);
  }
  await assertAsset(temporary, asset);
  await rename(temporary, destination);
}

async function matchesAsset(file, asset) {
  try {
    await assertAsset(file, asset);
    return true;
  } catch {
    // error-policy: expected-failure a missing or mismatched cached asset is replaced by a verified download
    return false;
  }
}

async function assertAsset(file, asset) {
  const metadata = await stat(file);
  if (metadata.size !== asset.length) throw new Error(`FunASR ${asset.name} length mismatch.`);
  const digest = await sha256File(file);
  if (digest !== asset.sha256) throw new Error(`FunASR ${asset.name} SHA-256 mismatch.`);
}

async function downloadAsset(url, destination, token) {
  const headers = { Accept: "application/octet-stream", "User-Agent": "Catalyst-Workbench" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers, redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`FunASR asset download failed (${response.status}).`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: "wx" }));
}

function validateCanonicalManifest(manifest, lock, selected, platform) {
  if (
    manifest?.schema_version !== 1
    || manifest.version !== selected.version
    || manifest.platform !== platform
    || manifest.source_commit !== selected.sourceCommit
    || (platform === "windows-x64" && manifest.source_revision !== selected.sourceRevision)
    || manifest.package_root !== selected.packageRoot
    || manifest.archive?.name !== selected.archive.name
    || manifest.archive?.bytes !== selected.archive.length
    || manifest.archive?.sha256 !== selected.archive.sha256
    || !Array.isArray(manifest.files)
  ) throw new Error("FunASR canonical manifest does not match the release lock or package root.");
  const seen = new Set();
  for (const file of manifest.files) {
    const relative = normalizedRelative(file?.path);
    if (relative === "models" || relative.startsWith("models/")) {
      throw new Error("FunASR Runtime archive must not bundle models.");
    }
    if (relative !== file.path || seen.has(relative)) throw new Error("FunASR manifest file path is invalid or duplicated.");
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || !SHA256.test(file.sha256 || "")) {
      throw new Error("FunASR manifest file identity is invalid.");
    }
    seen.add(relative);
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function verifyManifestFiles(root, files) {
  for (const file of files) {
    const target = resolveContained(root, file.path);
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.size !== file.bytes) throw new Error(`FunASR packaged file length mismatch: ${file.path}`);
    if (await sha256File(target) !== file.sha256) throw new Error(`FunASR packaged file SHA-256 mismatch: ${file.path}`);
  }
}

async function verifyRequiredLayout(root, platform) {
  const required = platform === "windows-x64"
    ? ["bin/catalyst-funasr.exe", "bin/nano/catalyst-funasr-nano-sidecar.exe", "config.json"]
    : ["funasr", "funasr-nano-sidecar", "config.json"];
  for (const relative of required) {
    await access(resolveContained(root, relative));
  }
  const prefixes = platform === "windows-x64"
    ? ["bin/", "licenses/"]
    : ["lib/", "licenses/"];
  for (const prefix of prefixes) {
    const found = await walkFiles(root).then((files) => files.some((file) => file.startsWith(prefix)));
    if (!found) throw new Error(`FunASR package is missing ${prefix}`);
  }
  if (platform !== "windows-x64") {
    await chmod(path.join(root, "funasr"), 0o755);
    await chmod(path.join(root, "funasr-nano-sidecar"), 0o755);
  }
}

async function validateTarEntries(archivePath, packageRoot, manifest) {
  const archiveEntries = [];
  await tar.list({
    file: archivePath,
    strict: true,
    onentry(entry) {
      validateArchiveEntry(entry, packageRoot);
      archiveEntries.push({ path: entry.path, type: entry.type, linkpath: entry.linkpath });
    },
  });
  const archiveFiles = archiveEntries
    .filter((entry) => entry.type === "File")
    .map((entry) => normalizedRelative(entry.path).slice(packageRoot.length + 1))
    .sort();
  assertManifestFileSet(archiveFiles, manifest);
}

async function readZipEntries(archivePath, packageRoot, manifest) {
  const handle = await open(archivePath, "r");
  try {
    const metadata = await handle.stat();
    const tailLength = Math.min(metadata.size, 65_557);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tail.length, metadata.size - tail.length);
    let eocd = -1;
    for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
      if (tail.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
    }
    if (eocd < 0) throw new Error("FunASR Windows ZIP end record is missing.");
    if (tail.readUInt16LE(eocd + 4) !== 0 || tail.readUInt16LE(eocd + 6) !== 0) {
      throw new Error("Multi-disk FunASR ZIP archives are not supported.");
    }
    const entryCount = tail.readUInt16LE(eocd + 10);
    const centralSize = tail.readUInt32LE(eocd + 12);
    const centralOffset = tail.readUInt32LE(eocd + 16);
    if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
      throw new Error("ZIP64 FunASR archives are not supported.");
    }
    if (centralOffset + centralSize > metadata.size) throw new Error("FunASR ZIP central directory is invalid.");
    const central = Buffer.alloc(centralSize);
    await handle.read(central, 0, central.length, centralOffset);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const entries = [];
    let offset = 0;
    while (offset < central.length) {
      if (offset + 46 > central.length || central.readUInt32LE(offset) !== 0x02014b50) {
        throw new Error("FunASR ZIP central directory entry is invalid.");
      }
      const flags = central.readUInt16LE(offset + 8);
      const method = central.readUInt16LE(offset + 10);
      const compressedSize = central.readUInt32LE(offset + 20);
      const uncompressedSize = central.readUInt32LE(offset + 24);
      const nameLength = central.readUInt16LE(offset + 28);
      const extraLength = central.readUInt16LE(offset + 30);
      const commentLength = central.readUInt16LE(offset + 32);
      const externalAttributes = central.readUInt32LE(offset + 38);
      const localOffset = central.readUInt32LE(offset + 42);
      const end = offset + 46 + nameLength + extraLength + commentLength;
      if (end > central.length || (flags & 1) !== 0 || ![0, 8].includes(method)) {
        throw new Error("FunASR ZIP entry encoding is unsupported.");
      }
      const rawName = central.subarray(offset + 46, offset + 46 + nameLength);
      const name = decoder.decode(rawName);
      if (name.includes("\\") || name.split("/").some((part) => part.includes(":"))) {
        throw new Error("FunASR Windows ZIP path is unsafe.");
      }
      const directory = name.endsWith("/");
      const unixType = (externalAttributes >>> 16) & 0xf000;
      if (unixType === 0xa000 || (externalAttributes & 0x400) !== 0) {
        throw new Error("FunASR Windows ZIP links and reparse points are not allowed.");
      }
      validateArchiveEntry({ path: name, type: directory ? "Directory" : "File" }, packageRoot);
      if (!directory && (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff)) {
        throw new Error("ZIP64 FunASR entries are not supported.");
      }
      entries.push({ name: normalizedRelative(name), directory, method, compressedSize, uncompressedSize, localOffset });
      offset = end;
    }
    if (entries.length !== entryCount) throw new Error("FunASR ZIP entry count is invalid.");
    const files = entries
      .filter((entry) => !entry.directory)
      .map((entry) => entry.name.slice(packageRoot.length + 1))
      .sort();
    assertManifestFileSet(files, manifest);
    const expected = new Map(manifest.files.map((file) => [file.path, file.bytes]));
    for (const entry of entries) {
      if (entry.directory) continue;
      const relative = entry.name.slice(packageRoot.length + 1);
      if (entry.uncompressedSize !== expected.get(relative)) {
        throw new Error(`FunASR ZIP file length does not match the manifest: ${relative}`);
      }
    }
    return entries;
  } finally {
    await handle.close();
  }
}

async function extractZipEntries(archivePath, destination, packageRoot, entries) {
  const handle = await open(archivePath, "r");
  try {
    for (const entry of entries) {
      if (entry.directory) continue;
      const relative = entry.name.slice(packageRoot.length + 1);
      const target = resolveContained(destination, relative);
      await mkdir(path.dirname(target), { recursive: true });
      const header = Buffer.alloc(30);
      await handle.read(header, 0, header.length, entry.localOffset);
      if (header.readUInt32LE(0) !== 0x04034b50) throw new Error("FunASR ZIP local header is invalid.");
      const nameLength = header.readUInt16LE(26);
      const extraLength = header.readUInt16LE(28);
      const dataOffset = entry.localOffset + 30 + nameLength + extraLength;
      if (entry.compressedSize === 0) {
        await writeFile(target, Buffer.alloc(0), { flag: "wx" });
        continue;
      }
      const source = createReadStream(archivePath, {
        start: dataOffset,
        end: dataOffset + entry.compressedSize - 1,
      });
      const output = createWriteStream(target, { flags: "wx" });
      if (entry.method === 8) await pipeline(source, createInflateRaw(), output);
      else await pipeline(source, output);
    }
  } finally {
    await handle.close();
  }
}

function assertManifestFileSet(files, manifest) {
  const manifestFiles = manifest.files.map((entry) => entry.path).sort();
  if (files.join("\n") !== manifestFiles.join("\n")) {
    throw new Error("FunASR archive file set does not match the canonical manifest.");
  }
}

async function verifyDarwinArm64Package(root, manifest) {
  const nativeFiles = manifest.files
    .map((entry) => entry.path)
    .filter((relative) => relative === "funasr" || relative === "funasr-nano-sidecar" || relative.endsWith(".dylib"));
  for (const relative of nativeFiles) {
    const target = resolveContained(root, relative);
    const fileInfo = await run("file", [target]);
    if (!/Mach-O.*arm64/u.test(fileInfo)) throw new Error(`FunASR native file is not arm64 Mach-O: ${relative}`);
    const dependencies = (await run("otool", ["-L", target])).split("\n").slice(1);
    for (const line of dependencies) {
      const dependency = line.trim().split(/\s+/u)[0];
      if (!dependency || dependency.startsWith("/usr/lib/") || dependency.startsWith("/System/Library/")) continue;
      if (dependency.startsWith("@loader_path/")) {
        const resolved = path.resolve(path.dirname(target), dependency.slice("@loader_path/".length));
        assertContained(root, resolved);
        await access(resolved);
        continue;
      }
      throw new Error(`FunASR native dependency is not contained: ${relative} -> ${dependency}`);
    }
  }
}

async function verifyWindowsX64Package(root, manifest) {
  const nativeFiles = manifest.files
    .map((entry) => entry.path)
    .filter((relative) => relative.endsWith(".exe") || relative.endsWith(".dll"));
  if (nativeFiles.length === 0) throw new Error("FunASR Windows package contains no native files.");
  for (const relative of nativeFiles) {
    const target = resolveContained(root, relative);
    const handle = await open(target, "r");
    try {
      const dos = Buffer.alloc(64);
      await handle.read(dos, 0, dos.length, 0);
      if (dos.readUInt16LE(0) !== 0x5a4d) throw new Error(`FunASR native file is not PE: ${relative}`);
      const peOffset = dos.readUInt32LE(0x3c);
      const header = Buffer.alloc(6);
      await handle.read(header, 0, header.length, peOffset);
      if (header.readUInt32LE(0) !== 0x00004550 || header.readUInt16LE(4) !== 0x8664) {
        throw new Error(`FunASR native file is not x64 PE: ${relative}`);
      }
    } finally {
      await handle.close();
    }
  }
}

function resolveContained(root, relative) {
  const normalized = normalizedRelative(relative);
  const resolved = path.resolve(root, ...normalized.split("/"));
  assertContained(root, resolved);
  return resolved;
}

function assertContained(root, value) {
  const base = path.resolve(root);
  if (value !== base && !value.startsWith(`${base}${path.sep}`)) throw new Error("FunASR path escaped its root.");
}

async function walkFiles(root, relative = "") {
  const { readdir } = await import("node:fs/promises");
  const result = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...await walkFiles(root, child));
    else result.push(child);
  }
  return result;
}

async function sha256File(file) {
  const handle = await open(file, "r");
  const hash = createHash("sha256");
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk);
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("exit", (status) => {
      if (status === 0) resolve(stdout);
      else reject(new Error(`${command} failed: ${stderr.trim()}`));
    });
  });
}
