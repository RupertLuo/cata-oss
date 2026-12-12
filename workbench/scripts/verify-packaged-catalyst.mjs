import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

import { validatePowerShellRuntimeLock } from "../apps/desktop/electron/private-powershell.mjs";
import {
  validateContainedFileSymlink,
} from "./packaging/runtime/desktop-bundled-runtime.mjs";
import {
  desktopRuntimeComponentSetId,
  validatePublishedDesktopRuntimeLock,
} from "./release/desktop-runtime-oss.mjs";

const execFileAsync = promisify(execFile);
export const MAC_UPDATE_ARCHIVE_LIMIT_BYTES = 1024 * 1024 * 1024;
const DESKTOP_COMPONENTS = {
  "darwin-arm64": ["funasr"],
  "windows-x64": ["funasr"],
};
const EXTERNAL_PREFIXES = [
  "funasr/models",
];

export async function verifyMacUpdateArchiveSize(artifactPaths, statImpl = lstat) {
  const archives = artifactPaths.filter((file) => path.extname(file).toLowerCase() === ".zip");
  if (archives.length !== 1) throw new Error("macOS release must produce exactly one update ZIP.");
  const metadata = await statImpl(archives[0]);
  if (!metadata.isFile() || metadata.isSymbolicLink?.() || metadata.size >= MAC_UPDATE_ARCHIVE_LIMIT_BYTES) {
    throw new Error("macOS update ZIP must remain below 1 GiB.");
  }
}

