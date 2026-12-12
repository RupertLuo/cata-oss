import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const MAX_REDIRECTS = 5;

export async function materializeLockedAssets({
  assets,
  cacheRoot,
  outputRoot,
  token,
  fetchImpl = globalThis.fetch,
}) {
  if (!Array.isArray(assets) || assets.length === 0) {
    throw new Error("Locked assets must be a non-empty array.");
  }
  if (typeof fetchImpl !== "function") throw new Error("A fetch implementation is required.");
  await mkdir(cacheRoot, { recursive: true });
  await mkdir(outputRoot, { recursive: true });
  const results = [];
  for (const asset of assets) {
    validateAsset(asset);
    const cachePath = path.join(cacheRoot, asset.sha256);
    if (!await matchesLock(cachePath, asset)) {
      await rm(cachePath, { force: true });
      await downloadToCache(asset, cachePath, token, fetchImpl);
    }
    const destination = resolveContained(outputRoot, asset.relativePath);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(cachePath, destination);
    if (!await matchesLock(destination, asset)) {
      throw new Error(`Locked asset copy failed integrity validation: ${asset.relativePath}.`);
    }
    results.push({ ...asset, cachePath, destination });
  }
  return results;
}

async function downloadToCache(asset, cachePath, token, fetchImpl) {
  const partial = `${cachePath}.partial-${process.pid}`;
  await rm(partial, { force: true });
  try {
    const response = await fetchWithPinnedRedirects(asset.url, token, fetchImpl);
    if (!response.ok || !response.body) {
      throw new Error(`Locked asset download failed with HTTP ${response.status}.`);
    }
    const file = await open(partial, "wx", 0o600);
    const digest = createHash("sha256");
    let length = 0;
    try {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        length += chunk.length;
        if (length > asset.length) throw new Error("Locked asset length exceeds its lock.");
        digest.update(chunk);
        await file.write(chunk);
      }
      await file.sync();
    } finally {
      await file.close();
    }
    if (length !== asset.length) throw new Error("Locked asset length does not match its lock.");
    if (digest.digest("hex") !== asset.sha256) {
      throw new Error("Locked asset digest does not match its lock.");
    }
    try {
      await rename(partial, cachePath);
    } catch (error) {
      if (!await matchesLock(cachePath, asset)) throw error;
      await rm(partial, { force: true });
    }
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

async function fetchWithPinnedRedirects(initialUrl, token, fetchImpl) {
  let current = new URL(initialUrl);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    assertAllowedHost(current, redirects > 0);
    const headers = { accept: "application/octet-stream" };
    if (token && current.hostname === "api.github.com") headers.authorization = `Bearer ${token}`;
    const response = await fetchImpl(current.href, { headers, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    if (redirects === MAX_REDIRECTS) throw new Error("Locked asset redirect limit exceeded.");
    const location = response.headers.get("location");
    if (!location) throw new Error("Locked asset redirect did not include a location.");
    current = new URL(location, current);
    assertAllowedHost(current, true);
  }
  throw new Error("Locked asset redirect limit exceeded.");
}

function assertAllowedHost(url, redirect) {
  if (url.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(url.hostname)) {
    throw new Error(redirect
      ? "Locked asset redirect host is not pinned."
      : "Locked asset download host is not pinned.");
  }
}

function validateAsset(asset) {
  if (!asset || typeof asset !== "object" || Array.isArray(asset)
    || typeof asset.url !== "string"
    || !Number.isSafeInteger(asset.length) || asset.length <= 0
    || typeof asset.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(asset.sha256)
    || typeof asset.relativePath !== "string") {
    throw new Error("Locked asset metadata is invalid.");
  }
  assertAllowedHost(new URL(asset.url), false);
  resolveContained(".", asset.relativePath);
}

async function matchesLock(file, asset) {
  try {
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== asset.length) return false;
    return createHash("sha256").update(await readFile(file)).digest("hex") === asset.sha256;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function resolveContained(root, relative) {
  if (typeof relative !== "string" || relative.length === 0 || path.isAbsolute(relative)
    || relative.includes("\\") || relative.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Locked asset relative path is invalid.");
  }
  const absoluteRoot = path.resolve(root);
  const resolved = path.resolve(absoluteRoot, relative);
  if (!resolved.startsWith(`${absoluteRoot}${path.sep}`)) {
    throw new Error("Locked asset path escaped its output root.");
  }
  return resolved;
}
