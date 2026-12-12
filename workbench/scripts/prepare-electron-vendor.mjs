#!/usr/bin/env node

import { createHash } from "node:crypto";
import { verifyDependencies } from "./development/verify-dependencies.mjs";
import { access, chmod, copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ELECTRON_VENDOR_FULL_SCHEMA_VERSION,
  ELECTRON_VENDOR_SCHEMA_VERSION,
  platformConfig,
  stableVendorPaths,
  vendorManifestMatches,
} from "./packaging/electron/electron-vendor-state.mjs";
import {
  createPackagedBundledManifest,
  removePackagedFunAsrModels,
  removePackagedNodeRuntime,
  validateDesktopBundledRuntime,
} from "./packaging/runtime/desktop-bundled-runtime.mjs";
import { validateDesktopBundledSourceLock } from "./release/desktop-bundled-source-lock.mjs";
import {
  assertCoreBinaryProtocolIdentity,
  createProtocolBuildIdentity,
} from "./release/desktop-bundled-source-lock.mjs";
import { validatePublishedDesktopRuntimeLock } from "./release/desktop-runtime-oss.mjs";
import { vendorPayloadMatches } from "./packaging/electron/electron-vendor-cache.mjs";
import { funAsrContentId, materializeFunAsrRelease, validateFunAsrLock } from "./funasr-release.mjs";
import {
  MACOS_ADHOC_RUNTIME_PREFIXES,
  MACOS_CATALYST_OWNED_RUNTIME_PREFIXES,
  signMacAdHocTree,
  signMacExecutable,
  signMacOwnedTree,
  verifyMacDeveloperIdTree,
} from "./packaging/platform/macos/macos-code-signing.mjs";
import { assetSetContentId, runtimePlatform } from "./runtime-release-lock.mjs";
import {
  activateElectronVendor as activateVendor,
} from "./packaging/electron/electron-vendor-activation.mjs";
import {
  selectDesktopRuntimeLock,
  validateProductionRuntimeStageManifest as validateStageManifest,
} from "./packaging/electron/electron-vendor-contracts.mjs";
import { materializeLockedAssets } from "./packaging/release-assets/locked-release-assets.mjs";
import { retryProductionRuntimeStage } from "./packaging/runtime/production-runtime-stage-retry.mjs";
import {
  clearReleaseCredentials,
  withoutReleaseCredentials,
} from "./run-without-release-credentials.mjs";
import {
  RUN_PROFILE_MODES,
  localBackendCargoFeatures,
  resolvePreparationRunProfile,
  runProfileVendorRoot,
} from "../apps/desktop/electron/run-profile.mjs";
import { prepareElectronNativeHelpers } from "./packaging/electron/prepare-electron-native-helpers.mjs";
import {
  assertPackagedRustBinaryHasNoBuildMachinePaths,
  packagedRustBuildEnvironment,
} from "./packaging/runtime/packaged-rust-build.mjs";
import {
  refreshCataOfficeSidecarManifest,
  stageCataOfficeEditors,
} from "./build-cata-office-editors.mjs";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const providedReleaseToken = process.env.CATALYST_RELEASE_TOKEN?.trim() || null;
clearReleaseCredentials();
const platform = argument("--platform") || hostPlatform();
const runProfile = resolvePreparationRunProfile(argument("--run-profile"));
const bundledRuntimeRoot = argument("--bundled-runtime-root");
const localFunAsrRoot = argument("--local-funasr-root");
const localFunAsrManifest = argument("--local-funasr-manifest");
if (Boolean(localFunAsrRoot) !== Boolean(localFunAsrManifest)) {
  throw new Error("--local-funasr-root and --local-funasr-manifest must be provided together.");
}
const config = platformConfig(platform);
const windowsRelease = platform === "windows-x64"
  && process.env.CATALYST_WINDOWS_RELEASE === "1";
const windowsAdHocRelease = windowsRelease
  && process.env.CATALYST_WINDOWS_ADHOC_RELEASE === "1";
const macosRelease = platform === "darwin-arm64"
  && process.env.CATALYST_MACOS_RELEASE === "1";
