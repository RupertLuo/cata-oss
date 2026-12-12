#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { findFaynoVersion, reconcileFaynoArtifacts, setFaynoPublished, verifyFaynoArtifactBytes } from "./faynosync-release.mjs";

const arg = (name, fallback = "") => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const requiredEnv = (name) => { const value = String(process.env[name] ?? "").trim(); if (!value) throw new Error(`${name} is required.`); return value; };

async function contract(root, tag) {
  const release = JSON.parse(await readFile(path.join(root, "desktop-release-expected.json"), "utf8"));
  if (release.tag !== tag) throw new Error("FaynoSync publish contract has the wrong tag.");
  const expected = [];
  for (const [key, tuple] of Object.entries({ "windows-x64": ["win32", "x64"], "darwin-arm64": ["darwin", "arm64"] })) {
    const platform = release.platforms[key];
    if (!platform) continue;
    const inventory = JSON.parse(await readFile(path.join(root, platform.inventory), "utf8"));
    const byName = new Map(inventory.assets.map((asset) => [asset.name, asset]));
    for (const name of platform.updater) {
      const asset = byName.get(name);
      if (!asset) throw new Error(`FaynoSync publish inventory is missing ${name}.`);
      expected.push({ ...asset, name, platform: tuple[0], arch: tuple[1], updater: "electron-builder", channel: "internal" });
    }
  }
  if (expected.length < 3 || expected.length % 3 !== 0) {
    throw new Error("FaynoSync publish contract must contain complete platform updater triplets.");
  }
  return { version: release.version, expected };
}

async function main() {
  const tag = arg("tag");
  const root = path.resolve(arg("directory", ".release/faynosync"));
  const baseUrl = requiredEnv("FAYNOSYNC_URL");
  const token = requiredEnv("FAYNOSYNC_TOKEN");
  const desired = await contract(root, tag);
  let record = await findFaynoVersion({ baseUrl, token, app: "desktop", version: desired.version, channel: "internal" });
  let result = reconcileFaynoArtifacts({ expected: desired.expected, versionRecord: record });
  if (!record || result.upload.length) throw new Error("FaynoSync release cannot publish before the exact artifact matrix is staged.");
  await verifyFaynoArtifactBytes({ expected: desired.expected, artifacts: record.Artifacts ?? record.artifacts });
  if (result.state !== "complete-published") {
    await setFaynoPublished({ baseUrl, token, versionRecord: record, publish: true });
  }
  record = await findFaynoVersion({ baseUrl, token, app: "desktop", version: desired.version, channel: "internal" });
  result = reconcileFaynoArtifacts({ expected: desired.expected, versionRecord: record });
  if (result.state !== "complete-published") throw new Error("FaynoSync final readback did not report Published=true.");
  await verifyFaynoArtifactBytes({ expected: desired.expected, artifacts: record.Artifacts ?? record.artifacts });
  process.stdout.write(`${JSON.stringify({ version: desired.version, published: true, artifacts: desired.expected.length })}\n`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
