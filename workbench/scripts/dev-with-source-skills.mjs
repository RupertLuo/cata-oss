#!/usr/bin/env node
// Boundary: Workbench development launcher; aligns source Skill and Local Backend build inputs,
// but does not own production release locks or private Skill behavior.
// One-click dev launch with private Skills served from plaintext source.
//
// Ties the M1/M2 dev-loading path together so a developer does not have to
// remember any environment variables:
//   1. builds a *debug* catalyst-app-server (the vendored one is a release
//      build with the source-loading path compiled out),
//   2. asks that binary for its protocol identity,
//   3. builds a *debug* catalyst-core-service against that identity,
//   4. injects both through CATALYST_DEV_APP_SERVER and
//      CATALYST_DEV_CORE_EXECUTABLE,
//   5. points CATALYST_DEV_SKILLS_SOURCE at the repo's skills/ tree,
//   6. prepares the static development vendor assets,
//   7. runs vite + electron against that vendor.
//
// It deliberately does not re-stage the production runtime the way `electron`
// does. Local Backend, app-server and the Skill bundle are all overridden above, so
// staging would download release assets only to discard them — and it fails
// without a release token. This launcher prepares only the static assets that
// the source Runtime still needs.
//
// Step 2 is what makes this work across three checkouts. The core bakes its
// protocol version and schema digest in at compile time, by default from
// runtime/runtime-release.lock.json — the last *released* Codex revision. The
// handshake compares both values, and a source app-server built from a newer
// codex-private will differ in at least the digest, so reusing the released
// core fails for everyone whose lock is behind their source. Deriving the
// identity from the app-server binary keeps the pair consistent by
// construction, without editing the release lock.
//
// Edit a Skill in catalyst-codex-private/skills, restart, and it is live — no
// packing, signing, or release sequence. Normal account and network behavior
// still follows the selected development profile.
//
// Options:
//   --dry-run   resolve + validate paths and print the env, without building
//               the binaries or launching Electron.
//   --skills <dir>  override the source Skills directory.
//
// The codex-private checkout defaults to the nearest sibling found while
// walking out of this checkout (also works from .worktrees/<name>).
// Override with CATALYST_CODEX_DIR.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { prepareDevelopmentVendor } from "./development/dev-vendor.mjs";
import { resolveDevelopmentDataRoot, resolveRuntimeGenerationDataRoot } from "./development/launch/development-data-root.mjs";
import { quarantinePythonBytecodeCaches } from "./development/launch/python-cache.mjs";
import { resolveSiblingCheckout } from "./development/launch/repository-layout.mjs";
import { sourceRuntimeHome } from "./development/launch/source-runtime-home.mjs";
import { launchSourceSkillsDesktop } from "./development/launch/source-skills-launcher.mjs";
import { prepareElectronNativeHelpers } from "./packaging/electron/prepare-electron-native-helpers.mjs";
import { withoutReleaseCredentials } from "./run-without-release-credentials.mjs";
import {
  resolveCataOfficeSidecarArtifact,
  stageCataOfficeEditors,
} from "./build-cata-office-editors.mjs";
import {
  RUN_PROFILE_MODES,
  localBackendCargoFeatures,
  resolvePreparationRunProfile,
  runProfileVendorRoot,
} from "../apps/desktop/electron/run-profile.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const workbenchRoot = path.resolve(scriptDir, "..");

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const skillsFlagIndex = args.indexOf("--skills");
const skillsOverride =
  skillsFlagIndex >= 0 ? args[skillsFlagIndex + 1] : undefined;
const devPortText = process.env.CATALYST_DEV_PORT?.trim() || "1420";
const devPort = Number(devPortText);

function fail(message) {
  console.error(`\n[dev-with-source-skills] ${message}\n`);
  process.exit(1);
}

if (
  !/^\d+$/u.test(devPortText)
  || !Number.isInteger(devPort)
  || devPort < 1
  || devPort > 65535
) {
  fail("CATALYST_DEV_PORT must be an integer between 1 and 65535.");
}
const devOrigin = `http://127.0.0.1:${devPort}`;