const formalRelease = runProfile.mode === RUN_PROFILE_MODES.FORMAL_RELEASE;
if (formalRelease !== (windowsRelease || macosRelease)) {
  throw new Error("The formal-release RunProfile must match the platform release environment.");
}
if (formalRelease && !bundledRuntimeRoot) {
  throw new Error("Formal Windows/macOS vendor preparation requires --bundled-runtime-root.");
}
if (!formalRelease) {
  const dependencies = await verifyDependencies(repoRoot);
  if (!dependencies.ok) {
    throw new Error(`${dependencies.code}: update and sync the signed Runtime Release before preparing the desktop; source Runtime development uses its separate source build entry point.`);
  }
}
await prepareElectronNativeHelpers({ platform });
const externalRuntime = runProfile.vendorClass === "packaged";
if (process.argv.includes("--external-runtime") && runProfile.vendorClass !== "packaged") {
  throw new Error("--external-runtime requires a packaged RunProfile.");
}
const signingIdentity = process.env.APPLE_SIGNING_IDENTITY;
const signingTeamId = process.env.APPLE_TEAM_ID;
if (macosRelease && (!signingIdentity || !signingTeamId)) {
  throw new Error("Formal macOS vendor preparation requires APPLE_SIGNING_IDENTITY and APPLE_TEAM_ID.");
}
const targetRoot = process.env.CARGO_TARGET_DIR?.trim()
  ? path.resolve(repoRoot, process.env.CARGO_TARGET_DIR.trim())
  : path.join(repoRoot, "target");
const cataOfficeRoot = path.join(repoRoot, "apps", "desktop", "build", "cata-office");
await stageCataOfficeEditors({
  workbenchRoot: repoRoot,
  outputDirectory: cataOfficeRoot,
  platform,
  cargoTargetDirectory: targetRoot,
});
if (platform === "darwin-arm64") {
  const cataOfficeSidecar = path.join(cataOfficeRoot, "native", "xlsx-sidecar");
  if (macosRelease) {
    await signMacExecutable(cataOfficeSidecar, {
      identity: signingIdentity,
      teamId: signingTeamId,
    });
  } else {
    await signMacAdHocTree(cataOfficeRoot, { ownedRelativePrefixes: ["native"] });
  }
  await refreshCataOfficeSidecarManifest({ editorRoot: cataOfficeRoot, platform });
}
const skillLock = await readJson(path.join(repoRoot, "runtime", "skill-release.lock.json"));
const runtimeLock = formalRelease
  ? null
  : await readJson(path.join(repoRoot, "runtime", "runtime-release.lock.json"));
const runtimeIdentity = formalRelease ? null : runtimePlatform(runtimeLock, platform);
const funasrLock = await readJson(path.join(repoRoot, "runtime", "funasr-release.lock.json"));
const desktopRuntimeLockPath = path.join(repoRoot, "runtime", "desktop-runtime.lock.json");
const desktopRuntimeLockBytes = formalRelease ? null : await readFile(desktopRuntimeLockPath);
const desktopRuntimeLock = externalRuntime && !formalRelease
  ? JSON.parse(desktopRuntimeLockBytes.toString("utf8"))
  : null;
const desktopRuntimeLockDigest = desktopRuntimeLockBytes
  ? createHash("sha256").update(desktopRuntimeLockBytes).digest("hex")
  : null;
const desktopRuntimeSelection = externalRuntime && !formalRelease
  ? selectDesktopRuntimeLock(desktopRuntimeLock, platform)
  : null;
const selectedFunAsr = validateFunAsrLock(funasrLock, platform);
const funasrIdentity = {
  version: selectedFunAsr.version,
  contentId: funAsrContentId(funasrLock, platform),
};
const vendorParent = path.join(repoRoot, "apps", "desktop", "vendor", "catalyst");
const desktopRoot = path.join(repoRoot, "apps", "desktop");
const vendorRoot = runProfileVendorRoot(desktopRoot, platform, runProfile);
const legacyVendorRoot = path.join(vendorParent, platform);
const force = process.argv.includes("--force");
const localBackendTarget = path.join(targetRoot, config.rustTarget, "release", config.localBackendExecutable);
const runtimeCache = path.join(targetRoot, "production-runtime-cache", platform);
const funasrCache = path.join(targetRoot, "production-funasr-cache", platform);
const formalSourceLock = formalRelease
  ? validateDesktopBundledSourceLock(
    await readJson(path.join(repoRoot, "runtime", "desktop-bundled-source.lock.json")),
  )
  : null;
const protocolIdentityPath = formalSourceLock
  ? path.join(targetRoot, `.formal-protocol-identity-${platform}-${process.pid}.json`)
  : null;

