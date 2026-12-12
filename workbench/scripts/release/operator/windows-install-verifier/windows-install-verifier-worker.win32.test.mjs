import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  processInstallRequest,
} from "./windows-install-verifier-worker.mjs";
import {
  installTicket,
  installWorkerFixture,
  writeInstallRequest,
} from "./windows-install-verifier-worker.fixture.mjs";

test("valid signed request invokes only the fixed protected verifier", {
  skip: process.platform !== "win32",
}, async () => {
  const { installerPath, policy, signing } = await installWorkerFixture();
  const requestPath = await writeInstallRequest(policy, installTicket(installerPath, signing));
  const calls = [];

  const result = await processInstallRequest({
    requestPath,
    policy,
    now: () => new Date("2026-08-07T14:05:00.000Z"),
    runVerifier: async (request) => {
      calls.push(request);
      return { exitCode: 0, phase: "completed" };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, policy.powershellPath);
  assert.equal(calls[0].arguments[0], "-NoProfile");
  assert.ok(calls[0].arguments.includes(policy.verifierPath));
  assert.ok(calls[0].arguments.includes(policy.runtimeVerifierPath));
  assert.equal(result.status, "success");
  assert.equal(result.code, "CAT-INSTALL-VERIFY-OK");
  assert.deepEqual(Object.keys(result), [
    "schemaVersion",
    "requestId",
    "status",
    "code",
    "phase",
    "startedAt",
    "completedAt",
  ]);
  const persisted = JSON.parse(await readFile(
    path.join(policy.resultRoot, `${result.requestId}.json`),
    "utf8",
  ));
  assert.deepEqual(persisted, result);
  assert.doesNotMatch(JSON.stringify(result), /Catalyst-Preview|_work|Program Files/iu);
});
