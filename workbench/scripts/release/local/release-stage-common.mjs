// Shared machinery for stage 2 of the local Desktop release, so the Windows and
// macOS entrypoints can differ only where the platforms genuinely differ: signing.
//
// Both platforms follow the same shape as the CI jobs this replaces
// (.github/workflows/desktop-release-{windows,macos}.yml):
//   verify the checkout is the prepared tag
//   -> reuse or build the desktop-bundled Runtime, keyed by the two source commits
//   -> package and sign
//   -> verify the signature, then write the inventory the publish stage consumes

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import process from "node:process";

import { resolveDesktopPackageVersion } from "../desktop/desktop-package-version.mjs";

export const option = (name, fallback = "") => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
export const flag = (name) => process.argv.includes(`--${name}`);

export function fail(message, hint = "") {
  console.error(`\n[build] ${message}`);
  if (hint) console.error(`[build] ${hint}`);
  console.error("");
  process.exit(1);
}

export function step(title) {
  console.log(`\n=== ${title}`);
}

export function git(cwd, args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  } catch (error) {
    if (allowFailure) return null;
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${error.stderr || error.message}`);
  }
}

export function run(command, args, { cwd, env = process.env, shell = false } = {}) {
  execFileSync(command, args, { cwd, env, stdio: "inherit", shell });
}

export function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/// Fails before the expensive work when the desktop workspace is not installed.
///
/// Packaging resolves `electron` and the Electron main process imports `proper-lockfile`
/// from `apps/desktop/node_modules`, so a missing install surfaces only after the Runtime
/// has been built — twenty-odd minutes in, for a `pnpm install`. The CI jobs this replaces
/// always ran the install step first; a local run has to check for it instead.
export function assertWorkspaceInstalled(workbenchRoot) {
  const desktopPackage = path.join(workbenchRoot, "apps/desktop/package.json");
  const resolver = createRequire(desktopPackage);
  const missing = ["electron", "electron-builder", "proper-lockfile"].filter((name) => {
    try {
      resolver.resolve(`${name}/package.json`);
      return false;
    } catch {
      return true;
    }
  });
  if (missing.length > 0) {
    fail(
      `apps/desktop dependencies are not installed: ${missing.join(", ")}`,
      "run `corepack enable && pnpm install --frozen-lockfile` at the repository root, then retry",
    );
  }
}

/// Resolves the checkouts, the tag under construction, and the pinned source commits.
///
/// The tag is the contract between the two machines: stage 1 pushed it, and both
/// builds must sit exactly on it. Building from a branch instead would let the two
/// platforms ship the same version number from different source.
export function resolveReleaseContext({
  workbenchRoot,
  platform,
  requireTag = true,
  betaVersion = "",
}) {
  const commonGitDir = path.resolve(
    workbenchRoot,
    git(workbenchRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  const primaryWorkbenchRoot = path.dirname(commonGitDir);
  const codexDir = path.resolve(
    option("codex") || process.env.CATALYST_CODEX_DIR?.trim()
      || path.join(path.dirname(primaryWorkbenchRoot), "catalyst-codex-private"),
  );
  if (!existsSync(path.join(codexDir, "scripts/runtime"))) {
    fail(`catalyst-codex-private checkout not found at ${codexDir}`, "pass --codex or set CATALYST_CODEX_DIR");
  }

  const committedVersion = JSON.parse(
    readFileSync(path.join(workbenchRoot, "apps/desktop/package.json"), "utf8"),
  ).version;
  const version = betaVersion
    ? resolveDesktopPackageVersion(committedVersion, {
        CATALYST_BETA_PACKAGE: "1",
        CATALYST_DESKTOP_VERSION_OVERRIDE: betaVersion,
      })
    : committedVersion;
  const tag = option("tag") || `desktop-v${version}`;
  const commit = git(workbenchRoot, ["rev-parse", "HEAD"]);

  const dirty = git(workbenchRoot, ["status", "--porcelain"]);
  if (dirty) fail(`the workbench checkout is dirty:\n${dirty}`, "a signed build must correspond to one exact commit");

  if (betaVersion) {
    const branch = git(workbenchRoot, ["branch", "--show-current"]);
    if (!branch || branch === "main") {
      fail("Beta packages must be built from a named development branch, not main");
    }
  }

  if (requireTag) {
    const tagged = git(workbenchRoot, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{}`], { allowFailure: true });
    if (!tagged) {
      fail(`${tag} does not exist in this checkout`, "run stage 1 (prepare-desktop-release.mjs) first, then fetch the tag");
    }
    if (tagged !== commit) {
      fail(
        `HEAD is not ${tag}\n  HEAD ${commit}\n  ${tag} ${tagged}`,
        `git fetch origin --tags && git checkout ${tag}`,
      );
    }
  }

  const bundledLock = JSON.parse(
    readFileSync(path.join(workbenchRoot, "runtime/desktop-bundled-source.lock.json"), "utf8"),
  );
  // The Runtime is built from catalyst-codex-private at the pinned commit, not from
  // whatever that checkout happens to be on.
  const codexHead = git(codexDir, ["rev-parse", "HEAD"]);
  if (codexHead !== bundledLock.sourceCommit) {
    fail(
      `catalyst-codex-private is not at the pinned commit\n  checkout ${codexHead}\n  lock     ${bundledLock.sourceCommit}`,
      `git -C ${codexDir} checkout ${bundledLock.sourceCommit}`,
    );
  }

  return { codexDir, version, tag, commit, platform, bundledLock, beta: Boolean(betaVersion) };
}

