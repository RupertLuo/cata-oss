#!/usr/bin/env node
// Stage 2 (macOS): build, sign, notarize, staple, and inventory the macOS package.
//
// Replaces .github/workflows/desktop-release-macos.yml on the local signing machine.
//
// Unlike Windows there is no prepare/sign split: build-macos-desktop.mjs owns
// packaging, codesign, notarization and stapling as one step, because notarization is
// an asynchronous round trip to Apple that has to bracket the whole bundle. It is
// therefore the slow step, and it needs the Apple credentials present throughout.
//
// The Runtime build differs from Windows in two ways that are easy to miss:
//   - build-runtime-release.sh takes --signing-identity: Mach-O binaries inside the
//     Runtime are signed as they are staged, not afterwards.
//   - it reads the download cache from CATALYST_DOCUMENT_RUNTIME_CACHE_DIR rather
//     than a --cache-dir flag.
//
//   node scripts/release/local/build-macos-release.mjs [--tag desktop-vX.Y.Z]
//     --beta-version X.Y.Z-beta.N  package the clean development branch without a tag or publish contract
//     --cache-root PATH   persistent build cache (default: ../.catalyst-release-cache)
//     --codex PATH        catalyst-codex-private checkout (default: sibling)
//     --prefetch-wheels PATH   directory of pre-downloaded wheels for Python staging
//     --cargo-target-dir PATH  cargo target tree; the runtime download cache follows it
//                          (default: <codex>/target, shared with development builds)

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { expectedDesktopRelease } from "../github/desktop-release-manifest.mjs";
import { desktopRuntimeLockDigest } from "../desktop-runtime-lock-digest.mjs";
import { withoutReleaseCredentials } from "../../run-without-release-credentials.mjs";
import {
  assertWorkspaceInstalled, ensureBundledRuntime, fail, listOutputs, option, resolveReleaseContext, run, step,
  writeExpectedRelease, writePlatformInventory,
} from "./release-stage-common.mjs";

const workbenchRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PLATFORM = "darwin-arm64";

if (process.platform !== "darwin" || process.arch !== "arm64") {
  fail("macOS packaging requires a native Apple Silicon host");
}

assertWorkspaceInstalled(workbenchRoot);
const betaVersion = option("beta-version");
const context = resolveReleaseContext({
  workbenchRoot,
  platform: PLATFORM,
  requireTag: !betaVersion,
  betaVersion,
});
const { codexDir, version, tag, commit, bundledLock, beta } = context;

// Signing identity and notarization credentials are machine state. The workflow
// imported ephemeral ones into a throwaway keychain; on a personal signing machine the
// login keychain already holds them, so this only checks they are addressable.
const signingIdentity = process.env.APPLE_SIGNING_IDENTITY?.trim()
  || "Developer ID Application: Shanghai Ruijianzi YuanTechnology Co., Ltd (7N3UL8HT6W)";
const teamId = process.env.APPLE_TEAM_ID?.trim() || "7N3UL8HT6W";
// build-macos-desktop.mjs accepts any one of three notarization credential shapes and
// falls back to the `catalyst-notary` keychain profile, which is how a personal signing
// machine is usually set up. Only refuse when none of them is present.
const notaryCredential = ["APPLE_API_KEY", "APPLE_ID", "APPLE_KEYCHAIN_PROFILE"]
  .find((name) => process.env[name]?.trim());
if (!notaryCredential) {
  console.log("  notarization   falling back to keychain profile 'catalyst-notary'");
  console.log("                 (set APPLE_API_KEY, APPLE_ID, or APPLE_KEYCHAIN_PROFILE to override)");
} else {
  console.log(`  notarization   via ${notaryCredential}`);
}

const cacheRoot = path.resolve(
  option("cache-root") || process.env.CATALYST_RELEASE_CACHE_ROOT?.trim()
    || path.join(path.dirname(workbenchRoot), ".catalyst-release-cache"),
);
const outputDir = path.join(workbenchRoot, "apps/desktop/out");
const releaseDir = path.join(workbenchRoot, ".release");

// The cargo target directory and the runtime download cache are one decision, not two.
// build-runtime-release derives its allowed-path root from CARGO_TARGET_DIR (falling back
// to <codex>/target) and the staging scripts refuse a CacheDir outside that root, so the
// download cache must live under whichever tree cargo builds into.
//
// Default is <codex>/target: the tree the development launcher already fills, so a release
// reuses the downloads a `pnpm electron:skills` run already made. Point --cargo-target-dir
// at a separate tree to reuse cargo artifacts built there instead; the download cache
// follows it automatically so the path boundary keeps holding.
// Optional directory of pre-downloaded wheels for the Python staging step. Populate it
// with `pip download -r <skill requirements lock> --dest <dir> --only-binary :all:` from
// whichever mirror is fast on this machine.
const prefetchedWheels = option("prefetch-wheels")
  ? path.resolve(option("prefetch-wheels"))
  : (process.env.CATALYST_PREFETCHED_WHEELS?.trim() || "");

