#!/usr/bin/env node

import { readFile, mkdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expectedDesktopRelease } from "./desktop-release-manifest.mjs";
import { desktopRuntimeLockDigest } from "../desktop-runtime-lock-digest.mjs";
import { retryGitHubCommand } from "./github-command-retry.mjs";
import { uploadDesktopReleaseAssets } from "./upload-desktop-release-assets.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
const RELEASE_REPOSITORY = "RupertLuo/catalyst-workbench-private";

function command(name, args) {
  return spawnSync(name, args, { cwd: repoRoot, encoding: "utf8" });
}

function gh(args) {
  return retryGitHubCommand({
    execute: () => command("gh", [...args, "--repo", RELEASE_REPOSITORY]),
  });
}

async function runCli() {
  const tag = argument("--tag");
  const commit = argument("--commit");
  const releaseStatus = argument("--release-status") || "cross-platform-complete";
  const output = path.resolve(argument("--output")
    || path.join(repoRoot, "target", "desktop-release"));
  const { version } = JSON.parse(
    await readFile(path.join(repoRoot, "apps", "desktop", "package.json"), "utf8"),
  );
  if (tag !== `desktop-v${version}` || !/^[0-9a-f]{40}$/u.test(commit ?? "")) {
    throw new Error("Desktop release tag and commit are invalid.");
  }
  const resolved = command("git", ["rev-list", "-n", "1", `refs/tags/${tag}`]);
  if (resolved.status !== 0 || resolved.stdout.trim() !== commit) {
    throw new Error("Desktop release tag does not resolve to the exact workflow commit.");
  }
  const runtimeLockBytes = await readFile(path.join(repoRoot, "runtime", "desktop-runtime.lock.json"));
  const expected = expectedDesktopRelease({
    version,
    tag,
    commit,
    runtimeLockDigest: desktopRuntimeLockDigest(runtimeLockBytes),
    releaseStatus,
  });
  await mkdir(output, { recursive: true });
  const expectedPath = path.join(output, "desktop-release-expected.json");
  await writeFile(expectedPath, `${JSON.stringify(expected, null, 2)}\n`);

  let release = await viewRelease(tag);
  if (!release) {
    const created = await gh([
      "release", "create", tag,
      "--verify-tag", "--target", commit,
      "--draft", "--prerelease",
      "--title", `Catalyst ${version}`,
      "--notes", releaseStatus === "windows-complete"
        ? "Signed Windows x64 desktop release candidate."
        : "Signed Windows x64 and macOS arm64 desktop release candidate.",
    ]);
    if (created.status !== 0) {
      release = await viewRelease(tag);
      if (!release) throw new Error(created.stderr.trim() || "GitHub draft release creation failed.");
    } else {
      release = await viewRelease(tag);
    }
  }
  assertExpectedDraft(release, { tag });
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GH_TOKEN or GITHUB_TOKEN is required for Desktop release preparation.");
  const upload = await uploadDesktopReleaseAssets({
    repository: RELEASE_REPOSITORY,
    tag,
    releaseId: release.databaseId,
    files: [expectedPath],
    token,
  });
  process.stdout.write(`${JSON.stringify({
    expected,
    expectedPath,
    draftReleaseId: release.databaseId,
    upload,
  })}\n`);
}

async function viewRelease(tag) {
  const result = await gh([
    "release", "view", tag,
    "--json", "databaseId,isDraft,isPrerelease,tagName",
  ]);
  if (result.status !== 0) {
    if (/release not found|HTTP 404|not found/iu.test(`${result.stderr}\n${result.stdout}`)) return null;
    throw new Error(result.stderr.trim() || "GitHub draft release query failed.");
  }
  return JSON.parse(result.stdout);
}

function assertExpectedDraft(release, { tag }) {
  if (!Number.isSafeInteger(release?.databaseId) || release.databaseId <= 0
    || release.tagName !== tag || release.isDraft !== true || release.isPrerelease !== true) {
    throw new Error("Existing GitHub release is not the expected immutable draft prerelease.");
  }
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
