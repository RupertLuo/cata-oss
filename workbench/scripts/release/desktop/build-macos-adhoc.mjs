#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { withoutReleaseCredentials } from "../../run-without-release-credentials.mjs";
import { resolveCleanWorkbenchCommit } from "./workbench-build-provenance.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
const desktopRoot = path.join(repoRoot, "apps", "desktop");
const providedReleaseToken = process.env.CATALYST_RELEASE_TOKEN?.trim() || null;

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("Catalyst macOS ad-hoc packaging requires an Apple Silicon Mac.");
}

const workbenchCommit = resolveCleanWorkbenchCommit({
  repoRoot,
  expectedCommit: process.env.RELEASE_COMMIT?.trim() || null,
});
const environment = {
  ...withoutReleaseCredentials(),
  CATALYST_ELECTRON_PLATFORM: "darwin-arm64",
  CATALYST_WORKBENCH_COMMIT: workbenchCommit,
};
for (const name of [
  "CATALYST_MACOS_RELEASE",
  "CATALYST_WINDOWS_ADHOC_RELEASE",
  "CATALYST_WINDOWS_RELEASE",
]) delete environment[name];

await run(process.execPath, [
  path.join(repoRoot, "scripts", "prepare-electron-vendor.mjs"),
  "--run-profile", "adhoc",
  "--platform", "darwin-arm64",
  "--external-runtime",
], repoRoot, providedReleaseToken
  ? { ...environment, CATALYST_RELEASE_TOKEN: providedReleaseToken }
  : environment);
await run("pnpm", ["build"], desktopRoot, environment);
await run("pnpm", [
  "exec", "electron-builder",
  "--config", "electron-builder.config.mjs",
  "--mac",
  "--publish", "never",
], desktopRoot, environment);

function run(command, args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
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
