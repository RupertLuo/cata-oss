import path from "node:path";

export const PROJECT_TEST_STATUSES = Object.freeze([
  "passed",
  "failed-product",
  "failed-test",
  "blocked-environment",
  "not-qualified",
  "skipped-approved",
]);
export const PROJECT_TEST_ARCHITECTURES = Object.freeze([
  "arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc", "ppc64", "riscv64", "s390",
  "s390x", "x64",
]);

const STATUS_SET = new Set(PROJECT_TEST_STATUSES);
const NO_EXECUTION_STATUSES = new Set(["not-qualified", "blocked-environment", "failed-test"]);
const COUNT_KEYS = ["collected", "passed", "failed", "skipped"];
const SAFE_EVIDENCE_VALUE = /^[A-Za-z0-9][A-Za-z0-9:._+-]*$/u;
const ARCHITECTURES = new Set(PROJECT_TEST_ARCHITECTURES);
const PLATFORMS = new Set(["darwin", "linux", "win32"]);

function nonNegativeInteger(value, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer`);
  }
  return value;
}

function positiveInteger(value, field) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${field} must be a positive integer`);
  return value;
}

export function validateEvidenceContext(context) {
  if (!context || !PLATFORMS.has(context.platform)) {
    throw new Error("platform must be a supported safe identifier");
  }
  if (!Array.isArray(context.features)
      || !context.features.every((feature) => typeof feature === "string" && SAFE_EVIDENCE_VALUE.test(feature))) {
    throw new Error("features must contain safe identifiers");
  }
  if (!ARCHITECTURES.has(context.architecture)) {
    throw new Error("architecture must be a supported safe identifier");
  }
  if (!context.snapshot || !/^[a-f0-9]{7,64}$/u.test(context.snapshot.head)) {
    throw new Error("snapshot head must be a hexadecimal commit identifier");
  }
  if (!/^[a-f0-9]{64}$/u.test(context.snapshot.fingerprint)) {
    throw new Error("snapshot fingerprint must be a SHA-256 identifier");
  }
  if (!context.catalog || !/^[a-z0-9][a-z0-9.-]*$/u.test(context.catalog.revision)) {
    throw new Error("catalog revision must be a safe identifier");
  }
  if (!/^[a-f0-9]{64}$/u.test(context.catalog.digest)) {
    throw new Error("catalog digest must be a SHA-256 identifier");
  }
  positiveInteger(context.attempt ?? 1, "attempt");
  return context;
}

function normalizeCounts(counts) {
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) {
    throw new Error("actual collected test counts are unavailable");
  }
  const normalized = Object.fromEntries(
    COUNT_KEYS.map((key) => [key, nonNegativeInteger(counts[key], `counts.${key}`)]),
  );
  if (normalized.passed + normalized.failed + normalized.skipped !== normalized.collected) {
    throw new Error("test counts do not add up to collected");
  }
  return normalized;
}

function sumMatches(source, expression) {
  let total = 0;
  let matches = 0;
  for (const match of source.matchAll(expression)) {
    total += Number(match[1]);
    matches += 1;
  }
  return { total, matches };
}