export async function verifySlimCatalystPackage(catalystRoot, { platform } = {}) {
  try {
    const root = path.resolve(catalystRoot);
    const active = await readBoundedJson(path.join(root, "active.json"));
    if (active?.schemaVersion !== 4 || !DESKTOP_COMPONENTS[active.platform]
      || (platform && active.platform !== platform)) throw new Error("schema-v4 platform mismatch");
    if (!hasExactFields(active, ["schemaVersion", "platform", "bundled", "external"])
      || !hasExactFields(active.bundled, [
        "sourceCommit", "codexRevision", "catalystPackageVersion",
        "privateSkillBundleFormat", "privateProtocolVersion", "protocolSchemaDigest",
        "coreContentId", "skillContentId", "skillReleaseId", "manifestPath",
        "manifestDigest", "paths",
      ])
      || !hasExactFields(active.bundled?.paths, ["core", "appServer", "privateSkillsRelease"])
      || !hasExactFields(active.external, [
        "lockRelativePath", "lockDigest", "componentSetId", "components",
      ])
      || !/^[0-9a-f]{40}$/u.test(active.bundled?.sourceCommit ?? "")
      || !/^[0-9a-f]{40}$/u.test(active.bundled?.codexRevision ?? "")
      || typeof active.bundled?.catalystPackageVersion !== "string"
      || !Number.isSafeInteger(active.bundled?.privateSkillBundleFormat)
      || active.bundled.privateSkillBundleFormat <= 0
      || !Number.isSafeInteger(active.bundled?.privateProtocolVersion)
      || active.bundled.privateProtocolVersion <= 0) throw new Error("invalid bundled source identity");
    for (const value of [
      active.bundled?.protocolSchemaDigest,
      active.bundled?.coreContentId,
      active.bundled?.skillContentId,
      active.bundled?.manifestDigest,
      active.external?.lockDigest,
      active.external?.componentSetId,
    ]) if (!/^[0-9a-f]{64}$/u.test(value ?? "")) throw new Error("invalid composite identity");

    const expectedNames = DESKTOP_COMPONENTS[active.platform];
    const componentEntries = Object.entries(active.external?.components ?? {}).sort();
    if (componentEntries.length !== expectedNames.length
      || expectedNames.some((name) => !/^[0-9a-f]{64}$/u.test(active.external.components[name] ?? ""))) {
      throw new Error("invalid external component set");
    }
    const lockRelative = active.external?.lockRelativePath;
    if (lockRelative !== "desktop-runtime.lock.json") throw new Error("invalid Runtime lock path");
    const lockPath = resolveContained(root, lockRelative, "Runtime lock");
    if (await sha256(lockPath) !== active.external.lockDigest) {
      throw new Error("Runtime lock digest mismatch");
    }
    const lock = await readBoundedJson(lockPath);
    validatePublishedDesktopRuntimeLock(lock, { requiredPlatforms: [active.platform] });
    const selected = lock?.platforms?.[active.platform];
    if (!selected || selected.componentSetId !== active.external.componentSetId) {
      throw new Error("Runtime lock identity mismatch");
    }
    if (desktopRuntimeComponentSetId({
      platform: active.platform,
      components: selected.components ?? [],
      identityVersion: lock.schemaVersion === 2 ? 1 : 2,
    }) !== selected.componentSetId) {
      throw new Error("Runtime component-set identity mismatch");
    }
    const lockedComponents = new Map((selected.components ?? []).map((entry) => [entry?.name, entry?.contentId]));
    if (lockedComponents.size !== expectedNames.length
      || expectedNames.some((name) => lockedComponents.get(name) !== active.external.components[name])) {
      throw new Error("Runtime component lock mismatch");
    }

    const expectedPaths = active.platform === "windows-x64" ? {
      core: "bin/catalyst-core-service.exe",
      appServer: "bin/catalyst-app-server.exe",
    } : {
      core: "bin/catalyst-core-service",
      appServer: "bin/catalyst-app-server",
    };
    if (active.bundled?.manifestPath !== "bundled-manifest.json"
      || active.bundled?.paths?.core !== expectedPaths.core
      || active.bundled?.paths?.appServer !== expectedPaths.appServer
      || active.bundled?.paths?.privateSkillsRelease !== "skills") {
      throw new Error("invalid bundled path contract");
    }
    const manifestRelative = active.bundled.manifestPath;
    const manifestPath = resolveContained(root, manifestRelative, "bundled manifest");
    if (await sha256(manifestPath) !== active.bundled.manifestDigest) {
      throw new Error("bundled manifest digest mismatch");
    }
    const manifest = await readBoundedJson(manifestPath);
    if (manifest?.schemaVersion !== 2 || manifest.platform !== active.platform
      || manifest.sourceCommit !== active.bundled.sourceCommit
      || manifest.codexRevision !== active.bundled.codexRevision
      || !Array.isArray(manifest.files) || manifest.files.length < 1
      || !Array.isArray(manifest.links)) {
      throw new Error("bundled manifest identity mismatch");
    }
    const expectedFiles = new Set();
    for (const file of manifest.files) {
      if (!validBundledFile(file) || expectedFiles.has(file.path)) throw new Error("invalid bundled file record");
      if (file.path === "runtime/node" || file.path.startsWith("runtime/node/")) {
        throw new Error("standalone Node Runtime was bundled");
      }
      expectedFiles.add(file.path);
      if (EXTERNAL_PREFIXES.some((prefix) => file.path === prefix || file.path.startsWith(`${prefix}/`))) {
        throw new Error("external Runtime was bundled");
      }
      const target = resolveContained(root, file.path, "bundled file");
      const metadata = await lstat(target);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== file.length
        || await sha256(target) !== file.sha256
        || (process.platform !== "win32" && Boolean(metadata.mode & 0o111) !== file.executable)) {
        throw new Error("bundled file integrity mismatch");
      }
    }
    for (const link of manifest.links) {
      if (!validBundledLink(link) || expectedFiles.has(link.path)) {
        throw new Error("invalid bundled symlink record");
      }
      expectedFiles.add(link.path);
      if (link.path === "runtime/node" || link.path.startsWith("runtime/node/")) {
        throw new Error("standalone Node Runtime was bundled");
      }
      if (EXTERNAL_PREFIXES.some((prefix) => link.path === prefix || link.path.startsWith(`${prefix}/`))) {
        throw new Error("external Runtime was bundled");
      }
      await validateContainedFileSymlink(root, link.path, link.target);
    }
    for (const required of [
      active.bundled?.paths?.core,
      active.bundled?.paths?.appServer,
      `${active.bundled?.paths?.privateSkillsRelease}/private-skills.bundle`,
      `${active.bundled?.paths?.privateSkillsRelease}/private-skills-manifest.json`,
      active.platform === "windows-x64" ? "runtime/python/python.exe" : "runtime/python/bin/python3",
      active.platform === "windows-x64" ? "runtime/pandoc/pandoc.exe" : "runtime/pandoc/pandoc",
      active.platform === "windows-x64" ? "funasr/bin/catalyst-funasr.exe" : "funasr/funasr",
      "funasr/config.json",
      ...(active.platform === "windows-x64" ? ["runtime/powershell/7/pwsh.exe"] : []),
    ]) if (!expectedFiles.has(required)) throw new Error("required bundled file is missing");

    const actual = await collectSlimFiles(root);
    actual.delete("active.json");
    actual.delete(manifestRelative);
    actual.delete(lockRelative);
    if (actual.size !== expectedFiles.size || [...actual].some((relative) => !expectedFiles.has(relative))) {
      throw new Error("unexpected packaged file inventory");
    }
  } catch (error) {
    throw new Error(`Slim Catalyst package verification failed: ${error.message}`);
  }
}

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

