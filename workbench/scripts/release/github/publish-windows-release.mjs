#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  validateAuthenticodeReport,
} from "../desktop/windows-authenticode-contract.mjs";
import {
  verifyPackagedDesktopRuntimeLock,
  verifyPublishedDesktopRuntimeLock,
} from "../desktop-runtime-oss.mjs";
import {
  createPlatformReleaseInventory,
  expectedDesktopRelease,
  hashReleaseAssets,
  validateWindowsInstallVerifierResult,
} from "./desktop-release-manifest.mjs";
import { desktopRuntimeLockDigest } from "../desktop-runtime-lock-digest.mjs";
import { uploadDesktopReleaseAssets } from "./upload-desktop-release-assets.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
const RELEASE_REPOSITORY = "RupertLuo/catalyst-workbench-private";

export function windowsFaynoAssetNames(version) {
  const setup = `Cata-${version}-x64-setup.exe`;
  return [
    setup,
    `${setup}.blockmap`,
    "latest.yml",
  ];
}

export function windowsReleaseAssetNames(version) {
  return [
    ...windowsFaynoAssetNames(version),
    "windows-authenticode-report.json",
    "desktop-build-provenance.json",
    "windows-install-verifier-result.json",
  ];
}

export function releaseAssetBasenames(assets) {
  return assets.map((asset) => path.basename(asset));
}

export function validateWindowsReleaseEvidence(
  { provenance, authenticode, installVerifier },
  expected,
) {
  if (provenance?.version !== expected.version
    || provenance?.workbenchCommit !== expected.commit
    || provenance?.platform !== "win32"
    || provenance?.architecture !== "x64") {
    throw new Error("Windows release provenance does not match the version and current commit");
  }
  validateAuthenticodeReport(authenticode, expected);
  validateWindowsInstallVerifierResult(installVerifier, {
    installerSha256: expected.installerSha256,
    version: expected.version,
    sourceCommit: expected.commit,
  });
  return { provenance, authenticode, installVerifier };
}

async function runCli() {
  const tagIndex = process.argv.indexOf("--tag");
  const tag = tagIndex < 0 ? null : process.argv[tagIndex + 1];
  const outputIndex = process.argv.indexOf("--output");
  const output = path.resolve(outputIndex < 0 ? path.join(repoRoot, "apps", "desktop", "out") : process.argv[outputIndex + 1]);
  const { version } = JSON.parse(readFileSync(path.join(repoRoot, "apps", "desktop", "package.json"), "utf8"));
  if (tag !== `desktop-v${version}`) {
    throw new Error(`tag ${tag} does not match the desktop version ${version}`);
  }
  const commit = process.env.GITHUB_SHA?.trim();
  if (!/^[0-9a-f]{40}$/u.test(commit ?? "")) {
    throw new Error("GITHUB_SHA is required and must identify the exact workflow commit");
  }
  const provenance = JSON.parse(readFileSync(path.join(output, "desktop-build-provenance.json"), "utf8"));
  const authenticode = JSON.parse(readFileSync(path.join(output, "windows-authenticode-report.json"), "utf8"));
  const installVerifier = JSON.parse(
    readFileSync(path.join(output, "windows-install-verifier-result.json"), "utf8"),
  );
  const assetNames = windowsReleaseAssetNames(version);
  const releaseAssets = await hashReleaseAssets({ root: output, names: assetNames });
  const setupName = windowsFaynoAssetNames(version)[0];
  const setup = releaseAssets.find(({ name }) => name === setupName);
  validateWindowsReleaseEvidence({ provenance, authenticode, installVerifier }, {
    version,
    commit,
    installerSha256: setup?.sha256,
    publisher: process.env.CATALYST_WINDOWS_PUBLISHER,
    thumbprint: process.env.CATALYST_WINDOWS_CERT_SHA1,
  });
  const assets = assetNames.map((name) => path.join(output, name));
  const desktopRuntimeLockPath = path.join(repoRoot, "runtime", "desktop-runtime.lock.json");
  const desktopRuntimeLockBytes = readFileSync(desktopRuntimeLockPath);
  const desktopRuntimeLock = JSON.parse(desktopRuntimeLockBytes.toString("utf8"));
  await verifyPublishedDesktopRuntimeLock(desktopRuntimeLock);
  await verifyPackagedDesktopRuntimeLock({
    sourcePath: desktopRuntimeLockPath,
    candidates: [path.join(output, "win-unpacked", "resources", "catalyst", "desktop-runtime.lock.json")],
  });
  const expected = expectedDesktopRelease({
    version,
    tag,
    commit,
    runtimeLockDigest: desktopRuntimeLockDigest(desktopRuntimeLockBytes),
  });
  if (assetNames.join("\0") !== expected.platforms["windows-x64"].assets.join("\0")) {
    throw new Error("Windows release assets differ from the immutable expected manifest.");
  }
  const inventory = createPlatformReleaseInventory({
    expected,
    platform: "windows-x64",
    assets: releaseAssets,
  });
  const inventoryPath = path.join(output, expected.platforms["windows-x64"].inventory);
  await writeFile(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GH_TOKEN or GITHUB_TOKEN is required for Desktop release upload.");
  const releaseId = Number(process.env.DRAFT_RELEASE_ID);
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0) {
    throw new Error("DRAFT_RELEASE_ID must identify the immutable draft release.");
  }
  const upload = await uploadDesktopReleaseAssets({
    repository: RELEASE_REPOSITORY,
    tag,
    releaseId,
    files: [...assets, inventoryPath],
    token,
  });
  process.stdout.write(`${JSON.stringify({ published: false, tag, assets: releaseAssetBasenames(assets), inventory: inventoryPath, upload })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