const codexDir = path.resolve(
  process.env.CATALYST_CODEX_DIR
    || (existsSync(path.join(path.dirname(workbenchRoot), "runtime", "Cargo.toml"))
      ? path.join(path.dirname(workbenchRoot), "runtime")
      : existsSync(path.join(path.dirname(workbenchRoot), "catalyst-codex-oss-deepseek", "Cargo.toml"))
        ? path.join(path.dirname(workbenchRoot), "catalyst-codex-oss-deepseek")
        : resolveSiblingCheckout(
          workbenchRoot,
          "catalyst-codex-private",
          (candidate) => existsSync(path.join(candidate, "Cargo.toml")),
        )),
);
if (!existsSync(path.join(codexDir, "Cargo.toml"))) {
  fail(
    `catalyst-codex-private not found at ${codexDir}.\n`
      + `Set CATALYST_CODEX_DIR to your catalyst-codex-private checkout.`,
  );
}

const skillsDir = path.resolve(skillsOverride || path.join(codexDir, "skills"));
if (!existsSync(path.join(skillsDir, "catalog.toml"))) {
  fail(`No catalog.toml under the source Skills directory ${skillsDir}.`);
}

const configuredDataRoot =
  process.env.CATALYST_DATA_ROOT?.trim() || process.env.CATALYST_DEV_DATA_ROOT?.trim();
const usesMockAccount =
  process.env.CATALYST_PRODUCT_ACCOUNT_AUTHORITY === "mock";
const defaultProductionDataRoot = path.join(
  process.platform === "win32"
    ? process.env.APPDATA?.trim() || path.join(homedir(), "AppData", "Roaming")
    : process.platform === "darwin"
      ? path.join(homedir(), "Library", "Application Support")
      : process.env.XDG_CONFIG_HOME?.trim() || path.join(homedir(), ".config"),
  "catalyst_agent",
);
let isolatedDataRoot;
if (usesMockAccount) {
  const defaultDevelopmentDataBase = path.join(
    process.env.LOCALAPPDATA?.trim()
      || (process.platform === "darwin"
        ? path.join(homedir(), "Library", "Application Support")
        : path.join(homedir(), ".local", "share")),
    "CatalystDevelopment",
  );
  try {
    isolatedDataRoot = resolveDevelopmentDataRoot({
      configuredRoot: configuredDataRoot,
      defaultBase: defaultDevelopmentDataBase,
      usesMockAccount,
      worktreeRoot: workbenchRoot,
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
} else {
  isolatedDataRoot = configuredDataRoot
    ? path.resolve(configuredDataRoot)
    : defaultProductionDataRoot;
}
if (!dryRun) {
  mkdirSync(isolatedDataRoot, { recursive: true });
}

function readRequiredVersion(filePath, pattern, label) {
  const source = readFileSync(filePath, "utf8");
  const match = source.match(pattern);
  if (!match) {
    fail(`Could not read ${label} from ${filePath}.`);
  }
  return match[1];
}

const pptProManifestPath = path.join(
  skillsDir,
  "catalyst-ppt-pro",
  "catalyst-skill.toml",
);
if (!existsSync(pptProManifestPath)) {
  fail(`PPT Pro source manifest is missing at ${pptProManifestPath}.`);
}
const pptProCorePath = path.join(
  workbenchRoot,
  "crates",
  "core-service",
  "src",
  "ppt_pro.rs",
);
const sourcePptProVersion = readRequiredVersion(
  pptProManifestPath,
  /^version\s*=\s*"([^"]+)"\s*$/mu,
  "PPT Pro source Skill version",
);
const corePptProVersion = readRequiredVersion(
  pptProCorePath,
  /^pub const PPT_PRO_SKILL_VERSION:\s*&str\s*=\s*"([^"]+)";\s*$/mu,
  "PPT Pro Local Backend version pin",
);
if (sourcePptProVersion !== corePptProVersion) {
  fail(
    `PPT Pro source Skill ${sourcePptProVersion} does not match the Local Backend pin `
      + `${corePptProVersion}. Update both deliberately before launching source Skills.`,
  );
}