export async function verifyMacAudioInputEntitlement(
  appPath,
  inspect = inspectMacEntitlements,
) {
  const entitlements = await inspect(appPath);
  if (!/<key>\s*com\.apple\.security\.device\.audio-input\s*<\/key>\s*<true\s*\/>/u
    .test(entitlements)) {
    throw new Error("signed macOS application is missing the audio-input entitlement");
  }
}

async function inspectMacEntitlements(appPath) {
  const { stdout, stderr } = await execFileAsync(
    "/usr/bin/codesign",
    ["-d", "--entitlements", ":-", appPath],
    { encoding: "utf8", maxBuffer: 1024 * 1024 },
  );
  return `${stdout}${stderr}`;
}

export async function verifyRendererBundle(desktopRoot) {
  const dist = path.join(path.resolve(desktopRoot), "dist");
  const index = path.join(dist, "index.html");
  let html;
  try {
    html = await readFile(index, "utf8");
  } catch {
    throw new Error("renderer bundle is missing: dist/index.html");
  }

  const references = [...html.matchAll(/(?:src|href)="(\.\/[^"?#]+)(?:[?#][^"]*)?"/gu)]
    .map((match) => match[1]);
  for (const reference of references) {
    const relative = reference.slice(2);
    const asset = path.resolve(dist, relative);
    if (!asset.startsWith(`${dist}${path.sep}`)) {
      throw new Error(`unsafe renderer asset: ${reference}`);
    }
    try {
      if (!(await lstat(asset)).isFile()) throw new Error("not a file");
    } catch {
      throw new Error(`renderer asset is missing: dist/${normalize(relative)}`);
    }
  }
}

export async function verifyIdenticalTrees(sourceRoot, packagedRoot) {
  const [source, packaged] = await Promise.all([
    treeEntries(sourceRoot),
    treeEntries(packagedRoot),
  ]);
  const paths = new Set([...source.keys(), ...packaged.keys()]);
  for (const relative of [...paths].sort()) {
    const expected = source.get(relative);
    const actual = packaged.get(relative);
    if (!expected || !actual || expected !== actual) {
      throw new Error(`packaged Catalyst resource differs: ${relative}`);
    }
  }
}

export async function verifyManagedRuntimeSmoke(
  catalystRoot,
  { desktopExecutable, run = runExecutable } = {},
) {
  if (typeof desktopExecutable !== "string" || !desktopExecutable) {
    throw new Error("desktop executable is required for the Electron Node smoke test");
  }
  const active = JSON.parse(await readFile(path.join(catalystRoot, "active.json"), "utf8"));
  const selected = packagedSmokePaths(active);
  const releaseRuntime = path.join(
    catalystRoot,
    path.dirname(path.dirname(selected.appServer)),
  );
  const runtime = path.join(releaseRuntime, "runtime");
  const pythonRoot = path.join(runtime, "python");
  const pythonIdentity = JSON.parse(
    await readFile(path.join(pythonRoot, "runtime.lock.json"), "utf8"),
  );
  const python = resolveEntrypoint(pythonRoot, pythonIdentity.executable);
  const environment = {
    ...process.env,
    CATALYST_PYTHON_PATH: python,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    PATH: [path.dirname(python), process.env.PATH].filter(Boolean).join(path.delimiter),
  };

  if (
    await run(desktopExecutable, ["-e", "process.stdout.write('CATALYST_NODE_OK')"], {
      cwd: runtime,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    })
    !== "CATALYST_NODE_OK"
  ) {
    throw new Error("Electron Node host smoke test failed");
  }
  const pythonProbe = [
    "import importlib, json, sys",
    "for name in ['docx', 'lxml.etree', 'openpyxl', 'pdf2image', 'PIL.Image', 'pptx', 'xlsxwriter']:",
    "    importlib.import_module(name)",
    "print(json.dumps({'version': '.'.join(map(str, sys.version_info[:3]))}))",
  ].join("\n");
  const pythonResult = JSON.parse(
    await run(python, ["-I", "-B", "-c", pythonProbe], { cwd: runtime, env: environment }),
  );
  if (pythonResult.version !== pythonIdentity.pythonVersion) {
    throw new Error("packaged Python version mismatch");
  }
}

export async function verifyPowerShellRuntimeSmoke(catalystRoot, run = runExecutable) {
  try {
    const root = path.resolve(catalystRoot);
    const active = JSON.parse(await readFile(path.join(root, "active.json"), "utf8"));
    const selected = packagedSmokePaths(active);
    if (active.platform !== "windows-x64") {
      throw new Error("private PowerShell is supported only by the Windows Runtime");
    }
    const runtime = path.join(root, path.dirname(path.dirname(selected.appServer)), "runtime");
    const lock = validatePowerShellRuntimeLock(JSON.parse(await readFile(
      path.join(runtime, "powershell", "runtime.lock.json"),
      "utf8",
    )));
    const executable = path.join(runtime, "powershell", "7", lock.executable);
    const metadata = await lstat(executable);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error("PowerShell Runtime executable is missing");
    }
    const common = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
    const version = await run(executable, [...common, "$PSVersionTable.PSVersion.ToString()"], {
      cwd: runtime,
    });
    if (version !== lock.version) throw new Error("PowerShell Runtime version mismatch");
    const output = await run(executable, [...common, "[Console]::Out.Write('CATALYST_PWSH_OK')"], {
      cwd: runtime,
    });
    if (output !== "CATALYST_PWSH_OK") throw new Error("PowerShell Runtime command smoke failed");
  } catch (error) {
    throw new Error(`Packaged PowerShell smoke failed: ${error.message}`);
  }
}

export async function verifyFunAsrRuntimeSmoke(catalystRoot, run = runExecutable) {
  try {
    const root = path.resolve(catalystRoot);
    const active = JSON.parse(await readFile(path.join(root, "active.json"), "utf8"));
    const selected = packagedSmokePaths(active);
    const binary = resolveContained(root, selected.funasrBinary, "FunASR binary");
    const config = resolveContained(root, selected.funasrConfig, "FunASR config");
    const windows = active.platform === "windows-x64" || binary.endsWith(".exe");
    const funasrRoot = windows ? path.dirname(path.dirname(binary)) : path.dirname(binary);
    if (config !== path.join(funasrRoot, "config.json")) {
      throw new Error("FunASR config is outside the selected Runtime root");
    }
    const sidecar = windows
      ? path.join(funasrRoot, "bin", "nano", "catalyst-funasr-nano-sidecar.exe")
      : path.join(funasrRoot, "funasr-nano-sidecar");
    for (const [label, target] of [
      ["binary", binary],
      ["sidecar", sidecar],
      ["config", config],
    ]) {
      const metadata = await lstat(target);
      if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`FunASR ${label} is missing`);
      if (
        !windows
        && process.platform !== "win32"
        && (label === "binary" || label === "sidecar")
        && (metadata.mode & 0o111) === 0
      ) {
        throw new Error(`FunASR ${label} is not executable`);
      }
    }

    if ((await readdir(funasrRoot)).includes("models")) {
      throw new Error("FunASR Runtime must not bundle models");
    }
    const libraryRoot = path.join(funasrRoot, windows ? "bin" : "lib");
    const libraries = await readdir(libraryRoot, { recursive: true });
    const librarySuffix = windows ? ".dll" : ".dylib";
    if (!libraries.some((entry) => entry.endsWith(librarySuffix))) throw new Error("FunASR libraries are missing");
    const licenses = await readdir(path.join(funasrRoot, "licenses"));
    if (!licenses.some((entry) => /license/i.test(entry))) throw new Error("FunASR licenses are missing");

    await run(binary, ["--help"], { cwd: funasrRoot, timeout: 60_000 });
    await run(binary, ["finish-live", "--help"], { cwd: funasrRoot, timeout: 60_000 });
  } catch (error) {
    throw new Error(`Packaged FunASR smoke failed: ${error.message}`);
  }
}

