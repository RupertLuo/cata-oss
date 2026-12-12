#!/usr/bin/env node
// Stage 2 (Windows): build, sign, verify, and inventory the Windows Desktop package.
//
// Replaces .github/workflows/desktop-release-windows.yml on the local signing machine.
// Every verification that workflow performed is kept; only the GitHub-owned parts
// (checkout, artifact upload, release finalization) are gone.
//
// Packaging is split around the signing window on purpose. `--prepare-only` does the
// slow work (vendor staging, renderer build) with no token present, then the signing
// probe confirms a live session, and only then does `--sign-only` run electron-builder
// exactly once. Signing has a hard deadline; doing the slow work inside it is how a
// build ends up half-signed.
//
//   node scripts/release/local/build-windows-release.mjs [--tag desktop-vX.Y.Z]
//     --beta-version X.Y.Z-beta.N  package the clean development branch without a tag or publish contract
//     --cache-root PATH   persistent build cache (default: ../.catalyst-release-cache)
//     --codex PATH        catalyst-codex-private checkout (default: sibling)
//     --prefetch-wheels PATH   directory of pre-downloaded wheels for Python staging
//     --cargo-target-dir PATH  cargo target tree; the runtime download cache follows it
//                          (default: <codex>/target, shared with development builds)
//     --skip-probe        skip the signing-session probe (unsigned or troubleshooting)

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { expectedDesktopRelease } from "../github/desktop-release-manifest.mjs";
import { desktopRuntimeLockDigest } from "../desktop-runtime-lock-digest.mjs";
import { withoutReleaseCredentials } from "../../run-without-release-credentials.mjs";
import {
  assertWorkspaceInstalled, ensureBundledRuntime, fail, flag, listOutputs, option, resolveReleaseContext, run, step,
  writeExpectedRelease, writePlatformInventory,
} from "./release-stage-common.mjs";

const workbenchRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PLATFORM = "windows-x64";

if (process.platform !== "win32" || process.arch !== "x64") {
  fail("Windows packaging requires a native Windows x64 host");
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

// The certificate identity is machine state, not repository state, so it is read from
// the environment exactly as the workflow did. Missing values are fatal rather than
// defaulted: an unsigned installer that looks signed is the worst outcome here.
const certSha1 = process.env.CATALYST_WINDOWS_CERT_SHA1?.trim();
const publisher = process.env.CATALYST_WINDOWS_PUBLISHER?.trim();
const timestampUrl = process.env.CATALYST_WINDOWS_TIMESTAMP_URL?.trim() || "http://timestamp.sectigo.com";
if (!certSha1 || !publisher) {
  fail(
    "CATALYST_WINDOWS_CERT_SHA1 and CATALYST_WINDOWS_PUBLISHER must be set",
    "these identify the signing certificate on this machine; see the desktop-release environment",
  );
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

console.log(`[build] ${tag}  windows-x64`);
console.log(`  workbench      ${commit}`);
console.log(`  codex-private  ${bundledLock.sourceCommit}`);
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
    run("pwsh", [
      "-NoProfile", "-File", path.join(codexDir, "scripts/runtime/build-runtime-release.ps1"),
      "-Platform", PLATFORM,
      "-Version", bundledLock.catalystPackageVersion,
      "-Output", output,
      "-CacheDir", cache,
      "-DesktopBundled",
    ], {
      cwd: codexDir,
      env: { ...withoutReleaseCredentials(), ...runtimeBuildEnv },
    });
  },
});

// ---------------------------------------------------------------- package
const packagingEnv = {
  ...process.env,
  CATALYST_WINDOWS_RELEASE: "1",
  CATALYST_WINDOWS_CERT_SHA1: certSha1,
  CATALYST_WINDOWS_PUBLISHER: publisher,
  CATALYST_WINDOWS_TIMESTAMP_URL: timestampUrl,
  CATALYST_BUNDLED_RUNTIME_ROOT: bundledRuntimeRoot,
  RELEASE_TAG: tag,
  RELEASE_COMMIT: commit,
  ...(beta
    ? {
        CATALYST_BETA_PACKAGE: "1",
        CATALYST_DESKTOP_VERSION_OVERRIDE: version,
      }
    : {}),
};

step("Prepare the Electron package (before opening the signing window)");
run(process.execPath, [
  path.join(workbenchRoot, "scripts/release/desktop/build-windows-desktop.mjs"), "--prepare-only",
], { cwd: workbenchRoot, env: packagingEnv });

