#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { withoutReleaseCredentials } from "../../run-without-release-credentials.mjs";
import { resolveCleanWorkbenchCommit } from "./workbench-build-provenance.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
const desktopRoot = path.join(repoRoot, "apps", "desktop");
const providedReleaseToken = process.env.CATALYST_RELEASE_TOKEN?.trim() || null;
const prepareOnly = process.argv.includes("--prepare-only");
const signOnly = process.argv.includes("--sign-only");
if (prepareOnly && signOnly) throw new Error("Windows packaging phase is ambiguous.");
const env = {
  ...withoutReleaseCredentials(),
  CATALYST_ELECTRON_PLATFORM: "windows-x64",
};

if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("Windows desktop packaging requires a native Windows x64 host.");
}
if (process.env.CATALYST_WINDOWS_RELEASE === "1") {
  env.CATALYST_WORKBENCH_COMMIT = resolveCleanWorkbenchCommit({
    repoRoot,
    expectedCommit: process.env.RELEASE_COMMIT?.trim() || null,
  });
} else delete env.CATALYST_WORKBENCH_COMMIT;

const preparationArgs = [
  path.join(repoRoot, "scripts", "prepare-electron-vendor.mjs"),
  "--run-profile", process.env.CATALYST_WINDOWS_RELEASE === "1" ? "formal-release" : "adhoc",
  "--platform", "windows-x64",
  "--external-runtime",
];
const bundledRuntimeRoot = process.env.CATALYST_BUNDLED_RUNTIME_ROOT?.trim();
if (bundledRuntimeRoot) preparationArgs.push("--bundled-runtime-root", bundledRuntimeRoot);
if (!signOnly) {
  await run(process.execPath, preparationArgs, repoRoot, {
    environment: providedReleaseToken
      ? { ...env, CATALYST_RELEASE_TOKEN: providedReleaseToken }
      : env,
  });
  await run("pnpm", ["build"], desktopRoot);
}

if (!prepareOnly) {
  await run("pnpm", [
    "exec", "electron-builder",
    "--config", "electron-builder.config.mjs",
    "--win",
    "--publish", "never",
  ], desktopRoot);
}

function run(command, args, cwd, { environment = env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: environment,
      shell: process.platform === "win32" && command === "pnpm",
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (status, signal) => {
      if (signal) reject(new Error(`${path.basename(command)} terminated by ${signal}.`));
      else if (status === 0) resolve();
      else reject(new Error(`${path.basename(command)} failed with exit code ${status ?? 1}.`));
    });
  });
}