function packagedSmokePaths(active) {
  if (active?.schemaVersion !== 4
    || !DESKTOP_COMPONENTS[active.platform]
    || typeof active.bundled?.paths?.appServer !== "string") {
    throw new Error("packaged Catalyst vendor schema is obsolete");
  }
  return {
    appServer: active.bundled.paths.appServer,
    funasrBinary: active.platform === "windows-x64"
      ? "funasr/bin/catalyst-funasr.exe"
      : "funasr/funasr",
    funasrConfig: "funasr/config.json",
  };
}

async function readBoundedJson(file) {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 2 || metadata.size > 16 * 1024 * 1024) {
    throw new Error("metadata file is invalid");
  }
  return JSON.parse(await readFile(file, "utf8"));
}

function validBundledFile(file) {
  return file && typeof file === "object" && !Array.isArray(file)
    && Object.keys(file).sort().join("\0") === ["executable", "length", "path", "sha256"].join("\0")
    && typeof file.path === "string" && file.path.length > 0 && file.path.length <= 512
    && !path.isAbsolute(file.path) && !file.path.includes("\\")
    && file.path.split("/").every((segment) => segment && segment !== "." && segment !== "..")
    && !/[\u0000-\u001f\u007f]/u.test(file.path)
    && Number.isSafeInteger(file.length) && file.length >= 0
    && /^[0-9a-f]{64}$/u.test(file.sha256 ?? "")
    && typeof file.executable === "boolean";
}