const localBackendFeatureNames = localBackendCargoFeatures(runProfile);
const localBackendFeatures = localBackendFeatureNames.length > 0
  ? ["--features", localBackendFeatureNames.join(",")]
  : [];
if (protocolIdentityPath) {
  await mkdir(targetRoot, { recursive: true });
  await writeFile(
    protocolIdentityPath,
    `${JSON.stringify(createProtocolBuildIdentity(formalSourceLock), null, 2)}\n`,
  );
}
try {
  await run("cargo", [
    "build", "--locked", "--release", "-p", "catalyst-core-service", "--bin",
    "catalyst-core-service", "--target", config.rustTarget, ...localBackendFeatures,
  ], {
    cwd: repoRoot,
    env: {
      ...packagedRustBuildEnvironment(withoutReleaseCredentials(), { repoRoot }),
      ...(protocolIdentityPath
        ? { CATALYST_LOCAL_PROTOCOL_IDENTITY: protocolIdentityPath }
        : {}),
    },
  });
} finally {
  if (protocolIdentityPath) await rm(protocolIdentityPath, { force: true });
}
await access(localBackendTarget);
const coreBytes = await readFile(localBackendTarget);
assertPackagedRustBinaryHasNoBuildMachinePaths(coreBytes, { repoRoot });
if (formalSourceLock) assertCoreBinaryProtocolIdentity(coreBytes, formalSourceLock);
const coreContentId = createHash("sha256").update(coreBytes).digest("hex");

if (formalRelease) {
  await prepareFormalVendor({
    bundledRuntimeRoot,
    formalSourceLock,
    localBackendTarget,
    macosRelease,
    platform,
    skillLock,
    signingIdentity,
    signingTeamId,
    vendorParent,
    vendorRoot,
    windowsAdHocRelease,
    windowsRelease,
  });
  process.exit(0);
}

if (
  !macosRelease
  && !force
  && await migrateReusableLegacyVendor({
    legacyRoot: legacyVendorRoot,
    destination: vendorRoot,
    runtime: runtimeLock,
    skills: skillLock,
    funasr: funasrIdentity,
    coreContentId,
  })
) {
  console.log(`Migrated the verified ${runProfile.vendorClass} Electron vendor for ${platform}.`);
  process.exit(0);
}

if (
  !macosRelease
  && !force
  && await vendorMatches(vendorRoot, runtimeLock, skillLock, funasrIdentity, coreContentId)
) {
  console.log(`Electron vendor is ready for ${platform}.`);
  process.exit(0);
}

const initialToken = providedReleaseToken;

const stageRoot = path.join(targetRoot, `.electron-vendor-stage-${platform}-${process.pid}`);
const incomingRoot = path.join(vendorParent, `.incoming-${platform}-${process.pid}`);
const componentEvidenceRoot = path.join(targetRoot, "desktop-runtime-evidence", platform);
await rm(stageRoot, { recursive: true, force: true });
await rm(incomingRoot, { recursive: true, force: true });
await mkdir(path.dirname(stageRoot), { recursive: true });
await mkdir(path.dirname(runtimeCache), { recursive: true });

