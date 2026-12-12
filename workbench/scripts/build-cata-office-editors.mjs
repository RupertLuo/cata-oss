#!/usr/bin/env node
// Boundary: build-time assembly of embedded human editors and a separate file-only XLSX CLI.
// The file CLI reuses the spreadsheet engine without editor sessions. This bundle contains
// no Agent Skill, MCP catalog, gateway, token, kernel host, template, or runtime supervisor.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { build as esbuild } from "esbuild";

export const CATA_OFFICE_EDITOR_MANIFEST = "cata-office-editor-manifest.json";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const execFileAsync = promisify(execFile);
const RETIRED_PAYLOAD_PATH_SEGMENTS = new Set([
  "gateway",
  "kernel-host",
  "plugin",
  "plugins",
  "runtime-cpp",
  "document-renderer",
  "presentation-qa",
]);
const RETIRED_STANDALONE_MAIN_MARKERS = [
  "electron-updater",
  "initDocsAutoUpdater",
  "startDocsStandalone",
  "startSheetsStandalone",
  "startSlidesStandalone",
];

export async function renameWithTransientRetry(
  source,
  destination,
  { renamePath = rename, sleep = delay, attempts = 8 } = {},
) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renamePath(source, destination);
      return;
    } catch (error) {
      const transient = error?.code === "EPERM" || error?.code === "EBUSY";
      if (!transient || attempt + 1 >= attempts) throw error;
      await sleep(Math.min(50 * 2 ** attempt, 1_000));
    }
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function editorPath(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\\") ||
    value.startsWith("/") ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`unsafe Cata Office editor path: ${String(value)}`);
  }
  if (value.split("/").some((part) => RETIRED_PAYLOAD_PATH_SEGMENTS.has(part))) {
    throw new Error(`retired Cata Office payload path: ${value}`);
  }
  return value;
}

function assertEmbeddedEditorPayload(entryPath, bytes) {
  if (!/^editors\/main\/(?:doc|sheet|slide)\.mjs$/u.test(entryPath)) return;
  const source = Buffer.from(bytes).toString("utf8");
  const marker = RETIRED_STANDALONE_MAIN_MARKERS.find((candidate) => source.includes(candidate));
  if (marker) {
    throw new Error(
      `embedded editor main carries retired standalone payload marker: ${marker}`,
    );
  }
}

async function realFile(file, label) {
  const status = await lstat(file);
  if (!status.isFile() || status.isSymbolicLink()) {
    throw new Error(`${label} must be a non-symlink regular file.`);
  }
  return readFile(file);
}

async function collectFiles(directory, prefix) {
  const entries = [];
  async function visit(current, relative = "") {
    const children = await readdir(current, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const child of children) {
      const absolute = path.join(current, child.name);
      const childRelative = relative ? `${relative}/${child.name}` : child.name;
      const status = await lstat(absolute);
      if (status.isSymbolicLink()) {
        throw new Error(`editor asset must not be a symlink: ${childRelative}`);
      }
      if (status.isDirectory()) await visit(absolute, childRelative);
      else if (status.isFile()) {
        entries.push({ path: `${prefix}/${childRelative}`, bytes: await readFile(absolute) });
      } else {
        throw new Error(`unsupported editor asset: ${childRelative}`);
      }
    }
  }
  await visit(directory);
  return entries;
}

