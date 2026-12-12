import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  finalizeAcceptedMacArtifacts,
  queryMacArtifactNotarization,
  submitMacArtifactNotarization,
  verifyMacDeveloperIdArtifact,
} from "../../packaging/platform/macos/macos-notarization.mjs";

const RELEASE_IDENTITY_FIELDS = Object.freeze([
  "version",
  "workbenchCommit",
  "platform",
  "architecture",
  "runtimeLockDigest",
  "teamId",
  "applicationIdentity",
]);

export async function readReusableMacosDesktopNotarization({
  dmgPath,
  reportPath,
  identity,
}) {
  validateReleaseIdentity(identity);
  const existing = await readReportIfPresent(reportPath);
  if (!existing) return null;
  if (existing.schemaVersion === 1) {
    validateCompletedReport(existing);
    assertReportIdentity(existing, identity);
    return { phase: "complete", reused: true, report: existing };
  }
  if (existing.schemaVersion === 3) {
    validateStagedReport(existing);
    assertReportIdentity(existing, identity);
    throw new Error(
      "macOS notarization finalization is incomplete; run the finalize command before rebuilding.",
    );
  }
  const pending = validatePendingReport(existing);
  assertReportIdentity(pending, identity);
  assertDmgIdentity(pending.notarization.dmg, dmgPath, await artifactIdentity(dmgPath));
  return { phase: "submitted", reused: true, report: pending };
}

export async function submitMacosDesktopNotarization(
  {
    appPath,
    dmgPath,
    reportPath,
    identity,
    credentials,
    startedAt,
  },
  run,
  { now = () => new Date() } = {},
) {
  validateReleaseIdentity(identity);
  const effectiveStartedAt = startedAt ?? now().toISOString();
  if (!validIsoDate(effectiveStartedAt)) {
    throw new Error("macOS release start time is invalid.");
  }
  return withReleaseOperationLock(reportPath, "submission", async () => {
    const reusable = await readReusableMacosDesktopNotarization({
      dmgPath,
      reportPath,
      identity,
    });
    if (reusable) return reusable;

    const dmg = await artifactIdentity(dmgPath);
    await verifyMacDeveloperIdArtifact({
      artifactPath: appPath,
      expectedTeamId: identity.teamId,
      requireHardenedRuntime: true,
    }, run);
    await verifyMacDeveloperIdArtifact({
      artifactPath: dmgPath,
      expectedTeamId: identity.teamId,
    }, run);
    const submission = await submitMacArtifactNotarization({
      artifactPath: dmgPath,
      credentials,
    }, run);
    const report = {
      schemaVersion: 2,
      ...identity,
      startedAt: effectiveStartedAt,
      developerIdVerified: true,
      gatekeeperVerified: false,
      submittedAt: now().toISOString(),
      notarization: {
        dmg: {
          path: path.basename(dmgPath),
          ...dmg,
          id: submission.id,
          status: submission.status,
          stapled: false,
        },
      },
    };
    await writeJsonAtomic(reportPath, report);
    return { phase: "submitted", reused: false, report };
  });
}

export async function finalizeMacosDesktopNotarization(
  {
    appPath,
    dmgPath,
    reportPath,
    identity,
    credentials,
  },
  run,
  {
    now = () => new Date(),
    afterArtifactReplace = async () => {},
    ...finalizeOptions
  } = {},
) {
  validateReleaseIdentity(identity);
  return withReleaseOperationLock(reportPath, "finalization", async () => {
    const report = await readRequiredReport(reportPath);
    if (report.schemaVersion === 1) {
      validateCompletedReport(report);
      assertReportIdentity(report, identity);
      return { phase: "complete", report };
    }
    if (report.schemaVersion === 3) {
      const staged = validateStagedReport(report);
      assertReportIdentity(staged, identity);
      return completeStagedFinalization({
        dmgPath, reportPath, staged, now, afterArtifactReplace,
      });
    }

    const pending = validatePendingReport(report);
    assertReportIdentity(pending, identity);
    assertDmgIdentity(pending.notarization.dmg, dmgPath, await artifactIdentity(dmgPath));
    const status = await queryMacArtifactNotarization({
      artifactPath: dmgPath,
      submissionId: pending.notarization.dmg.id,
      credentials,
    }, run);
    if (status.status === "In Progress") {
      return { phase: "pending", report: pending };
    }

    const stagingPath = stagedDmgPath(dmgPath, status.id);
    let stagedReportWritten = false;
    try {
      await rm(stagingPath, { force: true });
      await copyFile(dmgPath, stagingPath);
      await finalizeAcceptedMacArtifacts({ appPath, dmgPath: stagingPath }, run, finalizeOptions);
      const finalizedArtifact = {
        path: path.basename(dmgPath),
        stagingPath: path.basename(stagingPath),
        ...await artifactIdentity(stagingPath),
      };
      const staged = {
        schemaVersion: 3,
        ...pickReleaseIdentity(pending),
        startedAt: pending.startedAt,
        developerIdVerified: true,
        gatekeeperVerified: true,
        acceptedAt: now().toISOString(),
        notarization: {
          dmg: { ...pending.notarization.dmg, status: "Accepted" },
        },
        finalizedArtifact,
      };
      await writeJsonAtomic(reportPath, staged);
      stagedReportWritten = true;
      return await completeStagedFinalization({
        dmgPath, reportPath, staged, now, afterArtifactReplace,
      });
    } finally {
      if (!stagedReportWritten) await rm(stagingPath, { force: true });
    }
  });
}

