import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateProjectTestResults,
  normalizeSuiteResult,
  parseExecutionCounts,
} from "./result.mjs";

const suite = {
  id: "synthetic-suite",
  owner: "test-infrastructure",
  adapter: "node-test",
  resultPolicy: { failureStatus: "failed-product", allowSkip: false },
};
const context = {
  snapshot: { head: "925e4f3", dirty: true, fingerprint: "c".repeat(64) },
  catalog: { revision: "006-b-v1", digest: "a".repeat(64) },
  platform: "darwin",
  architecture: "arm64",
  features: ["default"],
};
const invocation = { command: "node", args: ["--test", "fixture.test.mjs"], cwd: "." };

function result(execution) {
  return normalizeSuiteResult({
    suite,
    context,
    invocation,
    execution: { durationMs: 12, logRef: "target/test-results/synthetic.log", ...execution },
  });
}

function tap({ passed = 0, skipped = [] }) {
  return [
    "TAP version 13",
    ...skipped.flatMap((name, index) => [
      `# Subtest: ${name}`,
      `ok ${index + 1} - ${name} # SKIP`,
    ]),
    `1..${passed + skipped.length}`,
    `# tests ${passed + skipped.length}`,
    `# pass ${passed}`,
    "# fail 0",
    `# skipped ${skipped.length}`,
  ].join("\n");
}

test("normalizes collected counts while keeping raw execution separate from classification", () => {
  const normalized = result({
    exitCode: 1,
    signal: null,
    counts: { collected: 3, passed: 2, failed: 1, skipped: 0 },
    stdout: "secret output must not enter the ledger",
  });

  assert.deepEqual(normalized.rawExecution, { exitCode: 1, signal: null, timedOut: false });
  assert.equal(normalized.classification.status, "failed-product");
  assert.deepEqual(normalized.counts, { collected: 3, passed: 2, failed: 1, skipped: 0 });
  assert.equal(JSON.stringify(normalized).includes("secret output"), false);
  assert.equal(normalized.snapshot.dirty, true);
  assert.equal(normalized.snapshot.fingerprint, "c".repeat(64));
  assert.equal(normalized.architecture, "arm64");
  assert.equal(normalized.invocation.cwd, ".");
});

test("parser failure and an unapproved skip are infrastructure failures", () => {
  const secret = "/Users/customer/private/result-secret";
  const parserFailure = result({ exitCode: 0, signal: null, stdout: secret });
  assert.deepEqual(parserFailure.classification, {
    status: "failed-test",
    reason: "result-parser-error",
  });
  assert.equal(parserFailure.counts, null);
  assert.equal(JSON.stringify(parserFailure).includes(secret), false);
  assert.deepEqual(
    result({
      exitCode: 0,
      signal: null,
      counts: { collected: 0, passed: 0, failed: 0, skipped: 0 },
    }).classification,
    { status: "failed-test", reason: "zero-collected-tests" },
  );
  assert.deepEqual(
    result({
      exitCode: 0,
      signal: null,
      counts: { collected: 2, passed: 1, failed: 0, skipped: 1 },
    }).classification,
    { status: "failed-test", reason: "unapproved-test-skip" },
  );
});

test("normalizes approved skips and environment blockers as distinct non-passing states", () => {
  const approvedSkip = normalizeSuiteResult({
    suite: { ...suite, resultPolicy: { ...suite.resultPolicy, allowSkip: true } },
    context,
    invocation,
    execution: {
      exitCode: 0,
      signal: null,
      durationMs: 1,
      counts: { collected: 2, passed: 1, failed: 0, skipped: 1 },
      logRef: "target/test-results/approved-skip.log",
    },
  });
  const environment = result({
    exitCode: null,
    signal: null,
    error: true,
    errorKind: "environment",
    reason: "command-not-found",
  });
  assert.deepEqual(approvedSkip.classification, {
    status: "skipped-approved",
    reason: "approved-test-skip",
  });
  assert.deepEqual(environment.classification, {
    status: "blocked-environment",
    reason: "command-not-found",
  });
  const failedAndSkipped = normalizeSuiteResult({
    suite: { ...suite, resultPolicy: { ...suite.resultPolicy, allowSkip: true } },
    context,
    invocation,
    execution: {
      exitCode: 1,
      signal: null,
      durationMs: 1,
      counts: { collected: 2, passed: 0, failed: 1, skipped: 1 },
      logRef: "target/test-results/failed-and-skipped.log",
    },
  });
  assert.deepEqual(failedAndSkipped.classification, {
    status: "failed-product",
    reason: "test-failure",
  });
});

