// A vendor tree for the source-Skills launcher.
//
// The production vendor delivers five things: core, app-server, the encrypted Skill Release, the
// managed Python/PowerShell runtimes and FunASR. The launcher already supplies the first three —
// debug binaries and the repository's own `skills/` tree — so preparing a production vendor to get
// the last two downloads a Runtime and a Skill Release only to throw them away, needs a release
// token for both, and fails outright when the locked Skill Release predates the two-asset layout.
//
// This prepares only what the launcher cannot supply. `active.json` still satisfies the production
// contract in `vendor-layout.mjs` — that check stays strict, because relaxing it for development
// would relax it for everyone — so the fields describing the parts the launcher overrides are
// filled with the identity of what it actually runs.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  ELECTRON_VENDOR_FULL_SCHEMA_VERSION,
  platformConfig,
  stableVendorPaths,
} from "../packaging/electron/electron-vendor-state.mjs";
import { funAsrPayloadMatches } from "../packaging/electron/electron-vendor-cache.mjs";
import { removePackagedNodeRuntime } from "../packaging/runtime/desktop-bundled-runtime.mjs";
import {
  funAsrContentId,
  materializeFunAsrRelease,
  validateFunAsrLock,
} from "../funasr-release.mjs";
import {
  RUN_PROFILE_MODES,
  resolvePreparationRunProfile,
  runProfileVendorRoot,
} from "../../apps/desktop/electron/run-profile.mjs";

const DEV_MARKER = "dev-vendor.json";

/// A stand-in for a content digest the launcher does not have.
///
/// `vendor-layout.mjs` requires these fields to be 64 hex characters. They identify released
/// artefacts; a development tree has none, so each is derived from what it actually runs. That
/// keeps the field honest — it still changes when the thing it describes changes — without
/// pretending a release exists.
function developmentContentId(label, ...parts) {
  const digest = createHash("sha256");
  digest.update(`catalyst-dev-vendor:${label}`);
  for (const part of parts) digest.update(`\u0000${part}`);
  return digest.digest("hex");
}

