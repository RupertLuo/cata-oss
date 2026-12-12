import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

import { resolvePrivatePowerShell } from "./private-powershell.mjs";
import { runProfileVendorRoot } from "./run-profile.mjs";
import { resolveCataOfficeEditorLayout } from "./cata-office/editor-layout.mjs";

const FULL_VENDOR_SCHEMA_VERSION = 2;
const COMPOSITE_VENDOR_SCHEMA_VERSION = 4;
const MAX_DESKTOP_RUNTIME_LOCK_BYTES = 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const COMPONENTS = {
  "darwin-arm64": ["funasr"],
  "windows-x64": ["funasr"],
};

export async function resolveElectronVendor({
  runProfile,
  resourcesPath,
  desktopRoot,
  externalRuntimeResolution = null,
  externalRuntimeRoot = null,
  platform: platformOverride = null,
}) {
  const platform = platformOverride ?? electronPlatform();
  if (!COMPONENTS[platform]) throw new Error(`Unsupported Electron platform: ${platform}.`);
  if (!runProfile || typeof runProfile.isPackaged !== "boolean") {
    throw new Error("Electron vendor resolution requires a RunProfile.");
  }
  const { isPackaged } = runProfile;
  const root = isPackaged
    ? path.join(resourcesPath, "catalyst")
    : runProfileVendorRoot(desktopRoot, platform, runProfile);
  const canonicalRoot = await realpath(root).catch(() => {
    throw new Error("Electron vendor is missing. Run `npm run electron:prepare`.");
  });
  const active = JSON.parse(await readFile(path.join(canonicalRoot, "active.json"), "utf8"));
  if (active.platform !== platform) {
    throw new Error("Electron vendor manifest does not match this platform.");
  }
  if (active.schemaVersion !== runProfile.vendorSchemaVersion) {
    throw new Error("Electron vendor schema does not match the active RunProfile.");
  }
  const processSupervisorExecutable = await resolveProcessSupervisorExecutable({
    platform,
    isPackaged,
    resourcesPath,
    desktopRoot,
  });
  const [officePlatform, officeArch] = platform === "windows-x64" ? ["win32", "x64"] : ["darwin", "arm64"];
  const fileTools = await resolveCataOfficeEditorLayout({ desktopRoot, platform: officePlatform, arch: officeArch })
    .then((layout) => layout.fileTools)
    .catch((error) => {
      // error-policy: best-effort optional file tools cannot block older development payloads.
      if (error?.code !== "ENOENT") recordElectronBestEffortFailure("vendor.file-tools.resolve", error);
      return null;
    });
  if (active.schemaVersion === FULL_VENDOR_SCHEMA_VERSION) {
    if (isPackaged) throw new Error("Packaged Electron vendor must use the composite schema.");
    return { ...await resolveFullVendor({
      active,
      canonicalRoot,
      platform,
      isPackaged,
      externalRuntimeRoot,
      processSupervisorExecutable,
    }), fileTools };
  }
  if (active.schemaVersion !== COMPOSITE_VENDOR_SCHEMA_VERSION) {
    throw new Error("Electron vendor manifest does not match this platform.");
  }
  return { ...await resolveCompositeVendor({
    active,
    canonicalRoot,
    platform,
    isPackaged,
    externalRuntimeResolution,
    externalRuntimeRoot,
    processSupervisorExecutable,
  }), fileTools };
}

