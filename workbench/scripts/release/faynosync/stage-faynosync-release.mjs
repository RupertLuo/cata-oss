#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { findFaynoVersion, reconcileFaynoArtifacts, verifyFaynoArtifactBytes } from "./faynosync-release.mjs";

function option(name, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function env(name) {
  const value = String(process.env[name] ?? "").trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function runGh(args) {
  execFileSync("gh", args, { stdio: "inherit", env: process.env });
}

async function releaseContract(root, tag) {
  const expectedRelease = JSON.parse(await readFile(path.join(root, "desktop-release-expected.json"), "utf8"));
  if (expectedRelease.tag !== tag || expectedRelease.version !== tag.replace(/^desktop-v/u, "")) {
    throw new Error("Downloaded desktop release identity does not match the requested tag.");
  }
  const result = [];
  for (const [key, tuple] of Object.entries({
    "windows-x64": { platform: "win32", arch: "x64" },
    "darwin-arm64": { platform: "darwin", arch: "arm64" },
  })) {
    const contract = expectedRelease.platforms?.[key];
    if (!contract) continue;
    const inventory = JSON.parse(await readFile(path.join(root, contract.inventory), "utf8"));
    const byName = new Map(inventory.assets.map((asset) => [asset.name, asset]));
    for (const name of contract.updater) {
      const asset = byName.get(name);
      if (!asset) throw new Error(`Release inventory is missing FaynoSync updater asset ${name}.`);
      result.push({ ...asset, name, ...tuple, updater: "electron-builder", channel: "internal" });
    }
  }
  const platformCount = Object.keys(expectedRelease.platforms ?? {}).length;
  if (platformCount < 1 || result.length !== platformCount * 3) {
    throw new Error("FaynoSync requires exactly three updater files per desktop platform.");
  }
  return { version: expectedRelease.version, expected: result };
}

function output(name, value) {
  const destination = process.env.GITHUB_OUTPUT;
  if (!destination) return;
  const marker = `FAYNO_${name}_${Date.now()}`;
  appendFileSync(destination, `${name}<<${marker}\n${value}\n${marker}\n`);
}

async function main() {
  const tag = option("tag");
  const phase = option("phase", "prepare");
  if (!/^desktop-v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(tag)) throw new Error("--tag must be desktop-vX.Y.Z.");
  const root = path.resolve(option("directory", ".release/faynosync"));
  const baseUrl = env("FAYNOSYNC_URL");
  const token = env("FAYNOSYNC_TOKEN");
  if (phase === "prepare") {
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    runGh(["release", "download", tag, "--dir", root,
      "--pattern", "desktop-release-expected.json",
      "--pattern", "desktop-release-assets-*.json",
      "--pattern", "latest*.yml",
      "--pattern", "*.blockmap",
      "--pattern", "*.exe",
      "--pattern", "*.zip"]);
  }
  const contract = await releaseContract(root, tag);
  const record = await findFaynoVersion({ baseUrl, token, app: "desktop", version: contract.version, channel: "internal" });
  const reconciliation = reconcileFaynoArtifacts({ expected: contract.expected, versionRecord: record });
  if (phase === "verify") {
    if (!record || reconciliation.upload.length) throw new Error("FaynoSync staging readback is incomplete.");
    await verifyFaynoArtifactBytes({ expected: contract.expected, artifacts: record.Artifacts ?? record.artifacts });
    process.stdout.write(`${JSON.stringify({ state: reconciliation.state, verified: contract.expected.length })}\n`);
    return;
  }
  if (phase !== "prepare") throw new Error("--phase must be prepare or verify.");
  if (record && Boolean(record.Published ?? record.published)) {
    await verifyFaynoArtifactBytes({ expected: contract.expected, artifacts: record.Artifacts ?? record.artifacts });
  }
  const missing = new Set(reconciliation.upload.map(({ name }) => name));
  const filesFor = (platform) => contract.expected.filter((item) => item.platform === platform && missing.has(item.name))
    .map((item) => path.join(root, item.name)).join("\n");
  output("windows_files", filesFor("win32"));
  output("macos_files", filesFor("darwin"));
  output("version", contract.version);
  output("already_published", reconciliation.state === "complete-published" ? "true" : "false");
  process.stdout.write(`${JSON.stringify({ state: reconciliation.state, upload: reconciliation.upload.map(({ name }) => name) })}\n`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