test("passes only an exact target-qualified Node skip set", () => {
  const expected = ["POSIX permission contract", "symlink contract"];
  const targetSuite = {
    ...suite,
    qualification: {
      targets: ["darwin-arm64", "win32-x64"],
      features: ["default"],
      tools: ["node"],
      capabilities: [],
      external: [],
      targetSkips: [{ target: "win32-x64", testNames: expected }],
    },
  };
  const windowsContext = { ...context, platform: "win32", architecture: "x64" };
  const normalize = (skipped, overrides = {}) => normalizeSuiteResult({
    suite: targetSuite,
    context: windowsContext,
    invocation,
    execution: {
      exitCode: 0,
      signal: null,
      durationMs: 1,
      stdout: tap({ passed: 1, skipped }),
      logRef: "target/test-results/target-skip.log",
      ...overrides,
    },
  });

  assert.deepEqual(normalize([...expected].reverse()).classification, {
    status: "passed",
    reason: "all-target-qualified-tests-passed",
  });
  assert.deepEqual(normalize([expected[0]]).classification, {
    status: "failed-test",
    reason: "platform-skip-mismatch",
  });
  assert.deepEqual(normalize([...expected, "dynamic environment skip"]).classification, {
    status: "failed-test",
    reason: "platform-skip-mismatch",
  });
  assert.deepEqual(normalize(expected, {
    exitCode: 1,
    stdout: tap({ skipped: expected }),
  }).classification, {
    status: "failed-product",
    reason: "test-failure",
  });

  const darwin = normalizeSuiteResult({
    suite: targetSuite,
    context,
    invocation,
    execution: {
      exitCode: 0,
      signal: null,
      durationMs: 1,
      stdout: tap({ passed: 1, skipped: [expected[0]] }),
      logRef: "target/test-results/darwin-skip.log",
    },
  });
  assert.deepEqual(darwin.classification, {
    status: "failed-test",
    reason: "unapproved-test-skip",
  });
});

test("fails closed when TAP skip names are missing or ambiguous", () => {
  const targetSuite = {
    ...suite,
    qualification: {
      targets: ["win32-x64"],
      features: ["default"],
      tools: ["node"],
      capabilities: [],
      external: [],
      targetSkips: [{ target: "win32-x64", testNames: ["expected"] }],
    },
  };
  for (const stdout of [
    ["# tests 1", "# pass 0", "# fail 0", "# skipped 1"].join("\n"),
    tap({ skipped: ["duplicate", "duplicate"] }),
  ]) {
    const normalized = normalizeSuiteResult({
      suite: targetSuite,
      context: { ...context, platform: "win32", architecture: "x64" },
      invocation,
      execution: {
        exitCode: 0,
        signal: null,
        durationMs: 1,
        stdout,
        logRef: "target/test-results/ambiguous-skip.log",
      },
    });
    assert.deepEqual(normalized.classification, {
      status: "failed-test",
      reason: "result-parser-error",
    });
  }
});

test("timeout and signal reasons remain visible without inventing collected counts", () => {
  const timeout = result({ exitCode: null, signal: "SIGTERM", timedOut: true });
  const signal = result({ exitCode: null, signal: "SIGABRT" });
  assert.deepEqual(timeout.classification, { status: "failed-test", reason: "timeout" });
  assert.equal(timeout.rawExecution.signal, "SIGTERM");
  assert.deepEqual(signal.classification, { status: "failed-test", reason: "signal:SIGABRT" });
  assert.equal(signal.counts, null);
});