/// Reuses a previously built desktop-bundled Runtime, or builds one.
///
/// Keyed by both source commits because that pair is exactly what determines the
/// Runtime's content. The verifier runs on a cache hit too: a half-written or
/// externally modified cache entry must be rebuilt rather than shipped.
export function ensureBundledRuntime({
  workbenchRoot,
  codexDir,
  platform,
  bundledLock,
  cacheRoot,
  documentRuntimeCache,
  buildRuntime,
}) {
  const cacheBase = path.join(cacheRoot, "desktop-bundled-runtime", platform);
  const bundled = path.join(cacheBase, `${bundledLock.sourceCommit}-${bundledLock.codexRevision}`);
  const verify = (root) => {
    try {
      run(process.execPath, [
        path.join(workbenchRoot, "scripts/release/desktop/verify-desktop-bundled-runtime.mjs"),
        "--root", root,
        "--lock", path.join(workbenchRoot, "runtime/desktop-bundled-source.lock.json"),
        "--platform", platform,
      ], { cwd: workbenchRoot });
      return true;
    } catch {
      return false;
    }
  };

  if (existsSync(bundled)) {
    if (verify(bundled)) {
      console.log(`  reusing verified Runtime at ${bundled}`);
      return bundled;
    }
    console.log("  cached Runtime failed verification; rebuilding");
    rmSync(bundled, { recursive: true, force: true });
  }

  mkdirSync(cacheBase, { recursive: true });
  mkdirSync(documentRuntimeCache, { recursive: true });
  const incoming = path.join(cacheBase, `.incoming-${process.pid}`);
  rmSync(incoming, { recursive: true, force: true });
  try {
    buildRuntime({ output: incoming, documentRuntimeCache });
    if (!verify(incoming)) fail("the freshly built Runtime failed verification");
    renameSync(incoming, bundled);
  } finally {
    rmSync(incoming, { recursive: true, force: true });
  }
  console.log(`  built and verified Runtime at ${bundled}`);
  return bundled;
}

/// Writes the publication contract this platform is responsible for.
///
/// Stage 3 reconciles both platforms' inventories against the shared expectation, the
/// same way the FaynoSync staging step did when it downloaded them from a GitHub
/// Release. Producing them locally is what removes that dependency.
export function writePlatformInventory({
  workbenchRoot, platform, version, tag, commit, outputDir, assets, releaseDir,
}) {
  mkdirSync(releaseDir, { recursive: true });
  const entries = [];
  for (const name of assets) {
    const file = path.join(outputDir, name);
    if (!existsSync(file)) {
      fail(
        `expected release asset is missing: ${name}`,
        `looked in ${outputDir}; the packaging step did not produce the full asset set`,
      );
    }
    entries.push({ name, size: statSync(file).size, sha256: sha256(file), path: file });
  }
  const inventoryPath = path.join(releaseDir, `desktop-release-assets-${platform}.json`);
  writeFileSync(
    inventoryPath,
    `${JSON.stringify({ schemaVersion: 1, tag, version, commit, platform, assets: entries }, null, 2)}\n`,
    "utf8",
  );
  console.log(`  wrote ${path.relative(workbenchRoot, inventoryPath)} (${entries.length} assets)`);
  return inventoryPath;
}

/// The shared half of the publication contract. Written by whichever platform runs
/// first; the second one only checks that it agrees, because a mismatch means the two
/// machines are building different releases.
export function writeExpectedRelease({ workbenchRoot, version, tag, commit, releaseDir, expectedDesktopRelease, desktopRuntimeLockDigest }) {
  mkdirSync(releaseDir, { recursive: true });
  // Same input the GitHub preparation used: the bytes of runtime/desktop-runtime.lock.json,
  // hashed with line endings normalized so Windows and macOS agree.
  const digest = desktopRuntimeLockDigest(
    readFileSync(path.join(workbenchRoot, "runtime/desktop-runtime.lock.json")),
  );
  const expected = expectedDesktopRelease({
    version, tag, commit, runtimeLockDigest: digest, releaseStatus: "cross-platform-complete",
  });
  const file = path.join(releaseDir, "desktop-release-expected.json");
  if (existsSync(file)) {
    const previous = JSON.parse(readFileSync(file, "utf8"));
    if (JSON.stringify(previous) !== JSON.stringify(expected)) {
      fail(
        "an existing desktop-release-expected.json describes a different release",
        "the two machines are not building the same tag; clear .release/ and rebuild both",
      );
    }
    return file;
  }
  writeFileSync(file, `${JSON.stringify(expected, null, 2)}\n`, "utf8");
  console.log(`  wrote ${path.relative(workbenchRoot, file)}`);
  return file;
}

export function listOutputs(dir) {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}
