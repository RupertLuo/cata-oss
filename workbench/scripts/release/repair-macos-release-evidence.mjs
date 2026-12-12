#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const REPORT_NAME = "macos-signing-notarization-report.json";

export function repairMacosReleaseEvidence({
  reportBytes,
  inventoryBytes,
  history,
  expectedTag,
  expectedCommit,
}) {
  const report = parseJson(reportBytes, "macOS notarization report");
  const inventory = parseJson(inventoryBytes, "macOS release inventory");
  const version = expectedTag?.match(/^desktop-v(.+)$/u)?.[1];
  const dmgName = version && `Catalyst-Preview-${version}-arm64.dmg`;
  const startedAt = Date.parse(report.startedAt ?? "");
  const completedAt = Date.parse(report.completedAt ?? "");

  if (!version || !/^[0-9a-f]{40}$/u.test(expectedCommit ?? "")
    || report.schemaVersion !== 1 || report.version !== version
    || report.workbenchCommit !== expectedCommit || report.platform !== "darwin"
    || report.architecture !== "arm64" || !/^[0-9a-f]{64}$/u.test(report.runtimeLockDigest ?? "")
    || report.developerIdVerified !== true || report.gatekeeperVerified !== true
    || report.notarization?.dmg?.stapled !== true
    || !Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt < startedAt) {
    throw new Error("Legacy macOS notarization report identity or verification evidence is invalid.");
  }
  if (inventory?.schemaVersion !== 1 || inventory.platform !== "darwin-arm64"
    || inventory.version !== version || inventory.tag !== expectedTag
    || inventory.commit !== expectedCommit || inventory.runtimeLockDigest !== report.runtimeLockDigest
    || !Array.isArray(inventory.assets)) {
    throw new Error("macOS release inventory identity is invalid.");
  }

  const oldRecord = inventory.assets.find(({ name }) => name === REPORT_NAME);
  if (!oldRecord || !sameIdentity(oldRecord, artifactIdentity(reportBytes))) {
    throw new Error("macOS release inventory does not authenticate the legacy report bytes.");
  }
  const entries = history?.history;
  if (!Array.isArray(entries)) throw new Error("Apple notarization history is invalid.");
  const recordedId = report.notarization.dmg.id;
  const candidates = entries.filter((entry) => {
    const createdAt = Date.parse(entry?.createdDate ?? "");
    return typeof entry?.id === "string" && entry.id.length > 0
      && entry.name === dmgName && entry.status === "Accepted"
      && Number.isFinite(createdAt) && createdAt >= startedAt && createdAt <= completedAt
      && (!recordedId || entry.id === recordedId);
  });
  if (candidates.length !== 1) {
    throw new Error("Expected exactly one matching accepted Apple notarization submission.");
  }

  const submissionId = candidates[0].id;
  const repairedReportBytes = `${JSON.stringify({
    ...report,
    notarization: { dmg: { id: submissionId, status: "Accepted", stapled: true } },
  }, null, 2)}\n`;
  const repairedInventoryBytes = `${JSON.stringify({
    ...inventory,
    assets: inventory.assets.map((asset) => asset.name === REPORT_NAME
      ? { name: REPORT_NAME, ...artifactIdentity(repairedReportBytes) }
      : asset),
  }, null, 2)}\n`;
  return {
    submissionId,
    changed: repairedReportBytes !== reportBytes || repairedInventoryBytes !== inventoryBytes,
    reportBytes: repairedReportBytes,
    inventoryBytes: repairedInventoryBytes,
  };
}

function artifactIdentity(bytes) {
  return {
    length: Buffer.byteLength(bytes),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: createHash("sha512").update(bytes).digest("base64"),
  };
}

function sameIdentity(left, right) {
  return left.length === right.length && left.sha256 === right.sha256 && left.sha512 === right.sha512;
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes);
  } catch (error) {
    throw new Error(`${label} is not valid JSON.`, { cause: error });
  }
}

function argument(name) {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? null : process.argv[index + 1];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

async function runCli() {
  const reportPath = argument("--report");
  const inventoryPath = argument("--inventory");
  const historyPath = argument("--history");
  const result = repairMacosReleaseEvidence({
    reportBytes: await readFile(reportPath, "utf8"),
    inventoryBytes: await readFile(inventoryPath, "utf8"),
    history: JSON.parse(await readFile(historyPath, "utf8")),
    expectedTag: argument("--tag"),
    expectedCommit: argument("--commit"),
  });
  await writeFile(reportPath, result.reportBytes, "utf8");
  await writeFile(inventoryPath, result.inventoryBytes, "utf8");
  process.stdout.write(`${JSON.stringify({
    repaired: true,
    changed: result.changed,
    submissionId: result.submissionId,
  })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