try {
  const { funasr, stageManifest } = await withReleaseCredentialFallback(
    initialToken,
    async (token) => {
      const materializedFunasr = await materializeFunAsrRelease({
        lock: funasrLock,
        platform,
        cacheRoot: path.join(funasrCache, "assets"),
        outputRoot: path.join(funasrCache, "packages"),
        token,
        localPackageRoot: localFunAsrRoot,
        localManifestPath: localFunAsrManifest,
      });
      const executeRuntimeStage = () => run(localBackendTarget, [
      "stage-production-runtime",
      "--platform", platform,
      "--runtime-lock", path.join(repoRoot, "runtime", "runtime-release.lock.json"),
      "--skill-lock", path.join(repoRoot, "runtime", "skill-release.lock.json"),
      "--runtime-cache", runtimeCache,
      "--output", stageRoot,
      "--json",
    ], {
      cwd: repoRoot,
      env: token
        ? { ...withoutReleaseCredentials(), CATALYST_RELEASE_TOKEN: token }
        : withoutReleaseCredentials(),
      capture: true,
      allowFailure: true,
    });
      const stage = token
        ? await retryProductionRuntimeStage({
          execute: executeRuntimeStage,
          resetOutput: () => rm(stageRoot, { recursive: true, force: true }),
          onRetry: ({ attempt, nextAttempt, delayMs }) => {
            console.warn(
              `Production Runtime asset download failed on attempt ${attempt}; `
                + `retrying attempt ${nextAttempt} in ${delayMs / 1_000}s.`,
            );
          },
        })
        : await executeRuntimeStage();
      if (stage.status !== 0) {
        throw new Error(`${localBackendTarget} failed with exit code ${stage.status}.`);
      }
      const manifest = JSON.parse(stage.stdout.trim());
      validateStageManifest(manifest, runtimeLock, skillLock, platform);
      return { funasr: materializedFunasr, stageManifest: manifest };
    },
    async () => {
      await rm(stageRoot, { recursive: true, force: true });
    },
  );
  const layout = stableVendorPaths(config);
  const funasrDirectory = path.join(incomingRoot, "funasr");
  await cp(path.join(stageRoot, "runtime"), incomingRoot, { recursive: true });
  await cp(path.join(stageRoot, "skills"), path.join(incomingRoot, layout.privateSkillsRelease), {
    recursive: true,
  });
  for (const artifact of ["private-skills-manifest.json", "private-skills.bundle"]) {
    await access(path.join(incomingRoot, layout.privateSkillsRelease, artifact));
  }
  const localBackendDestination = resolveContained(incomingRoot, layout.core);
  await mkdir(path.dirname(localBackendDestination), { recursive: true });
  await copyFile(localBackendTarget, localBackendDestination);
  if (macosRelease) {
    await signMacExecutable(localBackendDestination, {
      identity: signingIdentity,
      teamId: signingTeamId,
    });
  }
  const preparedLocalBackendContentId = createHash("sha256")
    .update(await readFile(localBackendDestination))
    .digest("hex");
  await cp(funasr.root, funasrDirectory, { recursive: true, verbatimSymlinks: true });
  if (process.platform !== "win32") await chmod(localBackendDestination, 0o755);
  if (macosRelease) {
    // After the FunASR copy, so its payload is covered too: it ships 24 ad-hoc signed Mach-O files
    // and the Agent Runtime one more, none of which their own builds can sign. Runs before the verify
    // below, which is what would otherwise reject them.
    const signed = await signMacOwnedTree(incomingRoot, {
      identity: signingIdentity,
      teamId: signingTeamId,
      ownedRelativePrefixes: MACOS_CATALYST_OWNED_RUNTIME_PREFIXES,
    });
    console.log(`Developer ID signed ${signed.length} vendored Mach-O files.`);
  }
  const fullActive = {
    schemaVersion: ELECTRON_VENDOR_FULL_SCHEMA_VERSION,
    platform,
    runtimeVersion: runtimeIdentity.runtimeVersion,
    privateProtocolVersion: runtimeIdentity.privateProtocolVersion,
    protocolSchemaDigest: runtimeIdentity.protocolSchemaDigest,
    skillReleaseId: skillLock.releaseId,
    runtimeContentId: stageManifest.runtimeContentId,
    skillContentId: stageManifest.skillContentId,
    coreContentId: preparedLocalBackendContentId,
    funasrVersion: funasr.version,
    funasrContentId: funasr.contentId,
    ...layout,
  };
  let active = fullActive;
  if (externalRuntime) {
    // The desktop executable is the only Node host shipped by Workbench. Remove the retired
    // standalone Runtime before signing or inventorying the packaged tree.
    await removePackagedNodeRuntime(incomingRoot);
    if (windowsRelease) {
      await mkdir(componentEvidenceRoot, { recursive: true });
      await run("pwsh", [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", path.join(
          repoRoot,
          "scripts/packaging/platform/windows/sign-runtime-components.ps1",
        ),
        "-Root", incomingRoot,
        "-Thumbprint", process.env.CATALYST_WINDOWS_CERT_SHA1,
        "-Publisher", process.env.CATALYST_WINDOWS_PUBLISHER,
        "-TimestampUrl", process.env.CATALYST_WINDOWS_TIMESTAMP_URL,
        "-OutputPath", path.join(componentEvidenceRoot, "authenticode-report.json"),
        ...(windowsAdHocRelease ? ["-AllowUntrustedCertificate"] : []),
      ], { cwd: repoRoot });
    }
    await copyFile(desktopRuntimeLockPath, path.join(incomingRoot, "desktop-runtime.lock.json"));
    // Ad-hoc inputs already contain only the bundled FunASR engine. Model payloads belong to the
    // published external component and must never be copied into a packaged application.
    await removePackagedFunAsrModels(incomingRoot);
    if (platform === "darwin-arm64") {
      const signed = await signMacAdHocTree(incomingRoot, {
        ownedRelativePrefixes: MACOS_ADHOC_RUNTIME_PREFIXES,
      });
      console.log(`Ad-hoc signed ${signed.length} vendored Mach-O files.`);
    }
    const packaged = await createPackagedBundledManifest(incomingRoot, {
      identity: { ...runtimeIdentity, platform },
      outputRelativePath: "bundled-manifest.json",
    });
    active = {
      schemaVersion: ELECTRON_VENDOR_SCHEMA_VERSION,
      platform,
      bundled: {
        sourceCommit: runtimeIdentity.sourceCommit,
        codexRevision: runtimeIdentity.codexRevision,
        catalystPackageVersion: runtimeIdentity.catalystPackageVersion,
        privateSkillBundleFormat: runtimeIdentity.privateSkillBundleFormat,
        privateProtocolVersion: runtimeIdentity.privateProtocolVersion,
        protocolSchemaDigest: runtimeIdentity.protocolSchemaDigest,
        coreContentId: preparedLocalBackendContentId,
        skillContentId: stageManifest.skillContentId,
        skillReleaseId: skillLock.releaseId,
        manifestPath: packaged.path,
        manifestDigest: packaged.digest,
        paths: {
          core: layout.core,
          appServer: layout.appServer,
          privateSkillsRelease: layout.privateSkillsRelease,
        },
      },
      external: {
        lockRelativePath: "desktop-runtime.lock.json",
        lockDigest: desktopRuntimeLockDigest,
        componentSetId: desktopRuntimeSelection.componentSetId,
        components: Object.fromEntries(
          desktopRuntimeSelection.components.map(({ name, contentId }) => [name, contentId]),
        ),
      },
    };
    await writeFile(
      path.join(incomingRoot, "active.json"),
      `${JSON.stringify(active, null, 2)}\n`,
    );
  } else {
    await copyFile(desktopRuntimeLockPath, path.join(incomingRoot, "desktop-runtime.lock.json"));
    await writeFile(
      path.join(incomingRoot, "active.json"),
      `${JSON.stringify(fullActive, null, 2)}\n`,
      "utf8",
    );
  }
  if (!await vendorPayloadMatches(incomingRoot, active, skillLock)) {
    throw new Error("Prepared Electron vendor payload does not match its release locks.");
  }
  if (macosRelease) {
    await verifyMacDeveloperIdTree(incomingRoot, {
      expectedTeamId: signingTeamId,
      ownedRelativePrefixes: externalRuntime ? ["bin"] : MACOS_CATALYST_OWNED_RUNTIME_PREFIXES,
    });
  }
  await activateVendor(incomingRoot, vendorRoot);
  console.log(`Electron vendor prepared for ${platform}: ${stageManifest.runtimeContentId}`);
} finally {
  await rm(stageRoot, { recursive: true, force: true });
  await rm(incomingRoot, { recursive: true, force: true });
}

