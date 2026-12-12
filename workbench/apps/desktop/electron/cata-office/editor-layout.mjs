// Boundary: verifies the immutable, editor-only Cata Office bundle consumed by Electron Main.
// No network transport, Agent identity, skill directory, or Gateway process exists at this seam.

import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

const DIGEST = /^[0-9a-f]{64}$/u;
const RETIRED_EDITOR_PAYLOAD_PATH =
  /(?:^|\/)(?:gateway|kernel-host|plugins?|runtime-cpp|document-renderer|presentation-qa)(?:\/|$)/iu;
const REQUIRED_FILES = Object.freeze([
  "editors/main/doc.mjs",
  "editors/main/sheet.mjs",
  "editors/main/slide.mjs",
  "editors/main/harfbuzz.wasm",
  "editors/preload/doc.cjs",
  "editors/preload/sheet.cjs",
  "editors/preload/slide.cjs",
  "editors/renderer/doc/index.html",
  "editors/renderer/sheet/index.html",
  "editors/renderer/slide/index.html",
]);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function exactKeys(value, keys, label) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())
  ) {
    throw new Error(`${label} is invalid.`);
  }
}

function safeRelative(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\\") ||
    value.startsWith("/") ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("Cata Office editor manifest path is unsafe.");
  }
  return value;
}

function expectedPlatform(platform, arch) {
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  throw new Error(`unsupported Cata Office platform: ${platform}-${arch}`);
}

async function verifiedFile(root, entry) {
  const relative = safeRelative(entry.path);
  const absolute = path.join(root, ...relative.split("/"));
  const status = await lstat(absolute);
  if (!status.isFile() || status.isSymbolicLink() || status.size !== entry.length) {
    throw new Error(`Cata Office editor file is invalid: ${relative}`);
  }
  const bytes = await readFile(absolute);
  if (!DIGEST.test(entry.sha256) || sha256(bytes) !== entry.sha256) {
    throw new Error(`Cata Office editor file digest does not match: ${relative}`);
  }
  return absolute;
}

export async function resolveCataOfficeEditorLayout({
  desktopRoot,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  if (!path.isAbsolute(desktopRoot)) {
    throw new Error("Cata Office desktop root must be absolute.");
  }
  const unpackedDesktopRoot = desktopRoot.includes("app.asar")
    ? `${desktopRoot}.unpacked`
    : desktopRoot;
  const editorRoot = await realpath(path.join(unpackedDesktopRoot, "build", "cata-office"));
  const rootStatus = await lstat(editorRoot);
  if (!rootStatus.isDirectory() || rootStatus.isSymbolicLink()) {
    throw new Error("Cata Office editor root is invalid.");
  }
  const manifestPath = path.join(editorRoot, "cata-office-editor-manifest.json");
  const manifestStatus = await lstat(manifestPath);
  if (
    !manifestStatus.isFile() ||
    manifestStatus.isSymbolicLink() ||
    manifestStatus.size > 512 * 1024
  ) {
    throw new Error("Cata Office editor manifest is invalid.");
  }
  const manifestBytes = await readFile(manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error("Cata Office editor manifest is invalid.");
  }
  exactKeys(manifest, ["schemaVersion", "platform", "files"], "Cata Office editor manifest");
  if (
    manifest.schemaVersion !== 1 ||
    manifest.platform !== expectedPlatform(platform, arch) ||
    !Array.isArray(manifest.files)
  ) {
    throw new Error("Cata Office editor manifest identity is invalid.");
  }
  const aliases = new Set();
  let previous = "";
  const resolved = new Map();
  for (const entry of manifest.files) {
    exactKeys(entry, ["path", "length", "sha256"], "Cata Office editor manifest entry");
    const relative = safeRelative(entry.path);
    if (RETIRED_EDITOR_PAYLOAD_PATH.test(relative)) {
      throw new Error("Cata Office editor bundle includes retired runtime payload.");
    }
    const alias = relative.toLowerCase();
    if (
      compareUtf8(previous, relative) >= 0 ||
      aliases.has(alias) ||
      !Number.isSafeInteger(entry.length) ||
      entry.length < 0
    ) {
      throw new Error("Cata Office editor manifest file list is invalid.");
    }
    previous = relative;
    aliases.add(alias);
    resolved.set(relative, await verifiedFile(editorRoot, entry));
  }
  for (const required of REQUIRED_FILES) {
    if (!resolved.has(required)) {
      throw new Error(`Cata Office editor bundle is missing ${required}.`);
    }
  }
  const sidecarName = platform === "win32" ? "xlsx-sidecar.exe" : "xlsx-sidecar";
  const sidecar = resolved.get(`native/${sidecarName}`);
  if (!sidecar) {
    throw new Error("Cata Office editor bundle is missing its XLSX sidecar.");
  }
  if (platform !== "win32" && ((await lstat(sidecar)).mode & 0o111) === 0) {
    throw new Error("Cata Office XLSX sidecar is not executable.");
  }
  return Object.freeze({
    root: editorRoot,
    // Optional for older editor bundles. Only manifest-verified files are offered to tasks.
    fileTools: resolved.has("tools/xlsx-runner.cjs")
      ? Object.freeze({ xlsxRunner: resolved.get("tools/xlsx-runner.cjs"), xlsxSidecar: sidecar })
      : null,
    manifestDigest: `sha256:${sha256(manifestBytes)}`,
    editors: Object.freeze({
      document: Object.freeze({
        main: resolved.get("editors/main/doc.mjs"),
        preload: resolved.get("editors/preload/doc.cjs"),
        renderer: resolved.get("editors/renderer/doc/index.html"),
      }),
      spreadsheet: Object.freeze({
        main: resolved.get("editors/main/sheet.mjs"),
        preload: resolved.get("editors/preload/sheet.cjs"),
        renderer: resolved.get("editors/renderer/sheet/index.html"),
        sidecar,
      }),
      presentation: Object.freeze({
        main: resolved.get("editors/main/slide.mjs"),
        preload: resolved.get("editors/preload/slide.cjs"),
        renderer: resolved.get("editors/renderer/slide/index.html"),
      }),
    }),
  });
}
