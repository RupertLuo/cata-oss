import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ANALYSIS_SCHEMA_VERSION,
  analyzeBundle,
  analyzeBundleBytes,
  supportClipboardSummary,
} from "../../../apps/desktop/electron/diagnostics-analyzer.mjs";

const CONTRACT_FIXTURE_URL = new URL(
  "../../../apps/desktop/electron/fixtures/diagnostics-contract-v1.json",
  import.meta.url,
);

function mergePatch(target, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return structuredClone(patch);
  const result = target !== null && typeof target === "object" && !Array.isArray(target)
    ? structuredClone(target)
    : {};
  for (const [key, value] of Object.entries(patch)) result[key] = mergePatch(result[key], value);
  return result;
}

const SESSION = "00000000-0000-4000-8000-000000000001";
const PROCESS = "00000000-0000-4000-8000-000000000002";

function event(overrides = {}) {
  return {
    schemaVersion: 1,
    recordedAtMs: 1_800_000_000_000,
    diagnosticSessionId: SESSION,
    processRole: "electron",
    processInstanceId: PROCESS,
    navigationGeneration: null,
    navigationId: null,
    serviceGeneration: 1,
    serviceInstanceId: PROCESS,
    operationId: null,
    runtimeRequestId: null,
    layer: "electron",
    kind: "lifecycle",
    name: "electronReady",
    outcome: "succeeded",
    durationMs: 12,
    count: null,
    code: null,
    ...overrides,
  };
}

function lossSnapshot(overrides = {}) {
  return {
    accepted: 1,
    forwarded: null,
    persisted: 1,
    dropped: 0,
    rejected: 0,
    completeness: "exact",
    ...overrides,
  };
}

function bundle(overrides = {}) {
  const events = overrides.events ?? [event()];
  const errors = overrides.errors ?? [{
    timestamp: "2026-08-21T00:00:00.000Z",
    level: "error",
    source: "runtime",
    operation: "local-api.post",
    status: 503,
    code: "auth_server_unavailable",
    retryable: true,
    diagnostic: { rawCode: "AUTH_SERVER_UNAVAILABLE" },
  }];
  return {
    manifest: {
      bundleSchemaVersion: 2,
      eventSchemaVersion: 1,
      createdAtMs: 1_900_000_000_000,
      environment: {
        appVersion: "0.2.1-test",
        platform: "darwin",
        arch: "arm64",
        build: "development",
      },
      eventTimeRange: events.length === 0 ? null : {
        startMs: Math.min(...events.map(({ recordedAtMs }) => recordedAtMs)),
        endMs: Math.max(...events.map(({ recordedAtMs }) => recordedAtMs)),
      },
      eventCount: events.length,
      corruptRecordCount: 0,
      futureSchemaRecordCount: 0,
      missingGenerations: [],
      truncated: false,
      limits: { maxRecordBytes: 4096, maxFileBytes: 2_097_152, maxTotalBytes: 4_194_304 },
      evidenceLoss: {
        schemaVersion: 1,
        scope: "current_diagnostic_session",
        priorSessions: "unknown",
        queues: {
          "electron.errorLog": lossSnapshot(),
          "electron.observabilityStore": lossSnapshot(),
        },
      },
      errorRecordSchemaVersion: 2,
      errorRecordCount: errors.length,
      corruptErrorRecordCount: 0,
      missingErrorGenerations: [],
      errorLogTruncated: false,
      ...overrides.manifest,
    },
    events,
    errors,
  };
}

test("clipboard summary bounds leads and identifies partial evidence without claiming a root cause", () => {
  const errors = Array.from({ length: 30 }, (_, i) => ({ ...bundle().errors[0], code: `error_${i}` }));
  const value = bundle({ errors, manifest: { truncated: true } });
  const text = supportClipboardSummary(Buffer.from(JSON.stringify(value)));
  assert.match(text, /部分缺失/u);
  assert.match(text, /错误记录 30 条/u);
  assert.match(text, /error_4/u);
  assert.doesNotMatch(text, /error_5/u);
  assert.match(text, /其余省略/u);
  assert.match(text, /非完整诊断文件/u);
  assert.match(text, /不能确定根因/u);
  assert.ok(Buffer.byteLength(text) < 8192);
});