async function fileContentId(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

export async function developmentVendorIsReusable({
  vendorRoot,
  platform,
  funasrIdentity,
  desktopRuntimeIdentity,
  pythonIdentity,
  powershellIdentity,
  powershellProfileIdentity,
}) {
  const marker = path.join(vendorRoot, DEV_MARKER);
  if (!existsSync(marker) || !existsSync(path.join(vendorRoot, "active.json"))) return false;
  try {
    const previous = JSON.parse(await readFile(marker, "utf8"));
    if (previous.funasrContentId !== funasrIdentity) return false;
    if (previous.desktopRuntimeContentId !== desktopRuntimeIdentity) return false;
    if (await fileContentId(path.join(vendorRoot, "desktop-runtime.lock.json"))
      !== desktopRuntimeIdentity) return false;
    const active = JSON.parse(await readFile(path.join(vendorRoot, "active.json"), "utf8"));
    if (active.schemaVersion !== ELECTRON_VENDOR_FULL_SCHEMA_VERSION
      || active.platform !== platform
      || active.funasrContentId !== funasrIdentity) return false;
    if (!await funAsrPayloadMatches(vendorRoot, active)) return false;
    if (!pythonIdentity || previous.pythonContentId !== pythonIdentity) return false;
    const pythonRoot = path.join(vendorRoot, "runtime", "python");
    const pythonExecutable = platform === "windows-x64"
      ? path.join(pythonRoot, "python.exe")
      : path.join(pythonRoot, "bin", "python3");
    if (
      !existsSync(pythonExecutable)
      || !existsSync(path.join(pythonRoot, "runtime.lock.json"))
      || !existsSync(path.join(pythonRoot, "requirements.lock.txt"))
    ) return false;
    if (platform !== "windows-x64") return true;
    if (!powershellIdentity || previous.powershellContentId !== powershellIdentity) return false;
    if (
      !powershellProfileIdentity
      || previous.powershellProfileContentId !== powershellProfileIdentity
    ) return false;
    const powershellRoot = path.join(vendorRoot, "runtime", "powershell");
    const stagedLock = path.join(powershellRoot, "runtime.lock.json");
    const executable = path.join(powershellRoot, "7", "pwsh.exe");
    const profile = path.join(powershellRoot, "7", "Catalyst.Profile.ps1");
    return existsSync(executable)
      && await fileContentId(stagedLock) === powershellIdentity
      && await fileContentId(profile) === powershellProfileIdentity;
  } catch {
    // error-policy: expected-failure an invalid development vendor marker forces verified restaging
    return false;
  }
}

/// When the vendor tree is reusable (downloaded dependencies match), the debug binaries may still
/// be stale — e.g. after a `cargo build` that picked up a Cargo.toml profile change. This function
/// compares the content identity of each debug binary against the copy inside the vendor and
/// overwrites it in-place when they diverge, avoiding a full vendor rebuild.
async function refreshDebugBinaries(vendorRoot, layout, coreExe, appServerExe, log) {
  for (const [label, sourceExe, relativeTarget] of [
    ["core-service", coreExe, layout.core],
    ["app-server", appServerExe, layout.appServer],
  ]) {
    const target = path.join(vendorRoot, relativeTarget);
    if (!existsSync(sourceExe)) continue;
    if (!existsSync(target)) {
      await copyFile(sourceExe, target);
      log(`restored ${label} binary in vendor`);
      continue;
    }
    const [sourceId, targetId] = await Promise.all([
      fileContentId(sourceExe),
      fileContentId(target),
    ]);
    if (sourceId !== targetId) {
      await copyFile(sourceExe, target);
      log(`refreshed ${label} binary in vendor`);
    }
  }
}

/// The token that reads FunASR's release assets.
///
/// `GITHUB_TOKEN` is deliberately dropped before asking the CLI: it takes precedence over the
/// keyring, so a stale value in the environment makes `gh` report a working login while every
/// asset download comes back 404.
function resolveReleaseToken() {
  if (process.env.CATALYST_RELEASE_TOKEN) return process.env.CATALYST_RELEASE_TOKEN;
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  const result = spawnSync("gh", ["auth", "token", "-h", "github.com"], {
    env,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  const token = result.status === 0 ? result.stdout.trim() : "";
  if (!token) {
    throw new Error(
      "FunASR is published as a private release asset, so it needs a GitHub token.\n" +
        "Run `gh auth login`, or set CATALYST_RELEASE_TOKEN.",
    );
  }
  return token;
}

/// The FunASR package this machine built, when it is the one the lock names.
///
/// FunASR is compiled here and uploaded, so the release asset is a copy of a package that is
/// usually still on disk — 852MB fetched back over the network for no gain. `materializeFunAsrRelease`
/// verifies a local package against the same manifest and digests as a downloaded one, so this is a
/// shortcut, not a bypass: a build that does not match the lock is ignored rather than trusted.
export function localFunAsrManifestMatches(manifestBytes, selected, platform) {
  if (!Buffer.isBuffer(manifestBytes)) return false;
  const bytes = manifestBytes;
  if (
    bytes.length !== selected?.manifest?.length
    || createHash("sha256").update(bytes).digest("hex") !== selected?.manifest?.sha256
  ) return false;
  const manifest = JSON.parse(bytes.toString("utf8"));
  return manifest?.schema_version === 1
    && manifest.version === selected.version
    && manifest.platform === platform
    && manifest.source_commit === selected.sourceCommit
    && (!selected.sourceRevision || manifest.source_revision === selected.sourceRevision)
    && manifest.package_root === selected.packageRoot
    && manifest.archive?.name === selected.archive.name
    && manifest.archive?.bytes === selected.archive.length
    && manifest.archive?.sha256 === selected.archive.sha256
    && Array.isArray(manifest.files);
}

async function localFunAsrBuild({ workbenchRoot, platform, selectedFunAsr }) {
  const override = process.env.CATALYST_DEV_FUNASR_DIST || process.env.CATALYST_LOCAL_FUNASR_DIST;
  const monorepoDist = path.join(path.dirname(workbenchRoot), "funasr", "dist");
  const dist = override
    ? path.resolve(override)
    : existsSync(monorepoDist)
      ? monorepoDist
      : path.join(path.dirname(workbenchRoot), "catalyst-funasr-runtime-private", "dist");
  const packageRoot = path.join(dist, "catalyst-funasr");
  const manifestPath = path.join(dist, `funasr-release-manifest-${platform}.json`);
  if (!existsSync(packageRoot) || !existsSync(manifestPath)) return null;
  try {
    const manifestBytes = await readFile(manifestPath);
    if (!localFunAsrManifestMatches(manifestBytes, selectedFunAsr, platform)) return null;
    return { packageRoot, manifestPath };
  } catch {
    // error-policy: expected-failure an invalid local FunASR manifest falls back to the verified release
    return null;
  }
}

function stagePowerShellRuntime({ codexDir, destination, cacheDir }) {
  const script = path.join(codexDir, "scripts", "windows", "prepare-powershell-runtime.ps1");
  const args = [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
    "-Destination", destination,
    "-CacheDir", cacheDir,
  ];
  const result = spawnSync("pwsh", args, { cwd: codexDir, stdio: "inherit", shell: true });
  if (result.status !== 0) {
    throw new Error(
      `Private PowerShell Runtime staging failed (exit ${result.status ?? "signal"}).`,
    );
  }
}

function stagePythonRuntime({ codexDir, platform, destination, cacheDir }) {
  const windows = platform === "windows-x64";
  const script = path.join(
    codexDir,
    "scripts",
    "runtime",
    windows ? "prepare-python-runtime.ps1" : "prepare-python-runtime.sh",
  );
  const command = windows ? "pwsh" : "sh";
  const args = windows
    ? [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
      "-Destination", destination,
      "-CacheDir", cacheDir,
    ]
    : [
      script,
      "--platform", platform,
      "--destination", destination,
      "--cache-dir", cacheDir,
    ];
  const result = spawnSync(command, args, { cwd: codexDir, stdio: "inherit", shell: windows });
  if (result.status !== 0) {
    throw new Error(`Managed Python Runtime staging failed (exit ${result.status ?? "signal"}).`);
  }
}

/// Prepare, or reuse, the development vendor and return its root.
export async function prepareDevelopmentVendor({
  workbenchRoot,
  codexDir,
  platform,
  appServerExe,
  coreExe,
  force = false,
  log = () => {},
}) {
  const config = platformConfig(platform);
  const layout = stableVendorPaths(config);
  const vendorRoot = runProfileVendorRoot(
    path.join(workbenchRoot, "apps", "desktop"),
    platform,
    resolvePreparationRunProfile(RUN_PROFILE_MODES.DEVELOPMENT),
  );
  const funasrLock = JSON.parse(
    await readFile(path.join(workbenchRoot, "runtime", "funasr-release.lock.json"), "utf8"),
  );
  const selectedFunAsr = validateFunAsrLock(funasrLock, platform);
  const funasrIdentity = funAsrContentId(funasrLock, platform);
  const desktopRuntimeLock = path.join(workbenchRoot, "runtime", "desktop-runtime.lock.json");
  const desktopRuntimeIdentity = await fileContentId(desktopRuntimeLock);
  const pythonLock = path.join(codexDir, "packaging", "python", "python-runtime.lock.json");
  const pythonIdentity = await fileContentId(pythonLock);
  const powershellLock = platform === "windows-x64"
    ? path.join(codexDir, "packaging", "windows", "powershell-runtime.lock.json")
    : null;
  const powershellIdentity = powershellLock ? await fileContentId(powershellLock) : null;
  const powershellProfile = platform === "windows-x64"
    ? path.join(codexDir, "packaging", "windows", "Catalyst.Profile.ps1")
    : null;
  const powershellProfileIdentity = powershellProfile
    ? await fileContentId(powershellProfile)
    : null;
  const runtimeContentId = async () => developmentContentId(
    "runtime",
    await fileContentId(appServerExe),
    funasrIdentity,
    desktopRuntimeIdentity,
    pythonIdentity,
    powershellIdentity ?? "no-private-powershell",
    powershellProfileIdentity ?? "no-private-powershell-profile",
  );

  // The downloaded Runtime dependencies (FunASR, Python, PowerShell, etc.) determine whether
  // the vendor tree can be reused. When the tree is reusable, debug binaries are still refreshed
  // in-place so that a recompiled core-service or app-server takes effect without a full rebuild.
  const marker = path.join(vendorRoot, DEV_MARKER);
  if (!force && await developmentVendorIsReusable({
    vendorRoot,
    platform,
    funasrIdentity,
    desktopRuntimeIdentity,
    pythonIdentity,
    powershellIdentity,
    powershellProfileIdentity,
  })) {
    // Existing development vendors may predate the Electron Node cutover. Make a cache hit converge
    // to the current layout instead of retaining an unused standalone Runtime indefinitely.
    await removePackagedNodeRuntime(vendorRoot);
    await refreshDebugBinaries(vendorRoot, layout, coreExe, appServerExe, log);
    const activePath = path.join(vendorRoot, "active.json");
    const active = JSON.parse(await readFile(activePath, "utf8"));
    active.runtimeContentId = await runtimeContentId();
    active.coreContentId = await fileContentId(coreExe);
    await writeFile(activePath, `${JSON.stringify(active, null, 2)}\n`, "utf8");
    log(`reusing development vendor at ${vendorRoot}`);
    return vendorRoot;
  }
  if (!force && existsSync(marker)) {
    log("a development Runtime dependency moved or is incomplete; rebuilding the vendor");
  }
  if (process.env.CATALYST_DEV_OFFLINE === "1") {
    throw new Error("Offline source development requires a complete reusable development vendor.");
  }

  const targetRoot = path.join(workbenchRoot, "target");
  const funasrCache = path.join(targetRoot, "development-funasr-cache", platform);
  // Shared with the release build (build-runtime-release.ps1 defaults to this same
  // directory and derives powershell/ and python/ beneath it). Development used to keep
  // three sibling directories holding byte-identical downloads, so a release build after
  // a development one re-downloaded ~290 MB it already had.
  const managedRuntimeCache = path.join(codexDir, "target", "document-runtime-cache");
  const incoming = path.join(
    workbenchRoot, "apps", "desktop", "vendor", "catalyst", `.dev-incoming-${platform}-${process.pid}`,
  );
  await rm(incoming, { recursive: true, force: true });
  await mkdir(incoming, { recursive: true });

  try {
    const local = await localFunAsrBuild({ workbenchRoot, platform, selectedFunAsr });
    if (local) {
      log(`using the local FunASR build at ${local.packageRoot}`);
    } else {
      log("materializing FunASR (first run downloads it; later runs reuse the cache)…");
    }
    const funasrOutputRoot = path.join(funasrCache, "packages");
    const funasrCachedContentId = funAsrContentId(funasrLock, platform);
    const funasrCachedPackage = path.join(funasrOutputRoot, funasrCachedContentId);

    // Skip the full materialize (and its token requirement) when the content-addressed
    // package already exists from a previous run.
    let funasr;
    if (!local && existsSync(funasrCachedPackage)) {
      funasr = { contentId: funasrCachedContentId, root: funasrCachedPackage, version: selectedFunAsr.version };
    } else {
      try {
        funasr = await materializeFunAsrRelease({
          lock: funasrLock,
          platform,
          cacheRoot: path.join(funasrCache, "assets"),
          outputRoot: funasrOutputRoot,
          // Only consulted when there is no local build; asking for a token that will not be used
          // would fail a developer who has the package sitting next to the checkout.
          token: local ? undefined : resolveReleaseToken(),
          localPackageRoot: local?.packageRoot,
          localManifestPath: local?.manifestPath,
        });
      } catch (error) {
        log(
          `FunASR optional asset unavailable (${error?.message ?? error}); `
            + "continuing in open-source mode without local meeting ASR (set CATALYST_LOCAL_FUNASR_DIST to enable).",
        );
        const stubRoot = path.join(incoming, "funasr");
        const stubBin = platform === "windows-x64"
          ? path.join(stubRoot, "bin", "catalyst-funasr.exe")
          : path.join(stubRoot, "funasr");
        await mkdir(path.dirname(stubBin), { recursive: true });
        await writeFile(
          stubBin,
          platform === "windows-x64" ? "" : "#!/bin/sh\necho 'FunASR binary not installed' >&2\nexit 1\n",
          "utf8",
        );
        if (platform !== "windows-x64") {
          const { chmod } = await import("node:fs/promises");
          await chmod(stubBin, 0o755);
        }
        await writeFile(path.join(stubRoot, "config.json"), "{}\n", "utf8");
        funasr = {
          contentId: funasrCachedContentId,
          root: null,
          version: "0.0.0-oss-stub",
        };
      }
    }
    if (funasr.root) {
      await cp(funasr.root, path.join(incoming, "funasr"), {
        recursive: true,
        verbatimSymlinks: true,
      });
    }
    await copyFile(desktopRuntimeLock, path.join(incoming, "desktop-runtime.lock.json"));

    log("staging the pinned managed Python Runtime…");
    stagePythonRuntime({
      codexDir,
      platform,
      destination: path.join(incoming, "runtime", "python"),
      cacheDir: path.join(managedRuntimeCache, "python"),
    });
    if (platform === "windows-x64") {
      log("staging the pinned private PowerShell Runtime…");
      const powershellRoot = path.join(incoming, "runtime", "powershell");
      stagePowerShellRuntime({
        codexDir,
        destination: path.join(powershellRoot, "7"),
        cacheDir: path.join(managedRuntimeCache, "powershell"),
      });
      await copyFile(
        powershellProfile,
        path.join(powershellRoot, "7", "Catalyst.Profile.ps1"),
      );
      await copyFile(powershellLock, path.join(powershellRoot, "runtime.lock.json"));
    }

    // `vendor-layout.mjs` resolves and opens these three before the launcher's environment
    // overrides apply, so they have to exist even though nothing reads them.
    await mkdir(path.join(incoming, "bin"), { recursive: true });
    await mkdir(path.join(incoming, layout.privateSkillsRelease), { recursive: true });
    await cp(coreExe, path.join(incoming, layout.core));
    await cp(appServerExe, path.join(incoming, layout.appServer));

    const active = {
      schemaVersion: ELECTRON_VENDOR_FULL_SCHEMA_VERSION,
      platform,
      runtimeVersion: "0.0.0-development",
      privateProtocolVersion: 0,
      protocolSchemaDigest: developmentContentId("protocol"),
      skillReleaseId: "development-source",
      runtimeContentId: await runtimeContentId(),
      skillContentId: developmentContentId("skills", "source"),
      coreContentId: await fileContentId(coreExe),
      funasrVersion: funasr.version,
      funasrContentId: funasr.contentId,
      ...layout,
    };
    await writeFile(path.join(incoming, "active.json"), `${JSON.stringify(active, null, 2)}\n`, "utf8");
    await writeFile(
      path.join(incoming, DEV_MARKER),
      `${JSON.stringify({
        funasrContentId: funasrIdentity,
        desktopRuntimeContentId: desktopRuntimeIdentity,
        pythonContentId: pythonIdentity,
        powershellContentId: powershellIdentity,
        powershellProfileContentId: powershellProfileIdentity,
      }, null, 2)}\n`,
      "utf8",
    );

    await rm(vendorRoot, { recursive: true, force: true });
    await mkdir(path.dirname(vendorRoot), { recursive: true });
    await cp(incoming, vendorRoot, { recursive: true, verbatimSymlinks: true });
    log(`development vendor ready at ${vendorRoot}`);
    return vendorRoot;
  } finally {
    await rm(incoming, { recursive: true, force: true });
  }
}