async function resolveFullVendor({
  active,
  canonicalRoot,
  platform,
  isPackaged,
  externalRuntimeRoot,
  processSupervisorExecutable,
}) {
  for (const field of ["runtimeContentId", "skillContentId", "coreContentId", "funasrContentId"]) {
    if (!SHA256.test(active[field])) throw new Error(`Invalid Electron vendor field: ${field}.`);
  }
  if (typeof active.funasrVersion !== "string" || !active.funasrVersion) {
    throw new Error("Invalid Electron vendor field: funasrVersion.");
  }
  let localBackendExecutable = await containedFile(canonicalRoot, active.core);
  let agentRuntime = await containedFile(canonicalRoot, active.appServer);
  ({ localBackendExecutable, agentRuntime } = await applyDevelopmentOverrides({
    localBackendExecutable, agentRuntime, isPackaged,
  }));
  const providerCatalog = await resolveProviderCatalog(canonicalRoot, isPackaged);
  const privateSkillsRelease = await containedDirectory(canonicalRoot, active.privateSkillsRelease);
  const funasrBinary = await containedFile(canonicalRoot, active.funasrBinary);
  const funasrConfig = await containedFile(canonicalRoot, active.funasrConfig);
  const pythonExecutable = await containedFile(
    canonicalRoot,
    platform === "windows-x64" ? "runtime/python/python.exe" : "runtime/python/bin/python3",
  );
  // error-policy: best-effort optional Pandoc discovery cannot block a legacy development tree
  const pandocExecutable = await containedFile(
    canonicalRoot,
    platform === "windows-x64" ? "runtime/pandoc/pandoc.exe" : "runtime/pandoc/pandoc",
  ).catch((error) => {
    // Source development trees may omit this optional runtime entirely.
    if (error?.code === "ENOENT") return null;
    recordElectronBestEffortFailure("vendor.pandoc.resolve", error);
    return null;
  });
  const powershellRuntime = platform === "windows-x64"
    ? await resolvePrivatePowerShell(canonicalRoot)
    : null;
  const funasrModelsRoot = externalRuntimeRoot === null
    ? null
    : await resolveDevelopmentFunasrModelsRoot({
      vendorRoot: canonicalRoot,
      runtimeRoot: externalRuntimeRoot,
      platform,
    });
  return {
    platform,
    runtimeContentId: active.runtimeContentId,
    buildIdentity: Object.freeze({
      localBackendVersion: active.coreContentId,
      agentRuntimeVersion: active.runtimeContentId,
      protocolVersion: null,
    }),
    localBackendExecutable,
    agentRuntime,
    providerCatalog,
    privateSkillsRelease,
    funasrVersion: active.funasrVersion,
    funasrContentId: active.funasrContentId,
    funasrBinary,
    funasrConfig,
    funasrModelsRoot,
    pythonExecutable,
    pandocExecutable,
    powershellExecutable: powershellRuntime?.executable ?? null,
    powershellProfile: powershellRuntime?.profile ?? null,
    processSupervisorExecutable,
  };
}

async function resolveDevelopmentFunasrModelsRoot({ vendorRoot, runtimeRoot, platform }) {
  if (typeof runtimeRoot !== "string" || !path.isAbsolute(runtimeRoot)) {
    throw new Error("Development desktop Runtime root is invalid.");
  }
  const lockPath = await containedFile(vendorRoot, "desktop-runtime.lock.json");
  if (!lockPath.startsWith(`${vendorRoot}${path.sep}`)) {
    throw new Error("Development desktop Runtime lock escaped the vendor root.");
  }
  const metadata = await stat(lockPath);
  if (metadata.size <= 0 || metadata.size > MAX_DESKTOP_RUNTIME_LOCK_BYTES) {
    throw new Error("Development desktop Runtime lock is invalid.");
  }
  let lock;
  try {
    lock = JSON.parse(await readFile(lockPath, "utf8"));
  } catch {
    throw new Error("Development desktop Runtime lock is invalid.");
  }
  const selected = lock?.platforms?.[platform];
  const components = selected?.components;
  if (lock?.schemaVersion !== 2
    || lock?.published !== true
    || !Array.isArray(components)
    || components.length !== 1) {
    throw new Error("Development desktop Runtime lock is invalid.");
  }
  const component = components[0];
  if (component?.name !== "funasr"
    || !SHA256.test(component.contentId ?? "")
    || !SHA256.test(component.sha256 ?? "")
    || component.manifestSha256 !== component.contentId
    || typeof component.url !== "string"
    || !component.url.startsWith("https://")) {
    throw new Error("Development FunASR component identity is invalid.");
  }
  const cacheId = component.url.includes("/desktop-runtime/v3/")
    ? component.sha256
    : component.contentId;
  return path.join(
    path.resolve(runtimeRoot),
    "components",
    "funasr",
    cacheId,
  );
}

