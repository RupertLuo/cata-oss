#!/usr/bin/env node

// Validate the signed macOS output, bind it to the immutable release identity, and resume only
// missing GitHub assets. Release creation and final publication belong to the orchestrator.

import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  verifyPackagedDesktopRuntimeLock,
  verifyPublishedDesktopRuntimeLock,
} from "../desktop-runtime-oss.mjs";
import {
  createPlatformReleaseInventory,
  expectedDesktopRelease,
  hashReleaseAssets,
} from "./desktop-release-manifest.mjs";
import { desktopRuntimeLockDigest } from "../desktop-runtime-lock-digest.mjs";
import { uploadDesktopReleaseAssets } from "./upload-desktop-release-assets.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
const RELEASE_REPOSITORY = "RupertLuo/catalyst-workbench-private";

export function macosFaynoAssetNames(version, architecture) {
  const base = `Cata-${version}-${architecture}`;
  return [`${base}.zip`, `${base}.zip.blockmap`, "latest-mac.yml"];
}

export function macosFirstInstallAssetName(version, architecture) {
  return `Cata-${version}-${architecture}.dmg`;
}

export function macosReleaseAssetNames(version, architecture = "arm64") {
  const base = `Cata-${version}-${architecture}`;
  return {
    required: [
      macosFirstInstallAssetName(version, architecture),
      ...macosFaynoAssetNames(version, architecture),
      "macos-signing-notarization-report.json",
    ],
    optional: [`${base}.dmg.blockmap`],
  };
}

async function runCli() {
  const tagIndex = process.argv.indexOf("--tag");
  const tag = tagIndex < 0 ? null : process.argv[tagIndex + 1];
  const outputIndex = process.argv.indexOf("--output");
  const output = path.resolve(
    outputIndex < 0 ? path.join(repoRoot, "apps", "desktop", "out") : process.argv[outputIndex + 1],
  );
  const { version } = JSON.parse(
    readFileSync(path.join(repoRoot, "apps", "desktop", "package.json"), "utf8"),
  );
  if (tag !== `desktop-v${version}`) {
    throw new Error(`tag ${tag} does not match the desktop version ${version}`);
  }

  const { required } = macosReleaseAssetNames(version);
  const missing = required.filter((name) => !existsSync(path.join(output, name)));
  if (missing.length > 0) {
    throw new Error(`macOS build did not produce: ${missing.join(", ")}`);
  }
  const assets = required.map((name) => path.join(output, name));

  const desktopRuntimeLockPath = path.join(repoRoot, "runtime", "desktop-runtime.lock.json");
  const desktopRuntimeLockBytes = readFileSync(desktopRuntimeLockPath);
  const desktopRuntimeLock = JSON.parse(desktopRuntimeLockBytes.toString("utf8"));
  await verifyPublishedDesktopRuntimeLock(desktopRuntimeLock);
  await verifyPackagedDesktopRuntimeLock({
    sourcePath: desktopRuntimeLockPath,
    candidates: ["mac-arm64", "mac"].map((directory) => path.join(
      output,
      directory,
      "Cata.app",
      "Contents",
      "Resources",
      "catalyst",
      "desktop-runtime.lock.json",
    )),
  });

  const commit = process.env.GITHUB_SHA?.trim();
  if (!/^[0-9a-f]{40}$/u.test(commit ?? "")) {
    throw new Error("GITHUB_SHA is required and must identify the exact workflow commit");
  }
  const expected = expectedDesktopRelease({
    version,
    tag,
    commit,
    runtimeLockDigest: desktopRuntimeLockDigest(desktopRuntimeLockBytes),
  });
  if (required.join("\0") !== expected.platforms["darwin-arm64"].assets.join("\0")) {
    throw new Error("macOS release assets differ from the immutable expected manifest.");
  }
  const inventory = createPlatformReleaseInventory({
    expected,
    platform: "darwin-arm64",
    assets: await hashReleaseAssets({ root: output, names: required }),
  });
  const inventoryPath = path.join(output, expected.platforms["darwin-arm64"].inventory);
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
  process.stdout.write(
    `${JSON.stringify({ published: false, tag, assets: assets.map((asset) => path.basename(asset)), inventory: inventoryPath, upload })}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