async function withReleaseCredentialFallback(initialToken, operation, reset) {
  try {
    return await operation(initialToken);
  } catch (error) {
    if (initialToken) throw error;
    await reset();
    return operation(await resolveReleaseToken());
  }
}

async function vendorMatches(root, runtime, skills, funasr, expectedLocalBackendContentId) {
  try {
    const active = await readJson(path.join(root, "active.json"));
    const identity = runtimePlatform(runtime, platform);
    const options = externalRuntime ? {
      requireExternal: true,
      bundledSourceLock: identity,
      skillContentId: assetSetContentId([skills.bundle, skills.manifest]),
      externalLockDigest: desktopRuntimeLockDigest,
      componentSetId: desktopRuntimeSelection.componentSetId,
      componentContentIds: Object.fromEntries(
        desktopRuntimeSelection.components.map(({ name, contentId }) => [name, contentId]),
      ),
    } : {};
    if (!vendorManifestMatches(
      active, runtime, skills, funasr, expectedLocalBackendContentId, platform, options,
    )) return false;
    if (active.schemaVersion === ELECTRON_VENDOR_FULL_SCHEMA_VERSION) {
      const lockBytes = await readFile(path.join(root, "desktop-runtime.lock.json"));
      if (createHash("sha256").update(lockBytes).digest("hex") !== desktopRuntimeLockDigest) {
        return false;
      }
    }
    return await vendorPayloadMatches(root, active, skills);
  } catch {
    // error-policy: expected-failure an invalid staged vendor tree is replaced through verified activation
    return false;
  }
}