async function resolveCompositeVendor({
  active,
  canonicalRoot,
  platform,
  isPackaged,
  externalRuntimeResolution,
  externalRuntimeRoot,
  processSupervisorExecutable,
}) {
  validateCompositeActive(active, platform);
  const resolution = externalRuntimeResolution
    ? await validateExternalResolution(externalRuntimeResolution, active, platform)
    : expectedExternalResolution(externalRuntimeRoot, active, platform);
  let localBackendExecutable = await containedFile(canonicalRoot, active.bundled.paths.core);
  let agentRuntime = await containedFile(canonicalRoot, active.bundled.paths.appServer);
  ({ localBackendExecutable, agentRuntime } = await applyDevelopmentOverrides({
    localBackendExecutable, agentRuntime, isPackaged,
  }));
  const providerCatalog = await resolveProviderCatalog(canonicalRoot, isPackaged);
  const privateSkillsRelease = await containedDirectory(
    canonicalRoot,
    active.bundled.paths.privateSkillsRelease,
  );
  const pythonExecutable = await containedFile(
    canonicalRoot,
    platform === "windows-x64" ? "runtime/python/python.exe" : "runtime/python/bin/python3",
  );
  const pandocExecutable = await containedFile(
    canonicalRoot,
    platform === "windows-x64" ? "runtime/pandoc/pandoc.exe" : "runtime/pandoc/pandoc",
  );
  const funasrBinary = await containedFile(
    canonicalRoot,
    platform === "windows-x64" ? "funasr/bin/catalyst-funasr.exe" : "funasr/funasr",
  );
  const funasrConfig = await containedFile(canonicalRoot, "funasr/config.json");
  const powershellRuntime = platform === "windows-x64"
    ? await resolvePrivatePowerShell(canonicalRoot)
    : null;
  return {
    platform,
    // Existing Electron callers use this only as a stable bundled-app cache namespace.
    // External component selection has its own independent componentSetId.
    runtimeContentId: active.bundled.manifestDigest,
    buildIdentity: Object.freeze({
      localBackendVersion: active.bundled.coreContentId,
      agentRuntimeVersion: active.bundled.codexRevision,
      protocolVersion: String(active.bundled.privateProtocolVersion),
    }),
    localBackendExecutable,
    agentRuntime,
    providerCatalog,
    privateSkillsRelease,
    funasrVersion: null,
    funasrContentId: active.external.components.funasr,
    funasrBinary,
    funasrConfig,
    funasrModelsRoot: resolution.components.funasr,
    pythonExecutable,
    pandocExecutable,
    powershellExecutable: powershellRuntime?.executable ?? null,
    powershellProfile: powershellRuntime?.profile ?? null,
    runtimeLeasePath: resolution.leasePath,
    processSupervisorExecutable,
  };
}

async function resolveProcessSupervisorExecutable({
  platform,
  isPackaged,
  resourcesPath,
  desktopRoot,
}) {
  if (platform !== "windows-x64") return null;
  const base = isPackaged ? resourcesPath : desktopRoot;
  if (typeof base !== "string" || !path.isAbsolute(base)) {
    throw new Error("Windows process supervisor root must be absolute.");
  }
  const candidate = isPackaged
    ? path.join(path.dirname(base), "Cata Process Supervisor.exe")
    : path.join(base, "build", "windows-native", "Cata Process Supervisor.exe");
  try {
    return await regularFile(candidate);
  } catch {
    throw new Error("Windows process supervisor executable is missing or invalid.");
  }
}

function expectedExternalResolution(runtimeRoot, active, platform) {
  if (typeof runtimeRoot !== "string" || !path.isAbsolute(runtimeRoot)) {
    throw new Error("External desktop Runtime resolution is missing.");
  }
  const canonicalRoot = path.resolve(runtimeRoot);
  return {
    schemaVersion: 2,
    platform,
    lockDigest: active.external.lockDigest,
    componentSetId: active.external.componentSetId,
    components: {
      funasr: path.join(
        canonicalRoot,
        "components",
        "funasr",
        active.external.components.funasr,
      ),
    },
    resolutionPath: path.join(canonicalRoot, "resolution.json"),
    leasePath: null,
    runtimeRoot: canonicalRoot,
  };
}

function validateCompositeActive(active, platform) {
  const required = COMPONENTS[platform];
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
    || !COMMIT.test(active.bundled?.sourceCommit ?? "")
    || !COMMIT.test(active.bundled?.codexRevision ?? "")
    || typeof active.bundled?.catalystPackageVersion !== "string"
    || !active.bundled.catalystPackageVersion
    || !Number.isSafeInteger(active.bundled?.privateSkillBundleFormat)
    || active.bundled.privateSkillBundleFormat <= 0
    || !SHA256.test(active.bundled?.protocolSchemaDigest ?? "")
    || !Number.isSafeInteger(active.bundled?.privateProtocolVersion)
    || active.bundled.privateProtocolVersion <= 0
    || !SHA256.test(active.bundled?.coreContentId ?? "")
    || !SHA256.test(active.bundled?.skillContentId ?? "")
    || !SHA256.test(active.bundled?.manifestDigest ?? "")
    || !SHA256.test(active.external?.lockDigest ?? "")
    || !SHA256.test(active.external?.componentSetId ?? "")
    || active.external?.lockRelativePath !== "desktop-runtime.lock.json"
    || Object.keys(active.external?.components ?? {}).sort().join("\0")
      !== [...required].sort().join("\0")
    || required.some((name) => !SHA256.test(active.external.components[name] ?? ""))) {
    throw new Error("Composite Electron vendor identity is invalid.");
  }
}

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