function validBundledLink(link) {
  return link && typeof link === "object" && !Array.isArray(link)
    && Object.keys(link).sort().join("\0") === ["path", "target"].join("\0")
    && typeof link.path === "string" && link.path.length > 0 && link.path.length <= 512
    && !path.isAbsolute(link.path) && !link.path.includes("\\")
    && link.path.split("/").every((segment) => segment && segment !== "." && segment !== "..")
    && !/[\u0000-\u001f\u007f]/u.test(link.path)
    && typeof link.target === "string" && link.target.length > 0 && link.target.length <= 512
    && !path.isAbsolute(link.target) && !link.target.includes("\\")
    && !/[\u0000-\u001f\u007f]/u.test(link.target);
}

async function collectSlimFiles(root, relative = "", result = new Set()) {
  const directory = relative ? resolveContained(root, relative, "package directory") : root;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink() || entry.isFile()) result.add(child);
    else if (entry.isDirectory()) await collectSlimFiles(root, child, result);
    else throw new Error("special files are not allowed");
  }
  return result;
}

async function treeEntries(root) {
  const entries = new Map();
  await visit(root, "", entries);
  return entries;
}

async function visit(root, relative, entries) {
  const directory = path.join(root, relative);
  for (const name of await readdir(directory)) {
    const childRelative = relative ? path.join(relative, name) : name;
    const child = path.join(root, childRelative);
    const metadata = await lstat(child);
    if (metadata.isDirectory()) {
      await visit(root, childRelative, entries);
    } else if (metadata.isSymbolicLink()) {
      entries.set(normalize(childRelative), `link:${await readlink(child)}`);
    } else if (metadata.isFile()) {
      entries.set(
        normalize(childRelative),
        `file:${metadata.size}:${await sha256(child)}`,
      );
    } else {
      throw new Error(`unsupported Catalyst resource: ${normalize(childRelative)}`);
    }
  }
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(digest.digest("hex")));
  });
}