let signingProbe = null;
let signingDeadline = null;
if (!flag("skip-probe")) {
  step("Require a live signing session");
  signingProbe = path.join(releaseDir, "windows-signing-probe.json");
  mkdirSync(releaseDir, { recursive: true });
  try {
    run("pwsh", [
      "-NoProfile", "-File", path.join(workbenchRoot, "scripts/release/desktop/probe-windows-signing.ps1"),
      "-Thumbprint", certSha1,
      "-Publisher", publisher,
      "-TimestampUrl", timestampUrl,
      "-OutputPath", signingProbe,
    ], { cwd: workbenchRoot, env: packagingEnv });
  } catch {
    fail(
      "the signing-session probe failed",
      "insert or unlock the token and retry; the prepared package is kept, so this rerun is cheap",
    );
  }
  // The SimplySign session expires. The workflow gave itself 110 minutes from the
  // probe and re-checked before every later step, so a session that lapsed mid-run
  // fails loudly instead of producing a package signed by an expired session.
  signingDeadline = Date.now() + 110 * 60 * 1000;
  packagingEnv.CATALYST_WINDOWS_SIGNING_PROBE = signingProbe;
}

function requireLiveSigningSession(what) {
  if (signingDeadline !== null && Date.now() >= signingDeadline) {
    fail(`the signing session deadline expired before ${what}`, "re-run this build with a fresh signing session");
  }
}

step("Package and sign exactly once");
run(process.execPath, [
  path.join(workbenchRoot, "scripts/release/desktop/build-windows-desktop.mjs"), "--sign-only",
], { cwd: workbenchRoot, env: packagingEnv });

// ---------------------------------------------------------------- verify
requireLiveSigningSession("signature verification");
step("Verify signatures and write evidence");
const unpacked = path.join(outputDir, "win-unpacked");
const installer = path.join(outputDir, `Cata-${version}-x64-setup.exe`);
const authenticodeReport = path.join(outputDir, "windows-authenticode-report.json");
run("pwsh", [
  "-NoProfile", "-File", path.join(workbenchRoot, "scripts/release/desktop/verify-windows-authenticode.ps1"),
  "-ApplicationRoot", unpacked,
  "-InstallerPath", installer,
  "-OutputPath", authenticodeReport,
], { cwd: workbenchRoot, env: packagingEnv });

run(process.execPath, [
  path.join(workbenchRoot, "scripts/release/desktop/windows-authenticode-contract.mjs"),
  "--kind", "inventory",
  "--input", authenticodeReport,
  "--thumbprint", certSha1,
  "--publisher", publisher,
], { cwd: workbenchRoot, env: packagingEnv });

step("Startup rescue acceptance");
run("pwsh", [
  "-NoProfile", "-File", path.join(workbenchRoot, "scripts/release/desktop/test-windows-startup-rescue.ps1"),
  "-ApplicationRoot", unpacked,
  "-OutputPath", path.join(outputDir, "startup-rescue-report.json"),
  "-ExpectedThumbprint", certSha1,
  "-ExpectedPublisher", publisher,
  "-HealthyOnly",
], { cwd: workbenchRoot, env: packagingEnv });

step("Build provenance");
if (!signingProbe) {
  fail(
    "provenance requires the signing probe, which --skip-probe did not produce",
    "drop --skip-probe for any build that will actually be published",
  );
}
run(process.execPath, [
  path.join(workbenchRoot, "scripts/release/desktop/write-windows-build-provenance.mjs"),
  "--tag", tag,
  "--authenticode-report", authenticodeReport,
  "--signing-probe", signingProbe,
], { cwd: workbenchRoot, env: packagingEnv });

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
Windows ${beta ? "Beta " : ""}build complete for ${tag}
  packages   ${outputDir}
${beta ? "  delivery   local files only; no release or updater was published" : `  contract   ${path.relative(workbenchRoot, releaseDir)}`}

Outputs:
${listOutputs(outputDir).map((name) => `  ${name}`).join("\n")}

${beta
    ? "Copy the installer to testers manually. Do not run the FaynoSync publish stage for this Beta."
    : "Once macOS has finished its own stage 2, run stage 3 on either machine to stage and\npublish both platforms to FaynoSync."}
`);

if (!existsSync(path.join(outputDir, `Cata-${version}-x64-setup.exe`))) {
  fail("the signed installer is missing from the output directory");
}