async function migrateReusableLegacyVendor({
  legacyRoot,
  destination,
  runtime,
  skills,
  funasr,
  coreContentId,
}) {
  if (legacyRoot === destination) return false;
  try {
    await access(destination);
    return false;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!await vendorMatches(legacyRoot, runtime, skills, funasr, coreContentId)) return false;
  await activateVendor(legacyRoot, destination);
  return true;
}

async function resolveReleaseToken() {
  if (providedReleaseToken) return providedReleaseToken;
  const env = withoutReleaseCredentials();
  const result = await run("gh", ["auth", "token", "-h", "github.com"], {
    cwd: repoRoot,
    env,
    capture: true,
    allowFailure: true,
  });
  const token = result.stdout.trim();
  if (result.status !== 0 || !token) {
    throw new Error("Run `gh auth login` or set CATALYST_RELEASE_TOKEN before electron:prepare.");
  }
  return token;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? withoutReleaseCredentials(),
      stdio: options.capture ? ["ignore", "pipe", "inherit"] : "inherit",
      windowsHide: true,
    });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("exit", (status) => {
      const result = { status: status ?? 1, stdout };
      if (result.status === 0 || options.allowFailure) resolve(result);
      else reject(new Error(`${command} failed with exit code ${result.status}.`));
    });
  });
}