test("clipboard rejects invalid or dynamic-text evidence and oversized input", () => {
  const value = bundle();
  value.errors[0].diagnostic.rawMessage = "customer secret";
  assert.throws(() => supportClipboardSummary(Buffer.from(JSON.stringify(value))));
  assert.throws(() => supportClipboardSummary(Buffer.from("invalid")));
  assert.throws(() => supportClipboardSummary(Buffer.alloc(16 * 1024 * 1024 + 1)));
});

test("clipboard with no errors never declares the application healthy", () => {
  const text = supportClipboardSummary(Buffer.from(JSON.stringify(bundle({ events: [], errors: [] }))));
  assert.match(text, /错误码线索（最多 5 项）：未记录/u);
  assert.match(text, /未记录错误不代表运行正常/u);
});

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-analyzer-test-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

async function run(root, name, value) {
  const bundlePath = path.join(root, `${name}.json`);
  const outputPath = path.join(root, `${name}-output`);
  await writeFile(bundlePath, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return analyzeBundle({ bundlePath, outputPath });
}

test("writes byte-identical canonical analysis and an escaped partial-order summary", async (context) => {
  const root = await fixture(context);
  const value = bundle({ events: [
    event({ operationId: "00000000-0000-4000-8000-000000000003" }),
    event({
      recordedAtMs: 1_700_000_000_000,
      processRole: "renderer",
      processInstanceId: "00000000-0000-4000-8000-000000000004",
      layer: "renderer",
      operationId: "00000000-0000-4000-8000-000000000003",
    }),
  ] });
  const first = await run(root, "first", value);
  const second = await run(root, "second", value);
  assert.equal(first.exitCode, 0);
  assert.equal(first.analysis.analysisSchemaVersion, 2);
  assert.equal(first.analysis.analysisSchemaVersion, ANALYSIS_SCHEMA_VERSION);
  assert.equal(first.analysisBytes, second.analysisBytes);
  assert.equal(first.summaryBytes, second.summaryBytes);
  assert.equal(first.analysis.inferenceMode, "artifact_only");
  assert.deepEqual(first.analysis.sourceRevisionExamined, []);
  assert.deepEqual(first.analysis.analyzerBuild, {
    buildCommit: null,
    name: "catalyst-diagnostics-analyzer",
    protocolVersion: null,
    ruleset: "observability-bundle-v2-phase-2-v1",
    version: 1,
  });
  assert.equal(first.analysis.timeline.crossProcessOrdering, "ordering_uncertain");
  assert.equal(first.analysis.timeline.nodes[0].recordedAtMs, 1_800_000_000_000);
  assert.match(first.summaryBytes, /0\\\.2\\\.1\\-test/u);
  assert.doesNotMatch(first.summaryBytes, /https?:|file:/iu);
  assert.equal(
    await readFile(path.join(root, "first-output", ".catalyst-publication.complete"), "utf8"),
    await readFile(path.join(root, "first-output", ".catalyst-publication.incomplete"), "utf8"),
  );
});

// Core summary/CLI contract: synthetic bundles only; no application or remote service.
test("bounds summary leads while retaining evidence and separating completeness from success", () => {
  const codes = ["unavailable", "timeout", "conflict", "internal_error", "overloaded", "not_found"];
  const events = Array.from({ length: 600 }, (_, index) => event({
    outcome: "failed", code: codes[index % codes.length],
  }));
  const value = bundle({ events });
  const result = analyzeBundleBytes(Buffer.from(JSON.stringify(value)));
  assert.equal(result.analysis.completeness, "complete");
  assert.equal(result.analysis.timeline.nodes.length, 600);
  assert.match(result.summaryBytes, /count=100; source: events\[0\]/u);
  assert.match(result.summaryBytes, /1 more events groups omitted/u);
  assert.match(result.summaryBytes, /source: errors\[0\]/u);
  assert.match(result.summaryBytes, /Complete evidence does not mean the operation succeeded/u);
  assert.match(result.summaryBytes, /leads, not root-cause findings/u);
  assert.match(result.summaryBytes, /analysis\.json/u);
  assert.ok(Buffer.byteLength(result.summaryBytes) < 8 * 1024);
  assert.deepEqual(result.analysis.findings, []);
});

test("CLI reports short status and detail entry points without dumping evidence", async (context) => {
  const root = await fixture(context);
  for (const [name, value, status] of [
    ["complete", bundle(), 0],
    ["partial", bundle({ manifest: { truncated: true } }), 2],
    ["insufficient", bundle({ manifest: { bundleSchemaVersion: 3 } }), 3],
  ]) {
    const bundlePath = path.join(root, `${name}.json`);
    await writeFile(bundlePath, JSON.stringify(value));
    const child = spawnSync(process.execPath, [
      fileURLToPath(new URL("./cli.mjs", import.meta.url)),
      "--bundle", bundlePath, "--output", path.join(root, name),
    ], { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.status, status, child.stderr);
    assert.match(child.stdout, new RegExp(`Diagnostics: ${name};`, "u"));
    assert.match(child.stdout, /summary\.md/u);
    assert.ok(child.stdout.length < 300);
    assert.doesNotMatch(child.stdout, /auth_server_unavailable|diagnosticSessionId/u);
  }
});

test("uses only explicitly supplied Main-owned analyzer build provenance", () => {
  const value = bundle();
  value.manifest.environment.buildCommit = "c".repeat(40);
  value.manifest.environment.protocolVersion = "99";
  const artifactOnly = analyzeBundleBytes(Buffer.from(JSON.stringify(value)));
  assert.equal(artifactOnly.analysis.analyzerBuild.buildCommit, null);
  assert.equal(artifactOnly.analysis.analyzerBuild.protocolVersion, null);

  const trusted = analyzeBundleBytes(Buffer.from(JSON.stringify(value)), {
    buildProvenance: { buildCommit: "d".repeat(40), protocolVersion: "41" },
  });
  assert.equal(trusted.analysis.analyzerBuild.buildCommit, "d".repeat(40));
  assert.equal(trusted.analysis.analyzerBuild.protocolVersion, "41");
  assert.deepEqual(trusted.analysis.sourceRevisionExamined, []);
  assert.match(trusted.summaryBytes, /Analysis schema: 2/u);
  assert.match(trusted.summaryBytes, /Inference mode: artifact\\_only/u);
});

test("classifies future and corrupt bundles as insufficient with fixed findings", async (context) => {
  const root = await fixture(context);
  const future = bundle({ manifest: { bundleSchemaVersion: 3 } });
  const futureResult = await run(root, "future", future);
  assert.equal(futureResult.exitCode, 3);
  assert.equal(futureResult.analysis.classification, "bundle_future_schema");
  assert.deepEqual(futureResult.analysis.findings.map(({ findingId }) => findingId), ["bundle_future_schema"]);

  const corruptResult = await run(root, "corrupt", "{\"manifest\":");
  assert.equal(corruptResult.exitCode, 3);
  assert.equal(corruptResult.analysis.classification, "bundle_corrupt");
  assert.equal(corruptResult.analysis.findings[0].summary, "The diagnostic bundle does not match schema 2.");
});

test("classifies truncated, corrupt-record, future-record, missing, and loss evidence as partial", async (context) => {
  const root = await fixture(context);
  const value = bundle({ manifest: {
    corruptRecordCount: 1,
    futureSchemaRecordCount: 2,
    missingGenerations: ["previous"],
    truncated: true,
    evidenceLoss: {
      schemaVersion: 1,
      scope: "current_diagnostic_session",
      priorSessions: "unknown",
      queues: {
        "electron.errorLog": lossSnapshot(),
        "electron.observabilityStore": lossSnapshot({ dropped: 1, completeness: "lower_bound" }),
      },
    },
    corruptErrorRecordCount: 1,
    missingErrorGenerations: ["current"],
    errorLogTruncated: true,
  } });
  const result = await run(root, "loss", value);
  assert.equal(result.exitCode, 2);
  assert.equal(result.analysis.completeness, "partial");
  assert.deepEqual(result.analysis.evidence.classifications, [
    "corrupt_records", "future_records", "source_truncated", "missing_generation", "evidence_loss",
  ]);
});

test("reports complete only when every queue is exact with zero dropped and rejected", () => {
  const exact = bundle();
  assert.equal(
    analyzeBundleBytes(Buffer.from(JSON.stringify(exact))).analysis.completeness,
    "complete",
  );

  for (const override of [
    { completeness: "lower_bound", dropped: 0, rejected: 0 },
    { completeness: "exact", dropped: 1, rejected: 0 },
    { completeness: "exact", dropped: 0, rejected: 1 },
  ]) {
    const partial = bundle();
    partial.manifest.evidenceLoss.queues["localBackend.runtimeSequence"] = lossSnapshot({
      forwarded: 1,
      persisted: null,
      ...override,
    });
    assert.equal(
      analyzeBundleBytes(Buffer.from(JSON.stringify(partial))).analysis.completeness,
      "partial",
    );
  }
});

test("rejects support dynamic text, markdown injection, and terminal controls", async (context) => {
  const root = await fixture(context);
  for (const [name, maliciousError] of [
    ["markdown", {
      timestamp: "2026-08-21T00:00:00.000Z", level: "error", source: "runtime",
      operation: "local-api.post", code: "bad", message: "[run](https://evil.invalid)",
    }],
    ["control", {
      timestamp: "2026-08-21T00:00:00.000Z", level: "error", source: "runtime",
      operation: "local-api.post\u001b]8;;https://evil.invalid\u0007", code: "bad",
    }],
  ]) {
    const result = await run(root, name, bundle({ errors: [maliciousError] }));
    assert.equal(result.exitCode, 3);
    assert.equal(result.analysis.classification, "bundle_corrupt");
    assert.doesNotMatch(result.summaryBytes, /evil\.invalid|\u001b|\u0007/u);
  }
});

test("refuses symlink input and never clobbers an output directory", { skip: process.platform === "win32" }, async (context) => {
  const root = await fixture(context);
  const realBundle = path.join(root, "real.json");
  const linkedBundle = path.join(root, "linked.json");
  await writeFile(realBundle, JSON.stringify(bundle()), { mode: 0o600 });
  await symlink(realBundle, linkedBundle);
  await assert.rejects(
    analyzeBundle({ bundlePath: linkedBundle, outputPath: path.join(root, "symlink-output") }),
    /regular file/u,
  );

  const outputPath = path.join(root, "existing-output");
  await mkdir(outputPath);
  await writeFile(path.join(outputPath, "customer.txt"), "customer\n");
  await assert.rejects(analyzeBundle({ bundlePath: realBundle, outputPath }), /already exists/u);
  assert.equal(await readFile(path.join(outputPath, "customer.txt"), "utf8"), "customer\n");
});

test("preserves a replacement output directory and leaves displaced incomplete output unreadable", { skip: process.platform === "win32" }, async (context) => {
  const root = await fixture(context);
  const bundlePath = path.join(root, "bundle.json");
  const outputPath = path.join(root, "analysis-output");
  const displaced = path.join(root, "displaced-analysis-output");
  await writeFile(bundlePath, JSON.stringify(bundle()), { mode: 0o600 });

  await assert.rejects(analyzeBundle({
    bundlePath,
    outputPath,
    beforeOutputCompletion: async () => {
      await rename(outputPath, displaced);
      await mkdir(outputPath);
      await writeFile(path.join(outputPath, "customer.txt"), "keep\n");
    },
  }), /changed during publication/u);

  assert.equal(await readFile(path.join(outputPath, "customer.txt"), "utf8"), "keep\n");
  assert.equal((await readdir(displaced)).includes(".catalyst-publication.incomplete"), true);
  assert.equal(await readFile(path.join(displaced, ".catalyst-publication.complete"), "utf8"), "");
  await assert.rejects(analyzeBundle({
    bundlePath: path.join(displaced, "analysis.json"),
    outputPath: path.join(root, "must-not-publish"),
  }), /publication is incomplete/u);
});

test("writes through reserved handles when the analyzer output path is replaced", { skip: process.platform === "win32" }, async (context) => {
  const root = await fixture(context);
  const bundlePath = path.join(root, "bundle.json");
  const outputPath = path.join(root, "analysis-output");
  const displaced = path.join(root, "displaced-analysis-output");
  await writeFile(bundlePath, JSON.stringify(bundle()), { mode: 0o600 });

  await assert.rejects(analyzeBundle({
    bundlePath,
    outputPath,
    beforeOutputWrite: async () => {
      await rename(outputPath, displaced);
      await mkdir(outputPath);
    },
  }), /changed during publication/u);

  assert.deepEqual(await readdir(outputPath), []);
  assert.equal(JSON.parse(await readFile(path.join(displaced, "analysis.json"))).classification, "valid");
  assert.equal(await readFile(path.join(displaced, ".catalyst-publication.complete"), "utf8"), "");
});

test("failed publication retains all owned files beside unknown contents", async (context) => {
  const root = await fixture(context);
  const bundlePath = path.join(root, "bundle.json");
  const outputPath = path.join(root, "analysis-output");
  await writeFile(bundlePath, JSON.stringify(bundle()), { mode: 0o600 });

  await assert.rejects(analyzeBundle({
    bundlePath,
    outputPath,
    beforeOutputCompletion: async () => {
      await writeFile(path.join(outputPath, "customer.txt"), "keep\n");
      throw new Error("injected completion failure");
    },
  }), /injected completion failure/u);

  assert.deepEqual((await readdir(outputPath)).sort(), [
    ".catalyst-publication.complete",
    ".catalyst-publication.incomplete",
    "analysis.json",
    "customer.txt",
    "summary.md",
  ]);
  assert.equal(await readFile(path.join(outputPath, "customer.txt"), "utf8"), "keep\n");
});

test("same-inode analyzer output mutations cannot create a completion marker", async (context) => {
  const root = await fixture(context);
  const bundlePath = path.join(root, "bundle.json");
  await writeFile(bundlePath, JSON.stringify(bundle()), { mode: 0o600 });
  const races = [
    ["analysis-overwrite", "analysis.json", async (file) => {
      await writeFile(file, Buffer.alloc((await stat(file)).size, 0x78));
    }],
    ["summary-truncate", "summary.md", (file) => writeFile(file, "")],
    ["summary-append", "summary.md", (file) => appendFile(file, "changed")],
  ];

  for (const [caseName, target, mutate] of races) {
    const outputPath = path.join(root, caseName);
    await assert.rejects(analyzeBundle({
      bundlePath,
      outputPath,
      beforeOutputCompletion: () => mutate(path.join(outputPath, target)),
    }), /changed before completion/u, caseName);
    assert.notEqual(
      await readFile(path.join(outputPath, ".catalyst-publication.incomplete"), "utf8"),
      "",
    );
    assert.equal(
      await readFile(path.join(outputPath, ".catalyst-publication.complete"), "utf8"),
      "",
    );
  }
});

test("analyzer rejects a retargeted output-parent alias", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await fixture(context);
  const first = path.join(root, "first", "nested");
  const second = path.join(root, "second", "nested");
  await Promise.all([mkdir(first, { recursive: true }), mkdir(second, { recursive: true })]);
  const alias = path.join(root, "selected");
  await symlink(path.dirname(first), alias, "dir");
  const bundlePath = path.join(root, "bundle.json");
  await writeFile(bundlePath, JSON.stringify(bundle()), { mode: 0o600 });

  await assert.rejects(analyzeBundle({
    bundlePath,
    outputPath: path.join(alias, "nested", "analysis-output"),
    beforeOutputCompletion: async () => {
      await rm(alias);
      await symlink(path.dirname(second), alias, "dir");
    },
  }), /parent changed during publication/u);

  assert.deepEqual(await readdir(first), ["analysis-output"]);
  assert.equal(
    (await readdir(path.join(first, "analysis-output"))).includes(".catalyst-publication.incomplete"),
    true,
  );
  assert.deepEqual(await readdir(second), []);
});

test("consumes the frozen normal, startup-stage, corrupt, future, truncated, and loss golden corpus", async () => {
  const fixture = JSON.parse(await readFile(CONTRACT_FIXTURE_URL, "utf8"));
  assert.deepEqual(fixture.expectedAnalysis, {
    analysisSchemaVersion: 2,
    inferenceMode: "artifact_only",
  });
  for (const current of fixture.cases.filter(({ caseId }) => caseId !== "malicious-text")) {
    const bytes = Buffer.from(current.rawJson ?? JSON.stringify(
      mergePatch(fixture.baseBundle, current.mergePatch),
    ));
    const result = analyzeBundleBytes(bytes);
    assert.equal(result.analysis.analysisSchemaVersion, fixture.expectedAnalysis.analysisSchemaVersion);
    assert.equal(result.analysis.inferenceMode, fixture.expectedAnalysis.inferenceMode);
    assert.equal(result.analysis.completeness, current.expected.completeness, current.caseId);
    assert.deepEqual(result.analysis.evidence.classifications, current.expected.reasons, current.caseId);
  }
});

test("pairs generation-local Runtime request evidence without using wall-clock order", () => {
  const value = bundle({ events: [
    event({
      name: "agentRuntimeConversationRead", processRole: "agent-runtime-adapter",
      layer: "agent-runtime-adapter", kind: "operation", outcome: "started", durationMs: null,
      runtimeRequestId: 7, serviceGeneration: 2,
    }),
    event({
      name: "agentRuntimeConversationRead", processRole: "agent-runtime-adapter",
      layer: "agent-runtime-adapter", kind: "operation", outcome: "succeeded", runtimeRequestId: 7,
      serviceGeneration: 2,
    }),
  ] });
  const paired = analyzeBundleBytes(Buffer.from(JSON.stringify(value)));
  assert.equal(paired.analysis.completeness, "complete");
  assert.deepEqual(
    paired.analysis.timeline.chains.filter(({ chainType }) => chainType === "runtime_request")
      .map(({ eventIndexes }) => eventIndexes),
    [[0, 1]],
  );

  value.events.pop();
  value.manifest.eventCount = 1;
  value.manifest.eventTimeRange = { startMs: 1_800_000_000_000, endMs: 1_800_000_000_000 };
  const missing = analyzeBundleBytes(Buffer.from(JSON.stringify(value)));
  assert.equal(missing.analysis.completeness, "partial");
  assert.deepEqual(missing.analysis.evidence.classifications, ["runtime_correlation_gap"]);
});

test("requires one Runtime started event before one matching terminal event", () => {
  const started = event({
    name: "agentRuntimeConversationRead", processRole: "agent-runtime-adapter",
    layer: "agent-runtime-adapter", kind: "operation", outcome: "started", durationMs: null,
    runtimeRequestId: 7, serviceGeneration: 2,
  });
  const terminal = { ...started, outcome: "succeeded", durationMs: 1 };
  for (const events of [
    [terminal, started],
    [started, terminal, terminal],
    [started, started, terminal],
  ]) {
    const result = analyzeBundleBytes(Buffer.from(JSON.stringify(bundle({ events }))));
    assert.equal(result.analysis.completeness, "partial");
    assert.deepEqual(result.analysis.evidence.classifications, ["runtime_correlation_gap"]);
    assert.deepEqual(
      result.analysis.timeline.chains.filter(({ chainType }) => chainType === "runtime_request")
        .map(({ eventIndexes }) => eventIndexes),
      [events.map((_, eventIndex) => eventIndex)],
    );
  }
});

test("rejects Runtime request identity and started-terminal semantic confusion", () => {
  const validRuntime = event({
    name: "agentRuntimeConversationRead", processRole: "agent-runtime-adapter",
    layer: "agent-runtime-adapter", kind: "operation", outcome: "started", durationMs: null,
    runtimeRequestId: 7, serviceGeneration: 2,
  });
  for (const mutation of [
    { runtimeRequestId: null },
    { serviceInstanceId: null },
    { kind: "stage", serviceInstanceId: null, runtimeRequestId: null },
    { durationMs: 1 },
    { code: "timeout" },
    { processRole: "local-backend" },
    { layer: "local-backend" },
  ]) {
    const value = bundle({ events: [{ ...validRuntime, ...mutation }] });
    assert.equal(
      analyzeBundleBytes(Buffer.from(JSON.stringify(value))).analysis.classification,
      "bundle_corrupt",
      JSON.stringify(mutation),
    );
  }

  for (const mutation of [
    { durationMs: null },
    { outcome: "succeeded", code: "timeout" },
    { outcome: "failed", code: null },
  ]) {
    const value = bundle({ events: [{
      ...validRuntime, outcome: "succeeded", durationMs: 1, ...mutation,
    }] });
    assert.equal(
      analyzeBundleBytes(Buffer.from(JSON.stringify(value))).analysis.classification,
      "bundle_corrupt",
      JSON.stringify(mutation),
    );
  }

  const unrelated = bundle({ events: [event({ runtimeRequestId: 7 })] });
  assert.equal(
    analyzeBundleBytes(Buffer.from(JSON.stringify(unrelated))).analysis.classification,
    "bundle_corrupt",
  );
});

test("does not pair Runtime requests across operation, process, or parent identity", () => {
  const started = event({
    name: "agentRuntimeConversationRead", processRole: "agent-runtime-adapter",
    layer: "agent-runtime-adapter", kind: "operation", outcome: "started", durationMs: null,
    runtimeRequestId: 11, serviceGeneration: 2,
  });
  for (const mutation of [
    { name: "agentRuntimeConversationMutation" },
    { diagnosticSessionId: "00000000-0000-4000-8000-000000000006" },
    {
      navigationGeneration: 3,
      navigationId: "00000000-0000-4000-8000-000000000005",
    },
    { operationId: "00000000-0000-4000-8000-000000000009" },
    { processInstanceId: "00000000-0000-4000-8000-000000000008" },
  ]) {
    const terminal = { ...started, outcome: "succeeded", durationMs: 1, ...mutation };
    const result = analyzeBundleBytes(Buffer.from(JSON.stringify(bundle({ events: [started, terminal] }))));
    assert.deepEqual(result.analysis.evidence.classifications, ["runtime_correlation_gap"]);
  }

  const otherService = {
    ...started,
    outcome: "succeeded",
    durationMs: 1,
    serviceInstanceId: "00000000-0000-4000-8000-000000000007",
  };
  const result = analyzeBundleBytes(Buffer.from(JSON.stringify(bundle({ events: [started, otherService] }))));
  assert.deepEqual(result.analysis.evidence.classifications, ["runtime_correlation_gap"]);
});