test("parses adapter output only when actual collection totals are present", () => {
  assert.deepEqual(parseExecutionCounts("node-test", [
    "# tests 2",
    "# pass 2",
    "# fail 0",
    "# skipped 0",
  ].join("\n")), { collected: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(parseExecutionCounts("vitest", JSON.stringify({
    numTotalTests: 4,
    numPassedTests: 3,
    numFailedTests: 1,
    numPendingTests: 0,
  })), { collected: 4, passed: 3, failed: 1, skipped: 0 });
  assert.deepEqual(parseExecutionCounts("vitest", `${JSON.stringify({
    numTotalTests: 4,
    numPassedTests: 4,
    numFailedTests: 0,
    numPendingTests: 0,
  })}\nnon-JSON stderr diagnostic`), { collected: 4, passed: 4, failed: 0, skipped: 0 });
  assert.deepEqual(parseExecutionCounts(
    "cargo-test",
    "test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out",
  ), { collected: 4, passed: 3, failed: 0, skipped: 1 });
  assert.throws(() => parseExecutionCounts("cargo-test", "Finished test profile"), /unavailable/u);
});

test("aggregation preserves every failure even when a later suite passes", () => {
  const failed = result({
    exitCode: 1,
    signal: null,
    counts: { collected: 1, passed: 0, failed: 1, skipped: 0 },
  });
  const passed = result({
    exitCode: 0,
    signal: null,
    counts: { collected: 1, passed: 1, failed: 0, skipped: 0 },
  });
  const aggregate = aggregateProjectTestResults([failed, passed]);
  assert.equal(aggregate.status, "failed");
  assert.equal(aggregate.exitCode, 1);
  assert.equal(aggregate.countsByStatus["failed-product"], 1);
  assert.equal(aggregate.countsByStatus.passed, 1);
});

test("rejects absolute evidence paths", () => {
  assert.throws(() => normalizeSuiteResult({
    suite,
    context,
    invocation,
    execution: {
      exitCode: 0,
      signal: null,
      durationMs: 1,
      counts: { collected: 1, passed: 1, failed: 0, skipped: 0 },
      logRef: "/tmp/leak.log",
    },
  }), /repository-relative/u);
});

test("rejects unsafe architecture and attempt evidence before normalization", () => {
  const execution = {
    exitCode: 0,
    signal: null,
    durationMs: 1,
    counts: { collected: 1, passed: 1, failed: 0, skipped: 0 },
    logRef: "target/test-results/synthetic.log",
  };
  assert.throws(() => normalizeSuiteResult({
    suite,
    context: { ...context, architecture: "arm64 secret" },
    invocation,
    execution,
  }), /architecture/u);
  assert.throws(() => normalizeSuiteResult({
    suite,
    context,
    invocation,
    execution,
    attempt: 0,
  }), /positive integer/u);
  assert.throws(() => normalizeSuiteResult({
    suite,
    context: { ...context, snapshot: { ...context.snapshot, fingerprint: "not-a-digest" } },
    invocation,
    execution,
  }), /fingerprint/u);
});

test("permits a null log only when preflight classified a suite without execution", () => {
  const notQualified = normalizeSuiteResult({
    suite,
    context,
    invocation,
    execution: {
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: 0,
      classification: { status: "not-qualified", reason: "unsupported-platform" },
      logRef: null,
    },
  });
  assert.equal(notQualified.logRef, null);
  assert.equal(notQualified.classification.status, "not-qualified");
  assert.throws(() => result({
    exitCode: 0,
    signal: null,
    counts: { collected: 1, passed: 1, failed: 0, skipped: 0 },
    logRef: null,
  }), /repository-relative/u);
});

test("rejects forged executor pass and skip classifications that bypass collected evidence", () => {
  for (const status of ["passed", "skipped-approved"]) {
    const forged = normalizeSuiteResult({
      suite,
      context,
      invocation,
      execution: {
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: 0,
        classification: { status, reason: "forged-result" },
        logRef: null,
      },
    });
    assert.deepEqual(forged.classification, {
      status: "failed-test",
      reason: "invalid-executor-classification",
    });
  }
  const forgedPreflight = normalizeSuiteResult({
    suite,
    context,
    invocation,
    execution: {
      exitCode: 0,
      signal: null,
      durationMs: 1,
      classification: { status: "not-qualified", reason: "forged-preflight" },
      logRef: "target/test-results/forged-preflight.log",
    },
  });
  assert.deepEqual(forgedPreflight.classification, {
    status: "failed-test",
    reason: "invalid-executor-classification",
  });
});
