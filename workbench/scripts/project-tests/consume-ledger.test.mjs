import assert from "node:assert/strict";
import test from "node:test";

import { catalogDigest, loadCatalog } from "./catalog.mjs";
import {
  consumeProjectTestLedger,
  main,
  parseConsumerArgs,
} from "./consume-ledger.mjs";
import { normalizeSuiteResult } from "./result.mjs";
import { selectSuites } from "./selector.mjs";

const catalog = await loadCatalog();
const head = "1".repeat(40);
const snapshot = { head, dirty: false, fingerprint: "2".repeat(64) };
const catalogEvidence = { revision: catalog.revision, digest: catalogDigest(catalog) };
const options = {
  help: false,
  ledgerPath: "target/test-results/source-complete.json",
  expectedHead: head,
  expectedPlatform: "darwin",
  expectedArchitecture: "arm64",
  attempt: 1,
};

function outputFor(adapter) {
  if (adapter === "node-test") {
    return ["# tests 1", "# pass 1", "# fail 0", "# skipped 0"].join("\n");
  }
  if (adapter === "vitest") {
    return JSON.stringify({
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      numPendingTests: 0,
    });
  }
  return "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out";
}

function fixture() {
  const plan = selectSuites(catalog, { profile: "source-complete" });
  const logs = new Map();
  const results = plan.suites.map((planned) => {
    const suite = catalog.suitesById.get(planned.id);
    const logRef = `target/test-results/${head.slice(0, 12)}/${catalog.revision}-${catalogEvidence.digest.slice(0, 12)}/${planned.id}-attempt-1.log`;
    const stdout = outputFor(suite.adapter);
    logs.set(logRef, stdout);
    return normalizeSuiteResult({
      suite,
      context: {
        snapshot,
        catalog: catalogEvidence,
        platform: "darwin",
        architecture: "arm64",
        features: ["default"],
      },
      invocation: planned.command,
      attempt: 1,
      execution: {
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 1,
        stdout,
        logRef,
      },
    });
  });
  return {
    ledger: {
      schemaVersion: 1,
      profile: "source-complete",
      snapshot,
      catalog: catalogEvidence,
      platform: "darwin",
      architecture: "arm64",
      features: ["default"],
      results,
    },
    logs,
  };
}

async function consume(ledger, logs) {
  return consumeProjectTestLedger({
    ledger,
    catalog,
    options,
    currentSnapshot: snapshot,
    readLog: async (logRef) => {
      if (!logs.has(logRef)) throw new Error("missing log");
      return logs.get(logRef);
    },
  });
}

test("consumer accepts only a reproducible complete passing ledger", async () => {
  const { ledger, logs } = fixture();
  const result = await consume(ledger, logs);
  assert.deepEqual(result, {
    schemaVersion: 1,
    status: "passed",
    head,
    target: "darwin-arm64",
    requiredSuites: catalog.suites.filter(({ sourceComplete }) => sourceComplete).length,
    attempt: 1,
  });
});

test("consumer rejects snapshot, catalog, target, suite-set, and attempt drift", async () => {
  const mutations = [
    (ledger) => ({ ...ledger, snapshot: { ...ledger.snapshot, dirty: true } }),
    (ledger) => ({ ...ledger, catalog: { ...ledger.catalog, digest: "3".repeat(64) } }),
    (ledger) => ({ ...ledger, architecture: "x64" }),
    (ledger) => ({ ...ledger, results: ledger.results.slice(1) }),
    (ledger) => ({ ...ledger, results: [...ledger.results, ledger.results[0]] }),
    (ledger) => ({
      ...ledger,
      results: ledger.results.map((result, index) => index === 0
        ? { ...result, attempt: 2 }
        : result),
    }),
  ];
  for (const mutate of mutations) {
    const { ledger, logs } = fixture();
    await assert.rejects(consume(mutate(ledger), logs));
  }
});

test("consumer rejects forged classifications, invocation drift, and changed raw logs", async () => {
  for (const mutation of ["classification", "invocation", "log-ref", "log"]) {
    const { ledger, logs } = fixture();
    if (mutation === "classification") {
      ledger.results[0] = {
        ...ledger.results[0],
        classification: { status: "passed", reason: "forged-pass" },
      };
    } else if (mutation === "invocation") {
      ledger.results[0] = {
        ...ledger.results[0],
        invocation: { ...ledger.results[0].invocation, args: ["unexpected"] },
      };
    } else if (mutation === "log-ref") {
      ledger.results[0] = {
        ...ledger.results[0],
        logRef: ledger.results[1].logRef,
      };
    } else {
      logs.set(ledger.results[0].logRef, "invalid raw output");
    }
    await assert.rejects(consume(ledger, logs));
  }
});

test("consumer CLI requires an exact ledger and emits only a stable failure code", async () => {
  assert.deepEqual(parseConsumerArgs([
    "--ledger", options.ledgerPath,
    "--expected-head", head,
    "--expected-platform", "darwin",
    "--expected-architecture", "arm64",
    "--attempt", "1",
  ]), options);
  assert.throws(() => parseConsumerArgs([
    "--ledger", "../outside.json",
    "--expected-head", head,
    "--expected-platform", "darwin",
    "--expected-architecture", "arm64",
    "--attempt", "1",
  ]), /repository-relative/u);

  let error = "";
  const exitCode = await main([
    "--ledger", options.ledgerPath,
    "--expected-head", head,
    "--expected-platform", "darwin",
    "--expected-architecture", "arm64",
    "--attempt", "1",
  ], {
    loadCatalog: async () => catalog,
    readLedger: async () => "not-json",
    readSourceSnapshot: async () => snapshot,
    output: { write() {} },
    errorOutput: { write(value) { error += value; } },
  });
  assert.equal(exitCode, 1);
  assert.equal(error, "project source ledger error: project-source-ledger-invalid\n");

  error = "";
  const wrongTargetExit = await main([
    "--ledger", options.ledgerPath,
    "--expected-head", head,
    "--expected-platform", "darwin",
    "--expected-architecture", "arm64",
    "--attempt", "1",
  ], {
    runtimePlatform: "win32",
    runtimeArchitecture: "x64",
    output: { write() {} },
    errorOutput: { write(value) { error += value; } },
  });
  assert.equal(wrongTargetExit, 1);
  assert.equal(error, "project source ledger error: project-source-ledger-invalid\n");
});