function normalize(relative) {
  return relative.split(path.sep).join("/");
}

function resolveEntrypoint(root, entrypoint) {
  const resolved = path.resolve(root, entrypoint);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error("unsafe packaged managed Runtime entrypoint");
  }
  return resolved;
}

function resolveContained(root, relative, label) {
  if (typeof relative !== "string" || !relative || path.isAbsolute(relative)) {
    throw new Error(`${label} path is invalid`);
  }
  const base = path.resolve(root);
  const resolved = path.resolve(base, ...relative.split("/"));
  if (resolved === base || !resolved.startsWith(`${base}${path.sep}`)) {
    throw new Error(`${label} escaped its root`);
  }
  return resolved;
}

async function runExecutable(executable, args, options) {
  const result = await execFileAsync(executable, args, {
    ...options,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
  });
  return result.stdout.trim();
}

async function runCli() {
  const rootIndex = process.argv.indexOf("--catalyst-root");
  if (rootIndex >= 0 && process.argv[rootIndex + 1]) {
    const catalystRoot = path.resolve(process.argv[rootIndex + 1]);
    await verifySlimCatalystPackage(catalystRoot);
    const active = JSON.parse(await readFile(path.join(catalystRoot, "active.json"), "utf8"));
    await verifyManagedRuntimeSmoke(catalystRoot, {
      desktopExecutable: packagedDesktopExecutable(catalystRoot, active.platform),
    });
    await verifyFunAsrRuntimeSmoke(catalystRoot);
    if (active.platform === "windows-x64") await verifyPowerShellRuntimeSmoke(catalystRoot);
    process.stdout.write("Packaged Catalyst Runtime verified.\n");
    return;
  }
  const index = process.argv.indexOf("--platform");
  const platform = index >= 0 ? process.argv[index + 1] : null;
  if (!new Set(["darwin-arm64", "windows-x64"]).has(platform)) {
    throw new Error("--platform must be darwin-arm64 or windows-x64");
  }
  const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const catalystRoot = path.join(repoRoot, "apps", "desktop", "vendor", "catalyst", platform);
  const electronDist = path.join(repoRoot, "apps", "desktop", "node_modules", "electron", "dist");
  await verifyManagedRuntimeSmoke(catalystRoot, {
    desktopExecutable: platform === "windows-x64"
      ? path.join(electronDist, "electron.exe")
      : path.join(electronDist, "Electron.app", "Contents", "MacOS", "Electron"),
  });
  await verifyFunAsrRuntimeSmoke(catalystRoot);
  if (platform === "windows-x64") await verifyPowerShellRuntimeSmoke(catalystRoot);
  process.stdout.write(`Packaged Catalyst vendor verified for ${platform}.\n`);
}

function packagedDesktopExecutable(catalystRoot, platform) {
  const resources = path.dirname(path.dirname(path.resolve(catalystRoot)));
  const applicationRoot = path.dirname(resources);
  return platform === "windows-x64"
    ? path.join(applicationRoot, "Cata.exe")
    : path.join(applicationRoot, "MacOS", "Cata");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