// This launcher overrides the three things vendor staging exists to deliver —
// core, app-server and the encrypted Skill bundle — and only needs the static
// document runtime and FunAsr. Re-staging
// the production runtime on every launch would download release assets just to
// throw them away. The launcher prepares only the static development assets
// after building the matching source binaries below.
const vendorPlatform =
  process.platform === "win32"
    ? "windows-x64"
    : process.arch === "arm64"
      ? "darwin-arm64"
      : "darwin-x64";
const vendorRoot = runProfileVendorRoot(
  path.join(workbenchRoot, "apps", "desktop"),
  vendorPlatform,
  resolvePreparationRunProfile(RUN_PROFILE_MODES.DEVELOPMENT),
);
// The vendor is prepared below, after the binaries it stages against exist.

function cargoTargetRoot(
  repoRoot,
  configured = process.env.CARGO_TARGET_DIR?.trim(),
) {
  return configured
    ? path.resolve(repoRoot, configured)
    : path.join(repoRoot, "target");
}

const codexTargetRoot = cargoTargetRoot(
  codexDir,
  process.env.CATALYST_CODEX_CARGO_TARGET_DIR?.trim()
    || process.env.CARGO_TARGET_DIR?.trim(),
);
const workbenchTargetRoot = cargoTargetRoot(workbenchRoot);

const exeName =
  process.platform === "win32"
    ? "catalyst-app-server.exe"
    : "catalyst-app-server";
const codexRuntimeExecutable = path.join(codexTargetRoot, "debug", exeName);
const coreExeName =
  process.platform === "win32"
    ? "catalyst-core-service.exe"
    : "catalyst-core-service";
const coreExe = path.join(workbenchTargetRoot, "debug", coreExeName);

console.log("[dev-with-source-skills] codex-private:", codexDir);
console.log("[dev-with-source-skills] source Skills:", skillsDir);
console.log(
  "[dev-with-source-skills] PPT Pro Skill/Core version:",
  sourcePptProVersion,
);
console.log(
  "[dev-with-source-skills] debug Codex Runtime (app-server):",
  codexRuntimeExecutable,
);
console.log("[dev-with-source-skills] debug core:", coreExe);

function build(label, cwd, cargoArgs, expected, targetRoot, extraEnv = {}) {
  console.log(
    `[dev-with-source-skills] building debug ${label} (cargo ${cargoArgs.join(" ")})…`,
  );
  const result = spawnSync("cargo", cargoArgs, {
    cwd,
    stdio: "inherit",
    shell: true,
    env: {
      ...withoutReleaseCredentials(),
      ...extraEnv,
      CARGO_TARGET_DIR: targetRoot,
    },
  });
  if (result.status !== 0) {
    fail(
      `${label} build failed. On Windows, LNK1104 means a target artifact is locked; `
        + "select another Cargo target directory and retry.",
    );
  }
  if (!existsSync(expected) || !statSync(expected).isFile()) {
    fail(`Expected a built ${label} at ${expected}, but it is missing.`);
  }
}