const cargoTargetDir = path.resolve(
  option("cargo-target-dir") || process.env.CARGO_TARGET_DIR?.trim() || path.join(codexDir, "target"),
);
const documentRuntimeCache = path.join(cargoTargetDir, "document-runtime-cache");
const runtimeBuildEnv = {
  // The Python staging step installs the documents Skill's locked requirements from the
  // pinned Aliyun index. pip's default socket timeout is 15 seconds, which a slow link
  // cannot hold for a single large wheel — matplotlib alone is 9.3 MB, over three minutes
  // at ~50 kB/s — so every attempt died on the same package while smaller ones had already
  // landed in the shared cache. pip reads PIP_* environment overrides for any option, so
  // widen the window here rather than patching the pinned staging script.
  PIP_TIMEOUT: "300",
  PIP_RETRIES: "10",
  // Wheels already sitting in a local directory are used without contacting the index at
  // all, which is the only lever available when the pinned mirror is the slow part: the
  // staging script's index URL is contract checked and cannot be redirected, and pip's
  // HTTP cache is keyed by URL so priming it from a faster mirror would never be hit.
  // --prefetch-wheels points here; leaving it unset keeps the normal download path.
  ...(prefetchedWheels ? { PIP_FIND_LINKS: prefetchedWheels } : {}),
  ...(cargoTargetDir === path.join(codexDir, "target")
    ? {}
    : { CARGO_TARGET_DIR: cargoTargetDir }),
};

console.log(`[build] ${tag}  darwin-arm64`);
console.log(`  workbench      ${commit}`);
console.log(`  codex-private  ${bundledLock.sourceCommit}`);
console.log(`  signing as     ${signingIdentity}`);
console.log(`  cache root     ${cacheRoot}`);
console.log(`  cargo target   ${cargoTargetDir}`);
if (prefetchedWheels) console.log(`  wheels         ${prefetchedWheels}`);

// ---------------------------------------------------------------- runtime
step("Reuse or build the desktop-bundled Runtime");
const bundledRuntimeRoot = ensureBundledRuntime({
  workbenchRoot,
  codexDir,
  platform: PLATFORM,
  bundledLock,
  cacheRoot,
  documentRuntimeCache,
  buildRuntime: ({ output, documentRuntimeCache: cache }) => {
    run("bash", [
      path.join(codexDir, "scripts/runtime/build-runtime-release.sh"),
      "--platform", PLATFORM,
      "--version", bundledLock.catalystPackageVersion,
      "--output", output,
      "--signing-identity", signingIdentity,
      "--desktop-bundled",
    ], {
      cwd: codexDir,
      env: {
        ...withoutReleaseCredentials(),
        ...runtimeBuildEnv,
        CATALYST_DOCUMENT_RUNTIME_CACHE_DIR: cache,
        APPLE_SIGNING_IDENTITY: signingIdentity,
        APPLE_TEAM_ID: teamId,
      },
    });
  },
});

// ---------------------------------------------------------------- package, sign, notarize
step("Package, sign, notarize, and staple (one pass)");
console.log("  notarization is a round trip to Apple; expect this to take a while");
run(process.execPath, [
  path.join(workbenchRoot, "scripts/release/desktop/build-macos-desktop.mjs"),
], {
  cwd: workbenchRoot,
  env: {
    ...process.env,
    CATALYST_MACOS_RELEASE: "1",
    CATALYST_BUNDLED_RUNTIME_ROOT: bundledRuntimeRoot,
    APPLE_SIGNING_IDENTITY: signingIdentity,
    APPLE_TEAM_ID: teamId,
    RELEASE_TAG: tag,
    RELEASE_COMMIT: commit,
    ...(beta
      ? {
          CATALYST_BETA_PACKAGE: "1",
          CATALYST_DESKTOP_VERSION_OVERRIDE: version,
        }
      : {}),
  },
});

// The notarization report is the evidence asset the publication contract expects, and
// build-macos-desktop.mjs writes it only on a complete pass. Its absence means the run
// stopped somewhere inside signing or notarization.
const notarizationReport = path.join(outputDir, "macos-signing-notarization-report.json");
if (!existsSync(notarizationReport)) {
  fail(
    "macos-signing-notarization-report.json was not produced",
    "signing or notarization did not complete; inspect the log above before retrying",
  );
}

// ---------------------------------------------------------------- contract
if (!beta) {
  step("Write the publication contract");
  writeExpectedRelease({
    workbenchRoot, version, tag, commit, releaseDir, expectedDesktopRelease, desktopRuntimeLockDigest,
  });
  const expected = JSON.parse(readFileSync(path.join(releaseDir, "desktop-release-expected.json"), "utf8"));
  writePlatformInventory({
    workbenchRoot,
    platform: PLATFORM,
    version, tag, commit,
    outputDir,
    assets: expected.platforms[PLATFORM].assets,
    releaseDir,
  });
}

console.log(`
macOS ${beta ? "Beta " : ""}build complete for ${tag}
  packages   ${outputDir}
${beta ? "  delivery   local files only; no release or updater was published" : `  contract   ${path.relative(workbenchRoot, releaseDir)}`}

Outputs:
${listOutputs(outputDir).map((name) => `  ${name}`).join("\n")}

${beta
    ? "Copy the required files to testers manually. Do not run the FaynoSync publish stage for this Beta."
    : "Once Windows has finished its own stage 2, run stage 3 on either machine to stage and\npublish both platforms to FaynoSync."}
`);
