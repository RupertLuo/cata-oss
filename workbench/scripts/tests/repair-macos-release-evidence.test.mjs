import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { repairMacosReleaseEvidence } from "../release/repair-macos-release-evidence.mjs";

const REPORT_NAME = "macos-signing-notarization-report.json";
const DMG_NAME = "Catalyst-Preview-0.1.65-arm64.dmg";

test("repairs the known legacy macOS report from one matching accepted Apple submission", () => {
  const reportBytes = json({
    schemaVersion: 1,
    version: "0.1.65",
    workbenchCommit: "a".repeat(40),
    platform: "darwin",
    architecture: "arm64",
    runtimeLockDigest: "b".repeat(64),
    teamId: "7N3UL8HT6W",
    applicationIdentity: "Developer ID Application: Example (7N3UL8HT6W)",
    startedAt: "2026-08-21T19:23:10.483Z",
    developerIdVerified: true,
    gatekeeperVerified: true,
    completedAt: "2026-08-21T19:38:44.011Z",
    notarization: { dmg: { stapled: true } },
  });
  const inventoryBytes = json({
    schemaVersion: 1,
    platform: "darwin-arm64",
    version: "0.1.65",
    tag: "desktop-v0.1.65",
    commit: "a".repeat(40),
    runtimeLockDigest: "b".repeat(64),
    assets: [
      { name: DMG_NAME, length: 10, sha256: "c".repeat(64), sha512: "d".repeat(86) + "==" },
      { name: REPORT_NAME, ...identity(reportBytes) },
    ],
  });

  const repaired = repairMacosReleaseEvidence({
    reportBytes,
    inventoryBytes,
    history: {
      history: [
        {
          id: "506e04bf-0f60-4bad-b1b4-e9ffed226978",
          name: DMG_NAME,
          status: "Accepted",
          createdDate: "2026-08-21T19:28:14.000Z",
        },
      ],
    },
    expectedTag: "desktop-v0.1.65",
    expectedCommit: "a".repeat(40),
  });

  const report = JSON.parse(repaired.reportBytes);
  assert.deepEqual(report.notarization.dmg, {
    id: "506e04bf-0f60-4bad-b1b4-e9ffed226978",
    status: "Accepted",
    stapled: true,
  });
  assert.equal(repaired.submissionId, report.notarization.dmg.id);
  assert.equal(repaired.changed, true);
  const inventory = JSON.parse(repaired.inventoryBytes);
  assert.deepEqual(
    inventory.assets.find(({ name }) => name === REPORT_NAME),
    { name: REPORT_NAME, ...identity(repaired.reportBytes) },
  );

  const repeated = repairMacosReleaseEvidence({
    reportBytes: repaired.reportBytes,
    inventoryBytes: repaired.inventoryBytes,
    history: {
      history: [{
        id: repaired.submissionId,
        name: DMG_NAME,
        status: "Accepted",
        createdDate: "2026-08-21T19:28:14.000Z",
      }],
    },
    expectedTag: "desktop-v0.1.65",
    expectedCommit: "a".repeat(40),
  });
  assert.equal(repeated.changed, false);
  assert.equal(repeated.reportBytes, repaired.reportBytes);
  assert.equal(repeated.inventoryBytes, repaired.inventoryBytes);
});

test("refuses ambiguous Apple notarization history", () => {
  const reportBytes = json({
    schemaVersion: 1,
    version: "0.1.65",
    workbenchCommit: "a".repeat(40),
    platform: "darwin",
    architecture: "arm64",
    runtimeLockDigest: "b".repeat(64),
    teamId: "7N3UL8HT6W",
    applicationIdentity: "Developer ID Application: Example (7N3UL8HT6W)",
    startedAt: "2026-08-21T19:23:10.483Z",
    developerIdVerified: true,
    gatekeeperVerified: true,
    completedAt: "2026-08-21T19:38:44.011Z",
    notarization: { dmg: { stapled: true } },
  });
  const inventoryBytes = json({
    schemaVersion: 1,
    platform: "darwin-arm64",
    version: "0.1.65",
    tag: "desktop-v0.1.65",
    commit: "a".repeat(40),
    runtimeLockDigest: "b".repeat(64),
    assets: [
      { name: DMG_NAME, length: 10, sha256: "c".repeat(64), sha512: "d".repeat(86) + "==" },
      { name: REPORT_NAME, ...identity(reportBytes) },
    ],
  });
  const candidate = (id) => ({
    id,
    name: DMG_NAME,
    status: "Accepted",
    createdDate: "2026-08-21T19:28:14.000Z",
  });

  assert.throws(() => repairMacosReleaseEvidence({
    reportBytes,
    inventoryBytes,
    history: { history: [candidate("first"), candidate("second")] },
    expectedTag: "desktop-v0.1.65",
    expectedCommit: "a".repeat(40),
  }), /exactly one matching accepted Apple notarization/u);
});

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function identity(bytes) {
  return {
    length: Buffer.byteLength(bytes),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: createHash("sha512").update(bytes).digest("base64"),
  };
}