async function completeStagedFinalization({
  dmgPath,
  reportPath,
  staged,
  now,
  afterArtifactReplace,
}) {
  const expectedOriginal = staged.notarization.dmg;
  const expectedFinal = staged.finalizedArtifact;
  const actual = await artifactIdentity(dmgPath);
  if (sameArtifact(actual, expectedFinal)) {
    // The atomic artifact replacement completed before an interrupted report update.
  } else if (sameArtifact(actual, expectedOriginal)) {
    const stagingPath = path.join(path.dirname(dmgPath), expectedFinal.stagingPath);
    const staging = await artifactIdentity(stagingPath);
    if (!sameArtifact(staging, expectedFinal)) {
      throw new Error("Staged notarized DMG bytes differ from the recorded finalization evidence.");
    }
    await rename(stagingPath, dmgPath);
    await afterArtifactReplace();
  } else {
    throw new Error("DMG bytes differ from both submitted and finalized notarization evidence.");
  }

  const completed = {
    schemaVersion: 1,
    ...pickReleaseIdentity(staged),
    startedAt: staged.startedAt,
    developerIdVerified: true,
    gatekeeperVerified: true,
    completedAt: now().toISOString(),
    notarization: {
      dmg: { id: staged.notarization.dmg.id, status: "Accepted", stapled: true },
    },
  };
  await writeJsonAtomic(reportPath, completed);
  await rm(path.join(path.dirname(dmgPath), expectedFinal.stagingPath), { force: true });
  return { phase: "complete", report: completed };
}

function validateReleaseIdentity(identity) {
  if (!hasExactFields(identity, RELEASE_IDENTITY_FIELDS)
    || typeof identity.version !== "string" || identity.version.length === 0
    || !/^[0-9a-f]{40}$/u.test(identity.workbenchCommit ?? "")
    || identity.platform !== "darwin" || identity.architecture !== "arm64"
    || !/^[0-9a-f]{64}$/u.test(identity.runtimeLockDigest ?? "")
    || !/^[A-Z0-9]{10}$/u.test(identity.teamId ?? "")
    || !identity.applicationIdentity?.startsWith("Developer ID Application: ")) {
    throw new Error("macOS release identity is invalid.");
  }
}

function validatePendingReport(report) {
  if (!hasExactFields(report, [
    "schemaVersion",
    ...RELEASE_IDENTITY_FIELDS,
    "startedAt",
    "developerIdVerified",
    "gatekeeperVerified",
    "submittedAt",
    "notarization",
  ]) || report.schemaVersion !== 2
    || report.developerIdVerified !== true || report.gatekeeperVerified !== false
    || !validIsoDate(report.startedAt) || !validIsoDate(report.submittedAt)
    || !hasExactFields(report.notarization, ["dmg"])
    || !validPendingDmg(report.notarization?.dmg)) {
    throw new Error("Pending macOS notarization evidence is invalid.");
  }
  validateReleaseIdentity(pickReleaseIdentity(report));
  return report;
}

function validPendingDmg(dmg) {
  return hasExactFields(dmg, ["path", "length", "sha256", "id", "status", "stapled"])
    && typeof dmg.path === "string" && path.basename(dmg.path) === dmg.path
    && Number.isSafeInteger(dmg.length) && dmg.length > 0
    && /^[0-9a-f]{64}$/u.test(dmg.sha256 ?? "")
    && typeof dmg.id === "string" && dmg.id.length > 0
    && ["In Progress", "Accepted"].includes(dmg.status)
    && dmg.stapled === false;
}

