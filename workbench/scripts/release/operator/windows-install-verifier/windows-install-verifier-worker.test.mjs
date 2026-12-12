import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  processInstallRequest,
} from "./windows-install-verifier-worker.mjs";
import {
  installTicket as ticket,
  installWorkerFixture as fixture,
  writeInstallRequest as writeRequest,
} from "./windows-install-verifier-worker.fixture.mjs";

test("outside-workspace and digest mismatch fail before the verifier runs", async () => {
  for (const mutation of ["outside", "digest"]) {
    const { root, installerPath, policy, signing } = await fixture();
    let selectedPath = installerPath;
    let overrides = {};
    if (mutation === "outside") {
      selectedPath = path.join(root, "outside.exe");
      await writeFile(selectedPath, "signed-installer-fixture");
    } else {
      overrides = { installerSha256: "d".repeat(64) };
    }
    const requestPath = await writeRequest(policy, ticket(selectedPath, signing, overrides));
    let invoked = false;
    const result = await processInstallRequest({
      requestPath,
      policy,
      now: () => new Date("2026-08-07T14:05:00.000Z"),
      runVerifier: async () => { invoked = true; },
    });
    assert.equal(invoked, false);
    assert.equal(result.status, "failed");
    assert.equal(result.code, "CAT-INSTALL-TICKET-INVALID");
    assert.equal(result.phase, "request-validation");
    assert.doesNotMatch(JSON.stringify(result), /outside|\.exe|[A-Z]:\\/iu);
  }
});

test("a stale protected worker rejects a newer signed verifier contract", async () => {
  const { installerPath, policy, signing } = await fixture();
  const requestPath = await writeRequest(
    policy,
    ticket(installerPath, signing, { verifierVersion: "1.2.0" }),
  );
  let invoked = false;
  const result = await processInstallRequest({
    requestPath,
    policy,
    now: () => new Date("2026-08-07T14:05:00.000Z"),
    runVerifier: async () => { invoked = true; },
  });
  assert.equal(invoked, false);
  assert.equal(result.code, "CAT-INSTALL-VERIFIER-STALE");
  assert.equal(result.phase, "request-validation");
});

test("public success evidence is path-free and binds the signed installer identity", async () => {
  const { installerPath, policy, signing } = await fixture();
  const envelope = ticket(installerPath, signing);
  const requestPath = await writeRequest(policy, envelope);
  const result = await processInstallRequest({
    requestPath,
    policy,
    now: () => new Date("2026-08-07T14:05:00.000Z"),
    runVerifier: async () => ({ exitCode: 0, phase: "completed" }),
  });

  assert.deepEqual(result, {
    schemaVersion: 2,
    requestId: envelope.ticket.requestId,
    installerSha256: envelope.ticket.installerSha256,
    version: envelope.ticket.version,
    sourceCommit: envelope.ticket.sourceCommit,
    status: "success",
    code: "CAT-INSTALL-VERIFY-OK",
    phase: "completed",
    startedAt: "2026-08-07T14:05:00.000Z",
    completedAt: "2026-08-07T14:05:00.000Z",
  });
  assert.doesNotMatch(JSON.stringify(result), /installerPath|[A-Z]:\\/u);
});

test("oversized and duplicate requests are rejected without overwriting results", async () => {
  const { installerPath, policy, signing } = await fixture();
  const envelope = ticket(installerPath, signing);
  const oversized = await writeRequest(policy, envelope, "oversized.json");
  await writeFile(oversized, "x".repeat(65 * 1024));
  const oversizedResult = await processInstallRequest({
    requestPath: oversized,
    policy,
    now: () => new Date("2026-08-07T14:05:00.000Z"),
    runVerifier: async () => assert.fail("verifier must not run"),
  });
  assert.equal(oversizedResult.code, "CAT-INSTALL-TICKET-INVALID");
  assert.equal(oversizedResult.schemaVersion, 2);
  assert.equal(oversizedResult.installerSha256, null);
  assert.equal(oversizedResult.version, null);
  assert.equal(oversizedResult.sourceCommit, null);

  const duplicatePath = await writeRequest(policy, envelope, "duplicate.json");
  const resultPath = path.join(policy.resultRoot, `${envelope.ticket.requestId}.json`);
  await writeFile(resultPath, "preserve");
  await assert.rejects(() => processInstallRequest({
    requestPath: duplicatePath,
    policy,
    now: () => new Date("2026-08-07T14:05:00.000Z"),
    runVerifier: async () => assert.fail("verifier must not run"),
  }), /already exists/u);
  assert.equal(await readFile(resultPath, "utf8"), "preserve");
});
