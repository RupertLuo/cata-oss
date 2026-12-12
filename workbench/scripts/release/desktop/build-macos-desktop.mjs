import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  notarizationCredentials,
  notarizeAndVerifyMacArtifacts,
} from "../../packaging/platform/macos/macos-notarization.mjs";
import {
  readReusableMacosDesktopNotarization,
  submitMacosDesktopNotarization,
} from "./macos-desktop-notarization.mjs";
import { desktopRuntimeLockDigest } from "../desktop-runtime-lock-digest.mjs";
import { withoutReleaseCredentials } from "../../run-without-release-credentials.mjs";
import { resolveCleanWorkbenchCommit } from "./workbench-build-provenance.mjs";
import { resolveDesktopPackageVersion } from "./desktop-package-version.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
const desktopRoot = path.join(repoRoot, "apps", "desktop");
const desktopPackage = JSON.parse(
  await readFile(path.join(desktopRoot, "package.json"), "utf8"),
);
desktopPackage.version = resolveDesktopPackageVersion(desktopPackage.version);
const submitOnly = process.argv.includes("--submit-only");
const providedReleaseToken = process.env.CATALYST_RELEASE_TOKEN?.trim() || null;
const env = {
  ...withoutReleaseCredentials(),
  CATALYST_MACOS_RELEASE: "1",
  CATALYST_ELECTRON_PLATFORM: "darwin-arm64",
  ELECTRON_INSTALL_PLATFORM: "darwin",
  ELECTRON_INSTALL_ARCH: "arm64",
  APPLE_SIGNING_IDENTITY: process.env.APPLE_SIGNING_IDENTITY
    || "Developer ID Application: Shanghai Ruijianzi YuanTechnology Co., Ltd (7N3UL8HT6W)",
  APPLE_TEAM_ID: process.env.APPLE_TEAM_ID || "7N3UL8HT6W",
};
if (
  !env.APPLE_API_KEY
  && !env.APPLE_ID
  && !env.APPLE_KEYCHAIN_PROFILE
) {
  env.APPLE_KEYCHAIN_PROFILE = "catalyst-notary";
}

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("Formal Catalyst macOS releases require an Apple Silicon Mac.");
}

const appPath = path.join(desktopRoot, "out", "mac-arm64", "Cata.app");
const dmgPath = path.join(
  desktopRoot,
  "out",
  `Cata-${desktopPackage.version}-arm64.dmg`,
);
const reportPath = path.join(
  desktopRoot,
  "out",
  "macos-signing-notarization-report.json",
);
const runtimeLockBytes = await readFile(path.join(repoRoot, "runtime", "desktop-runtime.lock.json"));
const workbenchCommit = resolveCleanWorkbenchCommit({
  repoRoot,
  expectedCommit: process.env.RELEASE_COMMIT?.trim() || null,
});
env.CATALYST_WORKBENCH_COMMIT = workbenchCommit;
const identity = {
  version: desktopPackage.version,
  workbenchCommit,
  platform: "darwin",
  architecture: "arm64",
  runtimeLockDigest: desktopRuntimeLockDigest(runtimeLockBytes),
  teamId: env.APPLE_TEAM_ID,
  applicationIdentity: env.APPLE_SIGNING_IDENTITY,
};
const reusable = submitOnly
  ? await readReusableMacosDesktopNotarization({ dmgPath, reportPath, identity })
  : null;
if (reusable) {
  printSubmissionResult(reusable);
} else {
  await buildRelease();
}

async function buildRelease() {
  const bundledRuntimeRoot = process.env.CATALYST_BUNDLED_RUNTIME_ROOT;
  if (!bundledRuntimeRoot) {
    throw new Error("Formal Catalyst macOS releases require CATALYST_BUNDLED_RUNTIME_ROOT.");
  }

  await run(process.execPath, [
    path.join(repoRoot, "scripts", "prepare-electron-vendor.mjs"),
    "--run-profile", "formal-release",
    "--platform", "darwin-arm64",
    "--bundled-runtime-root", bundledRuntimeRoot,
    "--force",
  ], repoRoot, {
    environment: providedReleaseToken
      ? { ...env, CATALYST_RELEASE_TOKEN: providedReleaseToken }
      : env,
  });

  const require = createRequire(import.meta.url);
  const electronPackageRoot = path.dirname(
    require.resolve("electron/package.json", { paths: [desktopRoot] }),
  );
  // pnpm can legitimately leave optional dependency lifecycle scripts unapproved on a clean
  // self-hosted runner. Electron Builder downloads Electron later, but the pinned Squirrel build
  // must inspect Electron's frameworks first, so materialize the distribution explicitly here.
  await run(process.execPath, [path.join(electronPackageRoot, "install.js")], electronPackageRoot);
  const electronFrameworks = path.join(
    electronPackageRoot,
    "dist",
    "Electron.app",
    "Contents",
    "Frameworks",
  );
  const squirrelBuildRoot = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-squirrel-framework-"),
  );
  const squirrelFramework = path.join(squirrelBuildRoot, "Squirrel.framework");

  try {
    const startedAt = new Date().toISOString();
    await run("bash", [
      path.join(
        repoRoot,
        "scripts/packaging/platform/macos/build-macos-squirrel-framework.sh",
      ),
      electronFrameworks,
      squirrelFramework,
    ], repoRoot);
    env.CATALYST_SQUIRREL_FRAMEWORK = squirrelFramework;

    await run("pnpm", ["build"], desktopRoot);
    await run("pnpm", [
      "exec", "electron-builder",
      "--config", "electron-builder.config.mjs",
      "--mac",
      "--publish", "never",
    ], desktopRoot);
    const credentials = notarizationCredentials(env);
    if (submitOnly) {
      const result = await submitMacosDesktopNotarization({
        appPath,
        dmgPath,
        reportPath,
        identity,
        credentials,
        startedAt,
      });
      printSubmissionResult(result);
    } else {
      const dmgNotarization = await notarizeAndVerifyMacArtifacts({
        appPath,
        dmgPath,
        credentials,
      });
      const report = {
        schemaVersion: 1,
        ...identity,
        startedAt,
        developerIdVerified: true,
        gatekeeperVerified: true,
        completedAt: new Date().toISOString(),
        notarization: {
          dmg: { id: dmgNotarization.id, status: dmgNotarization.status, stapled: true },
        },
      };
      await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  } finally {
    await rm(squirrelBuildRoot, { recursive: true, force: true });
  }
}

function printSubmissionResult(result) {
  process.stdout.write(`${JSON.stringify({
    phase: result.phase,
    reused: result.reused,
    submissionId: result.report.notarization.dmg.id,
    status: result.report.notarization.dmg.status,
    finalizeCommand: "pnpm --filter @catalyst/desktop electron:pack:mac:finalize",
  })}\n`);
}

function run(command, args, cwd, { environment = env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: environment,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (status) => {
      if (status === 0) resolve();
      else reject(new Error(`${path.basename(command)} failed with exit code ${status ?? 1}.`));
    });
  });
}