function validateStagedReport(report) {
  if (!hasExactFields(report, [
    "schemaVersion",
    ...RELEASE_IDENTITY_FIELDS,
    "startedAt",
    "developerIdVerified",
    "gatekeeperVerified",
    "acceptedAt",
    "notarization",
    "finalizedArtifact",
  ]) || report.schemaVersion !== 3
    || report.developerIdVerified !== true || report.gatekeeperVerified !== true
    || !validIsoDate(report.startedAt) || !validIsoDate(report.acceptedAt)
    || !hasExactFields(report.notarization, ["dmg"])
    || !validPendingDmg(report.notarization?.dmg)
    || report.notarization.dmg.status !== "Accepted"
    || !hasExactFields(report.finalizedArtifact, [
      "path", "stagingPath", "length", "sha256",
    ])) {
    throw new Error("Staged macOS notarization evidence is invalid.");
  }
  const finalized = report.finalizedArtifact;
  if (typeof finalized.path !== "string" || path.basename(finalized.path) !== finalized.path
    || typeof finalized.stagingPath !== "string"
    || path.basename(finalized.stagingPath) !== finalized.stagingPath
    || !Number.isSafeInteger(finalized.length) || finalized.length <= 0
    || !/^[0-9a-f]{64}$/u.test(finalized.sha256 ?? "")) {
    throw new Error("Staged macOS DMG finalization evidence is invalid.");
  }
  validateReleaseIdentity(pickReleaseIdentity(report));
  return report;
}

function validateCompletedReport(report) {
  if (!hasExactFields(report, [
    "schemaVersion",
    ...RELEASE_IDENTITY_FIELDS,
    "startedAt",
    "developerIdVerified",
    "gatekeeperVerified",
    "completedAt",
    "notarization",
  ]) || report.schemaVersion !== 1
    || report.developerIdVerified !== true || report.gatekeeperVerified !== true
    || !validIsoDate(report.startedAt) || !validIsoDate(report.completedAt)
    || !hasExactFields(report.notarization, ["dmg"])
    || !hasExactFields(report.notarization?.dmg, ["id", "status", "stapled"])
    || typeof report.notarization.dmg.id !== "string"
    || report.notarization.dmg.id.length === 0
    || report.notarization.dmg.status !== "Accepted"
    || report.notarization.dmg.stapled !== true) {
    throw new Error("Completed macOS notarization evidence is invalid.");
  }
  validateReleaseIdentity(pickReleaseIdentity(report));
}

function assertReportIdentity(report, identity) {
  if (RELEASE_IDENTITY_FIELDS.some((field) => report[field] !== identity[field])) {
    throw new Error("macOS notarization evidence belongs to a different release identity.");
  }
}

function assertDmgIdentity(expected, dmgPath, actual) {
  if (expected.path !== path.basename(dmgPath) || !sameArtifact(expected, actual)) {
    throw new Error("DMG bytes differ from the submitted macOS notarization evidence.");
  }
}

function sameArtifact(left, right) {
  return left.length === right.length && left.sha256 === right.sha256;
}

function pickReleaseIdentity(value) {
  return Object.fromEntries(RELEASE_IDENTITY_FIELDS.map((field) => [field, value[field]]));
}

function stagedDmgPath(dmgPath, submissionId) {
  const safeSubmissionId = submissionId.replace(/[^a-zA-Z0-9._-]/gu, "_");
  return `${dmgPath}.${safeSubmissionId}.notarized.dmg`;
}

async function artifactIdentity(filePath) {
  const metadata = await stat(filePath);
  if (!metadata.isFile() || metadata.size <= 0) {
    throw new Error(`macOS notarization artifact is not a non-empty file: ${filePath}.`);
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return { length: metadata.size, sha256: hash.digest("hex") };
}

async function withReleaseOperationLock(reportPath, operationName, operation) {
  const lockPath = `${reportPath}.${operationName}.lock`;
  let lock;
  try {
    lock = await open(lockPath, "wx");
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(`Another macOS notarization ${operationName} is already in progress.`);
    }
    throw error;
  }
  try {
    await lock.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`);
    return await operation();
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

async function readReportIfPresent(reportPath) {
  try {
    return JSON.parse(await readFile(reportPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (error instanceof SyntaxError) {
      throw new Error(`macOS notarization evidence is not valid JSON: ${reportPath}.`);
    }
    throw error;
  }
}

async function readRequiredReport(reportPath) {
  const report = await readReportIfPresent(reportPath);
  if (!report) throw new Error(`macOS notarization evidence is missing: ${reportPath}.`);
  return report;
}

async function writeJsonAtomic(reportPath, value) {
  const temporary = `${reportPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    await rename(temporary, reportPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

function validIsoDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
