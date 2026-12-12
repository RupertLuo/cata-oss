import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  finalizeMacosDesktopNotarization,
  readReusableMacosDesktopNotarization,
  submitMacosDesktopNotarization,
} from "./macos-desktop-notarization.mjs";

const TEAM_ID = "ABCDEFGHIJ";
const IDENTITY = "Developer ID Application: Example Company (ABCDEFGHIJ)";
const RELEASE_IDENTITY = Object.freeze({
  version: "9.9.9",
  workbenchCommit: "a".repeat(40),
  platform: "darwin",
  architecture: "arm64",
  runtimeLockDigest: "b".repeat(64),
  teamId: TEAM_ID,
  applicationIdentity: IDENTITY,
});

test("submits exact Developer ID artifacts once and persists pending evidence", async () => {
  const fixture = await releaseFixture();
  const calls = [];
  try {
    const result = await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner(calls), { now: () => new Date("2026-08-17T01:05:00.000Z") });

    assert.equal(result.phase, "submitted");
    assert.equal(result.reused, false);
    assert.equal(result.report.schemaVersion, 2);
    assert.equal(result.report.gatekeeperVerified, false);
    assert.deepEqual(result.report.notarization.dmg, {
      path: "Cata-9.9.9-arm64.dmg",
      length: 16,
      sha256: "034369ccb778a9384d5e589eb7fa3cb1cf093cbaae5c902b70d7fa18ed910e56",
      id: "desktop-submission",
      status: "In Progress",
      stapled: false,
    });
    const submit = calls.find(([, args]) => args[0] === "notarytool" && args[1] === "submit");
    assert.ok(submit);
    assert.equal(submit[1].includes("--wait"), false);
    assert.equal(calls.filter(([, args]) => args[0] === "notarytool").length, 1);
    assert.equal(calls.filter(([, args]) => args[0] === "stapler").length, 0);
    assert.deepEqual(
      JSON.parse(await readFile(fixture.reportPath, "utf8")),
      result.report,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("reuses matching pending evidence without another Apple submission", async () => {
  const fixture = await releaseFixture();
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([]));
    const calls = [];
    const result = await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner(calls));
    assert.equal(result.reused, true);
    assert.equal(calls.some(([, args]) => args[0] === "notarytool"), false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("preflights stable pending evidence without a new build start time", async () => {
  const fixture = await releaseFixture();
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
      startedAt: "2026-08-17T01:00:00.000Z",
    }, notarizationRunner([]));

    const result = await readReusableMacosDesktopNotarization({
      dmgPath: fixture.dmgPath,
      reportPath: fixture.reportPath,
      identity: RELEASE_IDENTITY,
    });
    assert.equal(result.reused, true);
    assert.equal(result.report.startedAt, "2026-08-17T01:00:00.000Z");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("serializes concurrent submissions before contacting Apple", async () => {
  const fixture = await releaseFixture();
  let releaseSubmit;
  let submitStarted;
  const submitStartedPromise = new Promise((resolve) => { submitStarted = resolve; });
  const submitGate = new Promise((resolve) => { releaseSubmit = resolve; });
  const calls = [];
  const runner = async (command, args) => {
    if (args[0] === "notarytool" && args[1] === "submit") {
      calls.push([command, args]);
      submitStarted();
      await submitGate;
      return {
        stdout: JSON.stringify({ id: "desktop-submission", path: fixture.dmgPath }),
        stderr: "",
      };
    }
    return notarizationRunner([])(command, args);
  };
  try {
    const first = submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, runner);
    await submitStartedPromise;
    await assert.rejects(submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, runner), /submission is already in progress/u);
    releaseSubmit();
    await first;
    assert.equal(calls.length, 1);
  } finally {
    releaseSubmit();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("queries a pending submission once without changing evidence or artifact bytes", async () => {
  const fixture = await releaseFixture();
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([]));
    const reportBefore = await readFile(fixture.reportPath);
    const dmgBefore = await readFile(fixture.dmgPath);
    const calls = [];
    const result = await finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner(calls, { infoStatus: "In Progress" }));

    assert.equal(result.phase, "pending");
    assert.deepEqual(await readFile(fixture.reportPath), reportBefore);
    assert.deepEqual(await readFile(fixture.dmgPath), dmgBefore);
    assert.equal(calls.filter(([, args]) => args[0] === "notarytool" && args[1] === "info").length, 1);
    assert.equal(calls.some(([, args]) => args[0] === "stapler"), false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("refuses to finalize changed DMG bytes before querying Apple", async () => {
  const fixture = await releaseFixture();
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([]));
    await writeFile(fixture.dmgPath, "changed-dmg-bytes");
    const calls = [];
    await assert.rejects(finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner(calls, { infoStatus: "Accepted" })), /DMG bytes differ/u);
    assert.equal(calls.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("staples accepted exact bytes and atomically replaces pending evidence", async () => {
  const fixture = await releaseFixture();
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([]));
    const calls = [];
    const result = await finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner(calls, { infoStatus: "Accepted" }), {
      now: () => new Date("2026-08-17T02:00:00.000Z"),
    });

    assert.equal(result.phase, "complete");
    assert.equal(result.report.schemaVersion, 1);
    assert.equal(result.report.gatekeeperVerified, true);
    assert.equal(result.report.completedAt, "2026-08-17T02:00:00.000Z");
    assert.deepEqual(result.report.notarization.dmg, {
      id: "desktop-submission",
      status: "Accepted",
      stapled: true,
    });
    assert.equal(calls.filter(([, args]) => args[0] === "notarytool" && args[1] === "info").length, 1);
    assert.equal(calls.filter(([, args]) => args[0] === "notarytool" && args[1] === "submit").length, 0);
    assert.equal(calls.some(([, args]) => args[0] === "stapler" && args[1] === "staple"), true);
    assert.deepEqual(JSON.parse(await readFile(fixture.reportPath, "utf8")), result.report);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("keeps submitted bytes retryable when validation fails after stapling a copy", async () => {
  const fixture = await releaseFixture();
  const original = await readFile(fixture.dmgPath);
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([]));
    const failingRunner = async (command, args) => {
      if (args[0] === "stapler" && args[1] === "staple") {
        await appendFile(args[2], "-stapled");
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "stapler" && args[1] === "validate" && args[2].endsWith(".dmg")) {
        throw new Error("injected validation failure");
      }
      return notarizationRunner([], { infoStatus: "Accepted" })(command, args);
    };
    await assert.rejects(finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, failingRunner), /injected validation failure/u);
    assert.deepEqual(await readFile(fixture.dmgPath), original);
    assert.equal(JSON.parse(await readFile(fixture.reportPath)).schemaVersion, 2);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("recovers after artifact replacement interrupts the completed report write", async () => {
  const fixture = await releaseFixture();
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([]));
    const calls = [];
    const mutatingRunner = async (command, args) => {
      calls.push([command, args]);
      if (args[0] === "stapler" && args[1] === "staple") {
        await appendFile(args[2], "-stapled");
        return { stdout: "", stderr: "" };
      }
      return notarizationRunner([], { infoStatus: "Accepted" })(command, args);
    };
    await assert.rejects(finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, mutatingRunner, {
      afterArtifactReplace: async () => { throw new Error("injected interruption"); },
    }), /injected interruption/u);
    assert.equal(JSON.parse(await readFile(fixture.reportPath)).schemaVersion, 3);
    assert.match(await readFile(fixture.dmgPath, "utf8"), /-stapled$/u);

    const retryCalls = [];
    const result = await finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner(retryCalls, { infoStatus: "Accepted" }));
    assert.equal(result.phase, "complete");
    assert.equal(result.report.schemaVersion, 1);
    assert.equal(retryCalls.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("serializes the complete finalization and recovery state machine", async () => {
  const fixture = await releaseFixture();
  let releaseInfo;
  let infoStarted;
  const infoStartedPromise = new Promise((resolve) => { infoStarted = resolve; });
  const infoGate = new Promise((resolve) => { releaseInfo = resolve; });
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([]));
    const blockingRunner = async (command, args) => {
      if (args[0] === "notarytool" && args[1] === "info") {
        infoStarted();
        await infoGate;
      }
      return notarizationRunner([], { infoStatus: "Accepted" })(command, args);
    };
    const first = finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, blockingRunner);
    await infoStartedPromise;
    await assert.rejects(finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([], { infoStatus: "Accepted" })), /finalization is already in progress/u);
    releaseInfo();
    assert.equal((await first).phase, "complete");
  } finally {
    releaseInfo?.();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fails closed for rejected Apple status and cross-release evidence", async () => {
  const fixture = await releaseFixture();
  try {
    await submitMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([]));
    await assert.rejects(finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([], { infoStatus: "Rejected" })), /status Rejected.*desktop-submission/su);

    const differentIdentity = { ...RELEASE_IDENTITY, workbenchCommit: "c".repeat(40) };
    await assert.rejects(finalizeMacosDesktopNotarization({
      ...fixture,
      identity: differentIdentity,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([])), /different release identity/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fails closed for missing or malformed pending evidence", async () => {
  const fixture = await releaseFixture();
  try {
    await assert.rejects(finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([])), /evidence is missing/u);

    await writeFile(fixture.reportPath, "{not-json");
    await assert.rejects(finalizeMacosDesktopNotarization({
      ...fixture,
      identity: RELEASE_IDENTITY,
      credentials: { keychainProfile: "catalyst-notary" },
    }, notarizationRunner([])), /not valid JSON/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

async function releaseFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-macos-notary-"));
  const appPath = path.join(root, "Cata.app");
  const dmgPath = path.join(root, "Cata-9.9.9-arm64.dmg");
  const reportPath = path.join(root, "macos-signing-notarization-report.json");
  await writeFile(appPath, "signed-app");
  await writeFile(dmgPath, "signed-dmg-bytes");
  return { root, appPath, dmgPath, reportPath };
}

function notarizationRunner(calls, { infoStatus = "In Progress" } = {}) {
  return async (command, args) => {
    calls.push([command, args]);
    if (args[0] === "-d") {
      return {
        stdout: "",
        stderr: [
          `Authority=${IDENTITY}`,
          "Timestamp=Aug 17, 2026 at 01:00:00",
          `TeamIdentifier=${TEAM_ID}`,
          "flags=0x10000(runtime) hashes=13+7 location=embedded",
          "",
        ].join("\n"),
      };
    }
    if (args[0] === "notarytool" && args[1] === "submit") {
      return {
        stdout: JSON.stringify({
          id: "desktop-submission",
          path: "/tmp/Catalyst-Preview.dmg",
          message: "Successfully uploaded file",
        }),
        stderr: "",
      };
    }
    if (args[0] === "notarytool" && args[1] === "info") {
      return {
        stdout: JSON.stringify({ id: "desktop-submission", status: infoStatus }),
        stderr: "",
      };
    }
    return { stdout: "", stderr: "" };
  };
}