function resolveContained(root, relative) {
  if (typeof relative !== "string" || path.isAbsolute(relative)) throw new Error("Invalid vendor path.");
  const resolved = path.resolve(root, ...relative.split("/"));
  if (!resolved.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error("Vendor path escaped its root.");
  return resolved;
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

function hostPlatform() {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "win32" && process.arch === "x64") return "windows-x64";
  throw new Error(`Unsupported Electron host: ${process.platform}-${process.arch}.`);
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function prepareFormalVendor({
  bundledRuntimeRoot: sourceRoot,
  formalSourceLock: sourceLock,
  localBackendTarget: builtLocalBackend,
  macosRelease: isMacosRelease,
  platform: releasePlatform,
  skillLock: lockedSkills,
  signingIdentity: macSigningIdentity,
  signingTeamId: macSigningTeamId,
  vendorParent: parent,
  vendorRoot: destination,
  windowsAdHocRelease: isWindowsAdHocRelease,
  windowsRelease: isWindowsRelease,
}) {
  const bundled = await validateDesktopBundledRuntime(sourceRoot, {
    ...sourceLock,
    platform: releasePlatform,
  });
  const externalLockPath = path.join(repoRoot, "runtime", "desktop-runtime.lock.json");
  const externalLockBytes = await readFile(externalLockPath);
  const externalLock = JSON.parse(externalLockBytes.toString("utf8"));
  validatePublishedDesktopRuntimeLock(externalLock, { requiredPlatforms: [releasePlatform] });
  const external = externalLock.platforms[releasePlatform];
  const incoming = path.join(parent, `.incoming-formal-${releasePlatform}-${process.pid}`);
  const lockedAssetCache = path.join(targetRoot, "locked-release-assets");
  await rm(incoming, { recursive: true, force: true });
  try {
    await cp(bundled.root, incoming, { recursive: true });
    await removePackagedNodeRuntime(incoming);
    const layout = stableVendorPaths(platformConfig(releasePlatform));
    const localBackendDestination = resolveContained(incoming, layout.core);
    await mkdir(path.dirname(localBackendDestination), { recursive: true });
    await copyFile(builtLocalBackend, localBackendDestination);
    if (process.platform !== "win32") await chmod(localBackendDestination, 0o755);

    const token = await resolveReleaseToken();
    const funasr = await materializeFunAsrRelease({
      lock: funasrLock,
      platform: releasePlatform,
      cacheRoot: path.join(funasrCache, "assets"),
      outputRoot: path.join(funasrCache, "packages"),
      token,
    });
    await cp(funasr.root, path.join(incoming, "funasr"), {
      recursive: true,
      verbatimSymlinks: true,
    });
    await rm(path.join(incoming, "funasr", "models"), { recursive: true, force: true });
    await materializeLockedAssets({
      assets: [
        {
          ...lockedSkills.bundle,
          relativePath: `${layout.privateSkillsRelease}/private-skills.bundle`,
        },
        {
          ...lockedSkills.manifest,
          relativePath: `${layout.privateSkillsRelease}/private-skills-manifest.json`,
        },
      ],
      cacheRoot: lockedAssetCache,
      outputRoot: incoming,
      token,
    });

    if (isWindowsRelease) {
      const evidenceRoot = path.join(targetRoot, "desktop-runtime-evidence", releasePlatform);
      await mkdir(evidenceRoot, { recursive: true });
      await run("pwsh", [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", path.join(
          repoRoot,
          "scripts/packaging/platform/windows/sign-runtime-components.ps1",
        ),
        "-Root", incoming,
        "-Component", "bundled",
        "-Thumbprint", process.env.CATALYST_WINDOWS_CERT_SHA1,
        "-Publisher", process.env.CATALYST_WINDOWS_PUBLISHER,
        "-TimestampUrl", process.env.CATALYST_WINDOWS_TIMESTAMP_URL,
        "-OutputPath", path.join(evidenceRoot, "bundled-authenticode-report.json"),
        ...(isWindowsAdHocRelease ? ["-AllowUntrustedCertificate"] : []),
      ], { cwd: repoRoot });
    }
    if (isMacosRelease) {
      const ownedRelativePrefixes = MACOS_CATALYST_OWNED_RUNTIME_PREFIXES;
      await signMacOwnedTree(incoming, {
        identity: macSigningIdentity,
        teamId: macSigningTeamId,
        ownedRelativePrefixes,
      });
      await verifyMacDeveloperIdTree(incoming, {
        expectedTeamId: macSigningTeamId,
        ownedRelativePrefixes,
      });
    }

    const preparedLocalBackendContentId = createHash("sha256")
      .update(await readFile(localBackendDestination))
      .digest("hex");
    await copyFile(externalLockPath, path.join(incoming, "desktop-runtime.lock.json"));
    const packaged = await createPackagedBundledManifest(incoming, {
      identity: { ...sourceLock, platform: releasePlatform },
      outputRelativePath: "bundled-manifest.json",
    });
    const skillContentId = assetSetContentId([lockedSkills.bundle, lockedSkills.manifest]);
    const componentContentIds = Object.fromEntries(
      external.components.map(({ name, contentId }) => [name, contentId]),
    );
    const active = {
      schemaVersion: ELECTRON_VENDOR_SCHEMA_VERSION,
      platform: releasePlatform,
      bundled: {
        sourceCommit: sourceLock.sourceCommit,
        codexRevision: sourceLock.codexRevision,
        catalystPackageVersion: sourceLock.catalystPackageVersion,
        privateSkillBundleFormat: sourceLock.privateSkillBundleFormat,
        privateProtocolVersion: sourceLock.privateProtocolVersion,
        protocolSchemaDigest: sourceLock.protocolSchemaDigest,
        coreContentId: preparedLocalBackendContentId,
        skillContentId,
        skillReleaseId: lockedSkills.releaseId,
        manifestPath: packaged.path,
        manifestDigest: packaged.digest,
        paths: {
          core: layout.core,
          appServer: bundled.paths.appServer,
          privateSkillsRelease: layout.privateSkillsRelease,
        },
      },
      external: {
        lockRelativePath: "desktop-runtime.lock.json",
        lockDigest: createHash("sha256").update(externalLockBytes).digest("hex"),
        componentSetId: external.componentSetId,
        components: componentContentIds,
      },
    };
    await writeFile(path.join(incoming, "active.json"), `${JSON.stringify(active, null, 2)}\n`);
    const options = {
      requireExternal: true,
      bundledSourceLock: sourceLock,
      skillContentId,
      externalLockDigest: active.external.lockDigest,
      componentSetId: external.componentSetId,
      componentContentIds,
    };
    if (!vendorManifestMatches(
      active,
      null,
      lockedSkills,
      null,
      preparedLocalBackendContentId,
      releasePlatform,
      options,
    ) || !await vendorPayloadMatches(incoming, active, lockedSkills)) {
      throw new Error("Formal Electron vendor does not match its immutable bundled and external locks.");
    }
    await activateVendor(incoming, destination);
    console.log(`Formal Electron vendor prepared for ${releasePlatform}: ${packaged.digest}`);
  } finally {
    await rm(incoming, { recursive: true, force: true });
  }
}