function parseTap(source) {
  const summary = {};
  for (const [key, expression] of Object.entries({
    collected: /^# tests (\d+)$/gmu,
    passed: /^# pass (\d+)$/gmu,
    failed: /^# fail (\d+)$/gmu,
    skipped: /^# skipped (\d+)$/gmu,
  })) {
    const matches = [...source.matchAll(expression)];
    if (matches.length !== 1) throw new Error(`TAP ${key} count is unavailable or ambiguous`);
    summary[key] = Number(matches[0][1]);
  }
  const counts = normalizeCounts(summary);
  const skippedTestNames = [...source.matchAll(/^\s*ok \d+ - (.+?) # SKIP(?:\s.*)?$/gmu)]
    .map((match) => match[1]);
  if (skippedTestNames.length !== counts.skipped
      || new Set(skippedTestNames).size !== skippedTestNames.length) {
    throw new Error("TAP skipped test names are unavailable or ambiguous");
  }
  return { counts, skippedTestNames };
}

function parseVitest(source) {
  let value;
  try {
    const [report] = source.trimStart().split(/\r?\n/u, 1);
    value = JSON.parse(report);
  } catch {
    throw new Error("Vitest JSON result is invalid");
  }
  return normalizeCounts({
    collected: value.numTotalTests,
    passed: value.numPassedTests,
    failed: value.numFailedTests,
    skipped: value.numPendingTests,
  });
}

function parseCargo(source) {
  const expressions = {
    passed: /test result: (?:ok|FAILED)\. (\d+) passed;/gu,
    failed: /test result: (?:ok|FAILED)\. \d+ passed; (\d+) failed;/gu,
    skipped: /test result: (?:ok|FAILED)\. \d+ passed; \d+ failed; (\d+) ignored;/gu,
  };
  const totals = Object.fromEntries(
    Object.entries(expressions).map(([key, expression]) => [key, sumMatches(source, expression)]),
  );
  const resultLines = totals.passed.matches;
  if (resultLines === 0 || totals.failed.matches !== resultLines || totals.skipped.matches !== resultLines) {
    throw new Error("Cargo test counts are unavailable or ambiguous");
  }
  return normalizeCounts({
    collected: totals.passed.total + totals.failed.total + totals.skipped.total,
    passed: totals.passed.total,
    failed: totals.failed.total,
    skipped: totals.skipped.total,
  });
}

export function parseExecutionCounts(adapter, stdout = "", stderr = "") {
  return parseExecutionDetails(adapter, stdout, stderr).counts;
}

function parseExecutionDetails(adapter, stdout = "", stderr = "") {
  const source = `${stdout}\n${stderr}`;
  if (adapter === "node-test") return parseTap(source);
  if (adapter === "vitest") return { counts: parseVitest(stdout.trim()), skippedTestNames: null };
  if (adapter === "cargo-test") return { counts: parseCargo(source), skippedTestNames: null };
  throw new Error(`unsupported result adapter ${adapter}`);
}

function assertRelative(value, field) {
  if (typeof value !== "string" || value.length === 0 || path.isAbsolute(value)
      || value.split(/[\\/]/u).includes("..")) {
    throw new Error(`${field} must be a repository-relative path`);
  }
  return value.replaceAll("\\", "/");
}

function safeInvocation(invocation) {
  if (!invocation || typeof invocation.command !== "string" || !Array.isArray(invocation.args)) {
    throw new Error("expanded invocation must contain command and argv");
  }
  if (invocation.args.some((arg) => typeof arg !== "string")) {
    throw new Error("expanded invocation argv must contain strings");
  }
  return Object.freeze({
    command: invocation.command,
    args: Object.freeze([...invocation.args]),
    cwd: assertRelative(invocation.cwd, "expanded invocation cwd"),
  });
}

function isClassifiedWithoutExecution(execution) {
  return Boolean(execution.classification)
    && execution.exitCode == null
    && execution.signal == null
    && !execution.timedOut
    && !execution.error
    && !execution.errorKind
    && execution.counts == null
    && (execution.durationMs ?? 0) === 0;
}

function expectedTargetSkips(suite, context) {
  const target = `${context.platform}-${context.architecture}`;
  return suite.qualification?.targetSkips?.find((item) => item.target === target)?.testNames ?? null;
}

function sameStringSet(left, right) {
  return left.length === right.length
    && [...left].sort().every((value, index) => value === [...right].sort()[index]);
}

function classificationFor(suite, execution, counts, countsParsed, skippedTestNames, context) {
  if (execution.classification) {
    if (!NO_EXECUTION_STATUSES.has(execution.classification.status)
        || !isClassifiedWithoutExecution(execution)) {
      return { status: "failed-test", reason: "invalid-executor-classification" };
    }
    const reason = execution.classification.reason;
    if (typeof reason !== "string" || !SAFE_EVIDENCE_VALUE.test(reason)) {
      return { status: "failed-test", reason: "invalid-executor-classification" };
    }
    return { status: execution.classification.status, reason };
  }
  if (execution.errorKind === "environment") {
    return { status: "blocked-environment", reason: execution.reason ?? "executor-environment-error" };
  }
  if (execution.error || execution.errorKind === "runner") {
    return { status: "failed-test", reason: execution.reason ?? "runner-error" };
  }
  if (execution.timedOut) return { status: "failed-test", reason: "timeout" };
  if (execution.signal) return { status: "failed-test", reason: `signal:${execution.signal}` };
  if (!countsParsed) return { status: "failed-test", reason: "result-parser-error" };
  if (counts.collected === 0) return { status: "failed-test", reason: "zero-collected-tests" };
  if (execution.exitCode !== 0 || counts.failed > 0) {
    return { status: suite.resultPolicy.failureStatus, reason: "test-failure" };
  }
  const expectedSkips = expectedTargetSkips(suite, context);
  if (expectedSkips !== null) {
    if (counts.skipped > 0 && skippedTestNames === null) {
      return { status: "failed-test", reason: "result-parser-error" };
    }
    return sameStringSet(expectedSkips, skippedTestNames ?? [])
      ? { status: "passed", reason: "all-target-qualified-tests-passed" }
      : { status: "failed-test", reason: "platform-skip-mismatch" };
  }
  if (counts.skipped > 0) {
    return suite.resultPolicy.allowSkip
      ? { status: "skipped-approved", reason: "approved-test-skip" }
      : { status: "failed-test", reason: "unapproved-test-skip" };
  }
  return { status: "passed", reason: "all-collected-tests-passed" };
}

export function normalizeSuiteResult({ suite, execution, context, invocation, attempt = 1 }) {
  validateEvidenceContext(context);
  let counts = null;
  let skippedTestNames = null;
  let countsParsed = true;
  const resultDoesNotNeedCounts = execution.classification
    || execution.error || execution.errorKind || execution.timedOut || execution.signal;
  if (!resultDoesNotNeedCounts) {
    try {
      if (execution.counts) {
        counts = normalizeCounts(execution.counts);
      } else {
        const parsed = parseExecutionDetails(suite.adapter, execution.stdout, execution.stderr);
        counts = parsed.counts;
        skippedTestNames = parsed.skippedTestNames;
      }
    } catch {
      countsParsed = false;
    }
  }

  const classification = classificationFor(
    suite,
    execution,
    counts,
    countsParsed,
    skippedTestNames,
    context,
  );
  const classifiedWithoutExecution = isClassifiedWithoutExecution(execution);
  const logRef = execution.logRef === null && classifiedWithoutExecution
    ? null
    : assertRelative(execution.logRef, "logRef");
  return Object.freeze({
    suiteId: suite.id,
    owner: suite.owner,
    snapshot: Object.freeze({
      head: context.snapshot.head,
      dirty: Boolean(context.snapshot.dirty),
      fingerprint: context.snapshot.fingerprint,
    }),
    catalog: Object.freeze({ revision: context.catalog.revision, digest: context.catalog.digest }),
    invocation: safeInvocation(invocation),
    platform: context.platform,
    architecture: context.architecture,
    features: Object.freeze([...context.features]),
    attempt: positiveInteger(attempt, "attempt"),
    durationMs: nonNegativeInteger(execution.durationMs ?? 0, "durationMs"),
    counts: counts ? Object.freeze(counts) : null,
    rawExecution: Object.freeze({
      exitCode: execution.exitCode ?? null,
      signal: execution.signal ?? null,
      timedOut: Boolean(execution.timedOut),
    }),
    classification: Object.freeze(classification),
    logRef,
  });
}

export function aggregateProjectTestResults(results) {
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error("project test results must be non-empty");
  }
  const countsByStatus = Object.fromEntries(PROJECT_TEST_STATUSES.map((status) => [status, 0]));
  for (const result of results) {
    const status = result?.classification?.status;
    if (!STATUS_SET.has(status)) throw new Error(`invalid project test status ${status}`);
    countsByStatus[status] += 1;
  }
  const passed = countsByStatus.passed === results.length;
  return Object.freeze({
    status: passed ? "passed" : "failed",
    exitCode: passed ? 0 : 1,
    countsByStatus: Object.freeze(countsByStatus),
    results: Object.freeze([...results]),
  });
}