async function buildEditorApps(workbenchRoot) {
  for (const packageName of ["@genoffice/docs", "@genoffice/sheets", "@genoffice/slides"]) {
    const executable = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "pnpm";
    const arguments_ = process.platform === "win32"
      ? ["/d", "/s", "/c", "pnpm.cmd", "--dir", "office/engine", "--filter", packageName, "run", "build"]
      : ["--dir", "office/engine", "--filter", packageName, "run", "build"];
    await execFileAsync(executable, arguments_, {
      cwd: workbenchRoot,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
  }
}

export async function bundleCataOfficeEditor(entryPoint, options = {}) {
  const result = await esbuild({
    entryPoints: [entryPoint],
    bundle: true,
    platform: "node",
    format: options.format ?? "esm",
    plugins: [
      {
        name: "cata-office-editor-wasm-asset",
        setup(build) {
          build.onResolve({ filter: /harfbuzz\.wasm\?asset$/ }, () => ({
            path: "harfbuzz.wasm",
            namespace: "cata-office-editor-wasm",
          }));
          build.onLoad({ filter: /.*/, namespace: "cata-office-editor-wasm" }, () => ({
            contents: [
              'import { fileURLToPath } from "node:url";',
              'export default fileURLToPath(new URL("./harfbuzz.wasm", import.meta.url));',
            ].join("\n"),
            loader: "js",
          }));
        },
      },
    ],
    target: "node24",
    write: false,
    banner: {
      js: "import { createRequire as __cataCreateRequire } from 'node:module'; const require = __cataCreateRequire(import.meta.url);",
    },
    legalComments: "none",
    sourcemap: false,
    external: options.external ?? [],
  });
  if (result.outputFiles.length !== 1) {
    throw new Error("Cata Office editor bundle output is ambiguous.");
  }
  return result.outputFiles[0].contents;
}

export async function bundleXlsxFileRunner({ workbenchRoot = repositoryRoot } = {}) {
  const result = await esbuild({
    entryPoints: [path.join(workbenchRoot, "office/engine/apps/sheets/src/file-tools/xlsx-runner-entry.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    write: false,
    legalComments: "none",
    sourcemap: false,
  });
  if (result.outputFiles.length !== 1) throw new Error("XLSX file runner output is ambiguous.");
  return result.outputFiles[0].contents;
}

export function resolveCataOfficeSidecarArtifact({
  workbenchRoot = repositoryRoot,
  cargoTargetDirectory = process.env.CARGO_TARGET_DIR?.trim() || "target",
  platform = hostPlatform(),
} = {}) {
  if (!path.isAbsolute(workbenchRoot)) throw new Error("Cata Office source root must be absolute.");
  const targetRoot = path.resolve(workbenchRoot, cargoTargetDirectory);
  const sidecar = platform === "windows-x64" ? "xlsx-sidecar.exe" : "xlsx-sidecar";
  return path.join(targetRoot, "release", sidecar);
}

async function loadEditorEntries(workbenchRoot, bundle, platform, cargoTargetDirectory) {
  const engineRoot = path.join(workbenchRoot, "office", "engine");
  const entries = [];
  entries.push({ path: "tools/xlsx-runner.cjs", bytes: await bundleXlsxFileRunner({ workbenchRoot }) });
  const editors = [
    ["docs", "doc", "document"],
    ["sheets", "sheet", "spreadsheet"],
    ["slides", "slide", "presentation"],
  ];
  for (const [appName, runtimeName] of editors) {
    entries.push({
      path: `editors/main/${runtimeName}.mjs`,
      bytes: await bundle(
        path.join(engineRoot, "apps", appName, "src", "main", "embedded.ts"),
        { external: ["electron"], format: "esm" },
      ),
    });
    entries.push({
      path: `editors/preload/${runtimeName}.cjs`,
      bytes: await realFile(
        path.join(engineRoot, "apps", appName, "out", "preload", "index.js"),
        `${appName} preload`,
      ),
    });
    entries.push(
      ...(await collectFiles(
        path.join(engineRoot, "apps", appName, "out", "renderer"),
        `editors/renderer/${runtimeName}`,
      )),
    );
  }
  entries.push({
    path: "editors/main/harfbuzz.wasm",
    bytes: await realFile(
      path.join(engineRoot, "apps", "slides", "node_modules", "harfbuzzjs", "dist", "harfbuzz.wasm"),
      "HarfBuzz WASM",
    ),
  });
  const sidecar = platform === "windows-x64" ? "xlsx-sidecar.exe" : "xlsx-sidecar";
  entries.push({
    path: `native/${sidecar}`,
    bytes: await realFile(resolveCataOfficeSidecarArtifact({
      workbenchRoot,
      cargoTargetDirectory,
      platform,
    }), "XLSX sidecar"),
  });
  return entries;
}

function hostPlatform() {
  if (process.platform === "win32" && process.arch === "x64") return "windows-x64";
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "darwin" && process.arch === "x64") return "darwin-x64";
  throw new Error(`unsupported Cata Office platform: ${process.platform}-${process.arch}`);
}

export function createCataOfficeEditorManifest(entries, platform = hostPlatform()) {
  const aliases = new Set();
  const files = entries.map(({ path: entryPath, bytes }) => {
    const safePath = editorPath(entryPath);
    if (!(bytes instanceof Uint8Array)) throw new Error(`editor bytes are invalid: ${safePath}`);
    assertEmbeddedEditorPayload(safePath, bytes);
    const alias = safePath.toLowerCase();
    if (aliases.has(alias)) throw new Error(`duplicate Cata Office editor path: ${safePath}`);
    aliases.add(alias);
    return { path: safePath, length: bytes.byteLength, sha256: sha256(bytes) };
  }).sort((left, right) => Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")));
  return { schemaVersion: 1, platform, files };
}

export async function refreshCataOfficeSidecarManifest({
  editorRoot,
  platform = hostPlatform(),
} = {}) {
  if (!path.isAbsolute(editorRoot)) throw new Error("Cata Office editor root must be absolute.");
  const manifestPath = path.join(editorRoot, CATA_OFFICE_EDITOR_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest?.schemaVersion !== 1 || manifest.platform !== platform || !Array.isArray(manifest.files)) {
    throw new Error("Cata Office editor manifest identity is invalid.");
  }
  const sidecarPath = `native/${platform === "windows-x64" ? "xlsx-sidecar.exe" : "xlsx-sidecar"}`;
  const matches = manifest.files.filter((entry) => entry?.path === sidecarPath);
  if (matches.length !== 1) throw new Error("Cata Office editor manifest has no unique XLSX sidecar.");
  const bytes = await realFile(path.join(editorRoot, ...sidecarPath.split("/")), "XLSX sidecar");
  manifest.files[manifest.files.indexOf(matches[0])] = {
    path: sidecarPath,
    length: bytes.byteLength,
    sha256: sha256(bytes),
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function writeEntry(root, entry) {
  const destination = path.join(root, ...editorPath(entry.path).split("/"));
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, entry.bytes, { flag: "wx" });
  if (entry.path === "native/xlsx-sidecar") await chmod(destination, 0o755);
}

export async function stageCataOfficeEditors({
  workbenchRoot = repositoryRoot,
  outputDirectory,
  platform = hostPlatform(),
  cargoTargetDirectory,
  bundle = bundleCataOfficeEditor,
  editorEntries,
} = {}) {
  if (!path.isAbsolute(workbenchRoot) || !path.isAbsolute(outputDirectory)) {
    throw new Error("Cata Office source and output roots must be absolute.");
  }
  if (path.basename(outputDirectory) !== "cata-office") {
    throw new Error("Cata Office output must end in a dedicated cata-office directory.");
  }
  if (editorEntries === undefined) await buildEditorApps(workbenchRoot);
  const entries = editorEntries ?? (await loadEditorEntries(
    workbenchRoot,
    bundle,
    platform,
    cargoTargetDirectory,
  ));
  const manifest = createCataOfficeEditorManifest(entries, platform);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const staging = path.join(path.dirname(outputDirectory), `.cata-office-editors-stage-${process.pid}-${Date.now()}`);
  await mkdir(path.dirname(outputDirectory), { recursive: true });
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: false });
  try {
    for (const entry of entries) await writeEntry(staging, entry);
    await writeEntry(staging, { path: CATA_OFFICE_EDITOR_MANIFEST, bytes: manifestBytes });
    await rm(outputDirectory, { recursive: true, force: true });
    await renameWithTransientRetry(staging, outputDirectory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return Object.freeze({
    outputDirectory,
    manifest,
    manifestDigest: `sha256:${sha256(manifestBytes)}`,
  });
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const outputIndex = process.argv.indexOf("--output");
  const platformIndex = process.argv.indexOf("--platform");
  const outputDirectory = outputIndex >= 0 ? path.resolve(process.argv[outputIndex + 1] ?? "") : null;
  if (!outputDirectory) {
    throw new Error("usage: build-cata-office-editors --output ABSOLUTE_PATH [--platform PLATFORM]");
  }
  const result = await stageCataOfficeEditors({
    outputDirectory,
    platform: platformIndex >= 0 ? process.argv[platformIndex + 1] : hostPlatform(),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