// Reads the protocol identity out of the freshly built app-server. The core
// bakes its own copy in at compile time and the handshake compares both the
// version and the schema digest, so the only way to keep three checkouts in
// step is to take the app-server's answer rather than restate it here.
function readCodexRuntimeIdentity(runtimeEnvironment) {
  const out = mkdtempSync(path.join(tmpdir(), "catalyst-dev-schema-"));
  try {
    const exported = spawnSync(
      codexRuntimeExecutable,
      ["generate-json-schema", "--out", out],
      {
        stdio: ["ignore", "ignore", "inherit"],
        env: runtimeEnvironment,
      },
    );
    if (exported.status !== 0) {
      fail(
        "could not export the protocol schema from the freshly built app-server.",
      );
    }
    const manifest = JSON.parse(
      readFileSync(path.join(out, "manifest.json"), "utf8"),
    );
    const identity = {
      catalystPackageVersion: manifest.catalystPackageVersion,
      codexRevision: manifest.codexRevision,
      privateProtocolVersion: manifest.privateProtocolVersion,
      protocolSchemaDigest: manifest.schemaDigest,
    };
    if (
      typeof identity.catalystPackageVersion !== "string"
      || !/^[0-9a-f]{40}$/.test(identity.codexRevision ?? "")
      || !Number.isInteger(identity.privateProtocolVersion)
      || identity.privateProtocolVersion <= 0
      || !/^[0-9a-f]{64}$/.test(identity.protocolSchemaDigest ?? "")
    ) {
      fail(
        "the app-server reported an unusable protocol identity:\n"
          + `  ${JSON.stringify(identity)}`,
      );
    }
    return identity;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

const identityPath = path.join(
  workbenchTargetRoot,
  "dev-source-skills-protocol-identity.json",
);

if (!dryRun) {
  build(
    "XLSX sidecar",
    workbenchRoot,
    ["build", "--release", "-p", "xlsx-sidecar", "--locked"],
    resolveCataOfficeSidecarArtifact({
      workbenchRoot,
      cargoTargetDirectory: workbenchTargetRoot,
      platform: vendorPlatform,
    }),
    workbenchTargetRoot,
  );
  await stageCataOfficeEditors({
    workbenchRoot,
    outputDirectory: path.join(
      workbenchRoot,
      "apps",
      "desktop",
      "build",
      "cata-office",
    ),
    platform: vendorPlatform,
    cargoTargetDirectory: workbenchTargetRoot,
  });
  await prepareElectronNativeHelpers({ platform: vendorPlatform });
  build(
    "app-server",
    codexDir,
    ["build", "-p", "catalyst-app-server", "--bin", "catalyst-app-server"],
    codexRuntimeExecutable,
    codexTargetRoot,
  );

  const tempRuntimeHome = mkdtempSync(path.join(tmpdir(), "catalyst-dev-codex-home-"));
  let identity;
  try {
    const runtimeEnvironment = {
      ...withoutReleaseCredentials(),
      CODEX_HOME: tempRuntimeHome,
    };
    identity = readCodexRuntimeIdentity(runtimeEnvironment);
  } finally {
    rmSync(tempRuntimeHome, { recursive: true, force: true });
  }
  console.log(
    `[dev-with-source-skills] app-server protocol: v${identity.privateProtocolVersion}`,
    `codex ${identity.codexRevision.slice(0, 12)}`,
  );
  mkdirSync(path.dirname(identityPath), { recursive: true });
  writeFileSync(identityPath, `${JSON.stringify(identity, null, 2)}\n`, "utf8");

  // The core has to match that identity, so it is rebuilt from this checkout
  // against the app-server's own numbers instead of the released lock.
  build(
    "core",
    workbenchRoot,
    [
      "build", "-p", "catalyst-core-service", "--bin", "catalyst-core-service",
      "--features",
      localBackendCargoFeatures(
        resolvePreparationRunProfile(RUN_PROFILE_MODES.DEVELOPMENT),
      ).join(","),
    ],
    coreExe,
    workbenchTargetRoot,
    { CATALYST_LOCAL_PROTOCOL_IDENTITY: identityPath },
  );

  // Open-source edition loads plaintext skills directly from skillsDir — no encrypted prewarm needed.
  const pythonCache = quarantinePythonBytecodeCaches(
    skillsDir,
    path.join(codexTargetRoot, "dev-python-cache-quarantine"),
  );
  if (pythonCache.count > 0) {
    console.log(
      `[dev-with-source-skills] quarantined ${pythonCache.count} generated Python cache entries at ${pythonCache.quarantineDirectory}`,
    );
  }

  // Only FunASR and the document runtime are fetched: everything else a production vendor holds
  // is what this launcher just built. Preparing a full one instead would download a Runtime and a
  // Skill Release to discard them, and would fail on any lock still pointing at a Skill Release
  // published before the two-asset layout.
  await prepareDevelopmentVendor({
    workbenchRoot,
    codexDir,
    platform: vendorPlatform,
    appServerExe: codexRuntimeExecutable,
    coreExe,
    force: process.argv.includes("--force-vendor"),
    log: (message) => console.log(`[dev-with-source-skills] ${message}`),
  });
}

const existingNoProxy = (process.env.NO_PROXY || process.env.no_proxy || "")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean)
  .join(",");
const noProxy = existingNoProxy;
let dataRoot = isolatedDataRoot;
if (process.env.CATALYST_DEV_RUNTIME_ISOLATION === "1" && !dryRun) {
  // prepareDevelopmentVendor has verified and published this exact source vendor.
  // Root-level account, settings, automation and usage stores must be isolated too.
  const active = JSON.parse(readFileSync(path.join(vendorRoot, "active.json"), "utf8"));
  if (active.schemaVersion !== 2 || !/^[0-9a-f]{64}$/u.test(active.runtimeContentId ?? "")) {
    fail("Runtime-isolated source development requires a verified schema-2 vendor identity.");
  }
  dataRoot = resolveRuntimeGenerationDataRoot({ dataRoot: isolatedDataRoot, worktreeRoot: workbenchRoot, runtimeContentId: active.runtimeContentId });
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  if (lstatSync(dataRoot).isSymbolicLink() || realpathSync(dataRoot) !== path.resolve(dataRoot)) {
    fail("Runtime-isolated development data root must not contain symlinks.");
  }
  console.log("[dev-with-source-skills] Runtime-isolated business data root:", dataRoot);
}
if (!dryRun) mkdirSync(dataRoot, { recursive: true });
const env = {
  ...withoutReleaseCredentials(),
  ...(configuredDataRoot || usesMockAccount || process.env.CATALYST_DEV_RUNTIME_ISOLATION === "1"
    ? { CATALYST_DATA_ROOT: dataRoot }
    : {}),
  CATALYST_DEV_APP_SERVER: codexRuntimeExecutable,
  CATALYST_DEV_CORE_EXECUTABLE: coreExe,
  CATALYST_DEV_SKILLS_SOURCE: skillsDir,
  CATALYST_BUILTIN_SKILLS_DIR: skillsDir,
  CATALYST_PROVIDER_CATALOG_FILE: path.join(codexDir, "example.toml"),
  CATALYST_DEV_ORIGIN: devOrigin,
  PYTHONDONTWRITEBYTECODE: "1",
  ...(noProxy ? { NO_PROXY: noProxy, no_proxy: noProxy } : {}),
};
delete env.CATALYST_DEV_USE_PRODUCTION_HOME;
delete env.CATALYST_DEV_DATA_ROOT;

if (dryRun) {
  console.log("[dev-with-source-skills] --dry-run: not building or launching.");
  console.log("  CATALYST_DEV_APP_SERVER =", env.CATALYST_DEV_APP_SERVER);
  console.log(
    "  CATALYST_DEV_CORE_EXECUTABLE =",
    env.CATALYST_DEV_CORE_EXECUTABLE,
  );
  console.log("  CATALYST_DEV_SKILLS_SOURCE =", env.CATALYST_DEV_SKILLS_SOURCE);
  console.log(
    "  CATALYST_PROVIDER_CATALOG_FILE =",
    env.CATALYST_PROVIDER_CATALOG_FILE,
  );
  console.log("  CATALYST_DATA_ROOT =", env.CATALYST_DATA_ROOT);
  console.log("  CATALYST_DEV_ORIGIN =", env.CATALYST_DEV_ORIGIN);
  console.log("  NO_PROXY =", env.NO_PROXY ?? "(unset)");
  process.exit(0);
}

// `electron` would re-stage the production runtime first; launch the Vite and
// Electron children directly, but do not start Electron until this Vite child
// reports the exact standard origin.
// The equivalent concurrent commands are `vite --host 127.0.0.1 --port ${devPort} --strictPort`
// and `wait-on tcp:127.0.0.1:${devPort} && electron .`; the launcher owns their lifecycle.
console.log(
  "[dev-with-source-skills] launching Electron dev (reusing the prepared vendor)…",
);
const code = await launchSourceSkillsDesktop({ cwd: workbenchRoot, env });
process.exit(code);