async function validateExternalResolution(value, active, platform) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("External desktop Runtime resolution is missing.");
  }
  if (value.schemaVersion !== 2 || value.platform !== platform
    || value.lockDigest !== active.external.lockDigest
    || value.componentSetId !== active.external.componentSetId
    || typeof value.resolutionPath !== "string" || !path.isAbsolute(value.resolutionPath)
    || typeof value.leasePath !== "string" || !path.isAbsolute(value.leasePath)) {
    throw new Error("External desktop Runtime resolution does not match the application.");
  }
  const resolutionPath = await regularFile(value.resolutionPath);
  const runtimeRoot = path.dirname(resolutionPath);
  if (resolutionPath !== path.join(runtimeRoot, "resolution.json")) {
    throw new Error("External desktop Runtime resolution path is invalid.");
  }
  let persisted;
  try {
    persisted = JSON.parse(await readFile(resolutionPath, "utf8"));
  } catch {
    throw new Error("External desktop Runtime persisted resolution is invalid.");
  }
  if (!sameResolution(persisted, value, platform)) {
    throw new Error("External desktop Runtime persisted resolution does not match.");
  }
  const leasePath = await regularFile(value.leasePath);
  if (!leasePath.startsWith(`${path.join(runtimeRoot, "leases")}${path.sep}`)) {
    throw new Error("External desktop Runtime lease escaped its root.");
  }
  const components = {};
  for (const name of COMPONENTS[platform]) {
    const selected = value.components?.[name];
    const contentId = active.external.components[name];
    if (typeof selected !== "string" || !path.isAbsolute(selected)) {
      throw new Error("External desktop Runtime component path is invalid.");
    }
    const canonical = await realpath(selected);
    const expected = path.join(runtimeRoot, "components", name, contentId);
    if (canonical !== expected) {
      throw new Error("External desktop Runtime component escaped its content-addressed root.");
    }
    if (!(await stat(canonical)).isDirectory()) {
      throw new Error("External desktop Runtime component is not a directory.");
    }
    components[name] = canonical;
  }
  return { ...value, components, resolutionPath, leasePath, runtimeRoot };
}

function sameResolution(left, right, platform) {
  return left?.schemaVersion === right?.schemaVersion
    && left?.platform === right?.platform
    && left?.lockDigest === right?.lockDigest
    && left?.componentSetId === right?.componentSetId
    && left?.resolutionPath === right?.resolutionPath
    && left?.leasePath === right?.leasePath
    && COMPONENTS[platform].every((name) => left?.components?.[name] === right?.components?.[name])
    && Object.keys(left?.components ?? {}).sort().join("\0")
      === Object.keys(right?.components ?? {}).sort().join("\0");
}

async function applyDevelopmentOverrides({ localBackendExecutable, agentRuntime, isPackaged }) {
  if (!isPackaged) {
    if (process.env.CATALYST_DEV_CORE_EXECUTABLE) {
      localBackendExecutable = await regularFile(process.env.CATALYST_DEV_CORE_EXECUTABLE);
    }
    if (process.env.CATALYST_DEV_APP_SERVER) {
      agentRuntime = await regularFile(process.env.CATALYST_DEV_APP_SERVER);
    }
  }
  return { localBackendExecutable, agentRuntime };
}

async function resolveProviderCatalog(root, isPackaged) {
  if (!isPackaged && process.env.CATALYST_PROVIDER_CATALOG_FILE) {
    return regularFile(process.env.CATALYST_PROVIDER_CATALOG_FILE);
  }
  return containedFile(root, "provider-catalog.toml");
}

async function containedFile(root, relative) {
  const resolved = await contained(root, relative);
  if (!(await stat(resolved)).isFile()) throw new Error("Electron vendor path is not a file.");
  return resolved;
}

async function containedDirectory(root, relative) {
  const resolved = await contained(root, relative);
  if (!(await stat(resolved)).isDirectory()) throw new Error("Electron vendor path is not a directory.");
  return resolved;
}

async function contained(root, relative) {
  if (typeof relative !== "string" || path.isAbsolute(relative)) {
    throw new Error("Invalid Electron vendor path.");
  }
  const candidate = path.resolve(root, ...relative.split("/"));
  if (!candidate.startsWith(`${root}${path.sep}`)) {
    throw new Error("Electron vendor path escaped its root.");
  }
  return realpath(candidate);
}

async function regularFile(file) {
  const resolved = await realpath(file);
  await access(resolved);
  if (!(await stat(resolved)).isFile()) throw new Error("Runtime path is not a regular file.");
  return resolved;
}

function electronPlatform() {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "win32" && process.arch === "x64") return "windows-x64";
  throw new Error(`Unsupported Electron platform: ${process.platform}-${process.arch}.`);
}
