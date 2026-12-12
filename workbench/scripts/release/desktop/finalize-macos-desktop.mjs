#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { notarizationCredentials } from "../../packaging/platform/macos/macos-notarization.mjs";
import { desktopRuntimeLockDigest } from "../desktop-runtime-lock-digest.mjs";
import { finalizeMacosDesktopNotarization } from "./macos-desktop-notarization.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
const desktopRoot = path.join(repoRoot, "apps", "desktop");
const desktopPackage = JSON.parse(await readFile(path.join(desktopRoot, "package.json"), "utf8"));
const env = {
  ...process.env,
  CATALYST_MACOS_RELEASE: "1",
  CATALYST_ELECTRON_PLATFORM: "darwin-arm64",
  APPLE_SIGNING_IDENTITY: process.env.APPLE_SIGNING_IDENTITY
    || "Developer ID Application: Shanghai Ruijianzi YuanTechnology Co., Ltd (7N3UL8HT6W)",
  APPLE_TEAM_ID: process.env.APPLE_TEAM_ID || "7N3UL8HT6W",
};
if (!env.APPLE_API_KEY && !env.APPLE_ID && !env.APPLE_KEYCHAIN_PROFILE) {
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
const reportPath = path.join(desktopRoot, "out", "macos-signing-notarization-report.json");
const runtimeLockBytes = await readFile(path.join(repoRoot, "runtime", "desktop-runtime.lock.json"));
const workbenchCommit = process.env.GITHUB_SHA?.trim() || execFileSync(
  "git",
  ["rev-parse", "HEAD"],
  { cwd: repoRoot, encoding: "utf8" },
).trim();
const identity = {
  version: desktopPackage.version,
  workbenchCommit,
  platform: "darwin",
  architecture: "arm64",
  runtimeLockDigest: desktopRuntimeLockDigest(runtimeLockBytes),
  teamId: env.APPLE_TEAM_ID,
  applicationIdentity: env.APPLE_SIGNING_IDENTITY,
};
const result = await finalizeMacosDesktopNotarization({
  appPath,
  dmgPath,
  reportPath,
  identity,
  credentials: notarizationCredentials(env),
});
process.stdout.write(`${JSON.stringify({
  phase: result.phase,
  submissionId: result.report.notarization.dmg.id,
  status: result.report.notarization.dmg.status,
  stapled: result.report.notarization.dmg.stapled,
})}\n`);
