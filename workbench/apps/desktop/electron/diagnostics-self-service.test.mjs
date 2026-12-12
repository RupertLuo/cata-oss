import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  appendFile, lstat, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  compareDiagnosticsAnalyses,
  applyWindowsOwnerOnlyAcl,
  createDiagnosticsEscalation,
  deriveDiagnosticsKnowledgeArtifacts,
  DIAGNOSTICS_ADVICE_FIELDS,
  lintDiagnosticsAdvice,
  loadDiagnosticsKnowledge,
  publishLocalDiagnosticsExport,
  publishDiagnosticsExport,
} from "./diagnostics-self-service.mjs";
import { configureElectronDiagnosticWriter } from "./best-effort-diagnostics.mjs";

function collectionManifest(bytes = bundleBytes()) {
  return {
    artifactType: "diagnostics-collection",
    authority: { confirmedBy: "os-operator", owner: "electron-main", scope: "machine" },
    collectionId: "00000000-0000-4000-8000-000000000010",
    createdAtMs: 1_900_000_000_000,
    modules: [{
      bytes: bytes.length,
      loss: "reported",
      moduleId: "observability-bundle-v2",
      schemaVersion: 2,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      status: "present",
    }],
    requestedProfile: "bundle-v2-analysis",
    schemaVersion: 1,
    subjectBuild: {
      agentRuntimeVersion: null,
      appVersion: "0.2.1-test",
      buildCommit: null,
      localBackendVersion: null,
      protocolVersion: null,
    },
    window: { endMs: 1_900_000_000_000, startMs: 1_899_999_990_000 },
  };
}

function analysis({ completeness = "partial", findings = null, ruleset, schemaVersion = 2 } = {}) {
  const legacy = schemaVersion === 1;
  return {
    analysisSchemaVersion: schemaVersion,
    analyzerBuild: {
      name: "catalyst-diagnostics-analyzer",
      ruleset: ruleset ?? "observability-bundle-v2-phase-2-v1",
      version: 1,
      ...(legacy ? {} : { buildCommit: null, protocolVersion: null }),
    },
    classification: "valid",
    completeness,
    evidence: { classifications: [], errorCount: 0, eventCount: 0 },
    findings: findings ?? [{ findingId: "evidence_loss", severity: "warning", summary: "Evidence was lost." }],
    inferenceMode: legacy ? "unresolved" : "artifact_only",
    moduleInventory: [{ moduleId: "observability-bundle-v2", schemaVersion: 2, status: "present" }],
    requestedProfile: "bundle-v2-analysis",
    sourceRevisionExamined: [],
    subjectBuild: null,
    timeline: {},
  };
}

function bundleBytes() {
  return Buffer.from(JSON.stringify({
    errors: [],
    events: [],
    manifest: { bundleSchemaVersion: 2 },
  }));
}

function exportInput(overrides = {}) {
  const bytes = overrides.bundleBytes ?? bundleBytes();
  return {
    bundleBytes: bytes,
    analysisBytes: JSON.stringify(analysis()),
    collectionManifestBytes: JSON.stringify(collectionManifest(bytes)),
    summaryBytes: "# Summary\n",
    ...overrides,
  };
}

function localHistoryBytes() {
  return Buffer.from(JSON.stringify({
    createdAtMs: 1_900_000_000_000,
    errorRecordSchemaVersion: 2,
    errors: [],
    eventSchemaVersion: 1,
    events: [],
    generations: {
      error: ["previous", "current"], event: ["previous", "current"],
      missingError: [], missingEvent: [],
    },
    historicalBuildCompleteness: "unknown",
    historicalQueueCompleteness: "unknown",
    historySchemaVersion: 1,
    integrity: {
      corruptErrorRecordCount: 0, corruptEventRecordCount: 0,
      errorLogTruncated: false, eventLogTruncated: false, futureEventSchemaRecordCount: 0,
    },
    scope: "retained_local_generations",
  }));
}

function localExportInput(overrides = {}) {
  const history = overrides.localHistoryBytes ?? localHistoryBytes();
  const input = exportInput(overrides);
  const manifest = JSON.parse(input.collectionManifestBytes);
  manifest.modules.push({
    bytes: history.length,
    loss: "unknown",
    moduleId: "local-diagnostics-history-v1",
    schemaVersion: 1,
    sha256: createHash("sha256").update(history).digest("hex"),
    status: "present",
  });
  return { ...input, localHistoryBytes: history, collectionManifestBytes: JSON.stringify(manifest) };
}

test("derives every external artifact from one versioned source and shared digest", async () => {
  const knowledge = await loadDiagnosticsKnowledge();
  const artifacts = deriveDiagnosticsKnowledgeArtifacts(knowledge);
  assert.deepEqual(Object.keys(artifacts), [
    "SKILL.md", "prompt.md", "diagnostics-catalog.json", "human-instructions.md",
  ]);
  assert.equal(knowledge.source.knowledgeSchemaVersion, 1);
  for (const bytes of Object.values(artifacts)) assert.match(bytes, new RegExp(knowledge.digest, "u"));
  const catalog = JSON.parse(artifacts["diagnostics-catalog.json"]);
  assert.equal(catalog.canonicalContentDigest, knowledge.digest);
  assert.deepEqual(catalog.advice, knowledge.source.advice);
  assert.match(artifacts["prompt.md"], /Start with summary\.md/u);
  assert.match(artifacts["prompt.md"], /at most five short bullets/u);
  assert.match(artifacts["human-instructions.md"], /referenced events or errors/u);
  assert.doesNotMatch(Object.values(artifacts).join("\n"), /[Rr]eview the preview/u);
  for (const advice of catalog.advice) {
    assert.deepEqual(Object.keys(advice), [...DIAGNOSTICS_ADVICE_FIELDS].sort());
    assert.deepEqual(lintDiagnosticsAdvice(advice), []);
  }
});

test("advice lint fails closed on missing fields and unsafe operational content", async () => {
  const { source } = await loadDiagnosticsKnowledge();
  const safe = source.advice[0];
  const missing = structuredClone(safe);
  delete missing.verification;
  assert.match(lintDiagnosticsAdvice(missing).join(" "), /exactly the required/u);

  for (const unsafe of [
    "Delete the cache.",
    "Modify the SQLite database.",
    "Paste the password into support chat.",
    "Bypass verification.",
    "Downgrade the application.",
    "Run the command rm -rf data.",
    "Open https://example.invalid/help.",
  ]) {
    const candidate = structuredClone(safe);
    candidate.manualSteps = [unsafe];
    assert.notDeepEqual(lintDiagnosticsAdvice(candidate), [], unsafe);
  }
});

test("comparison resolves only a disappeared fixed finding under compatible complete evidence", () => {
  const before = analysis();
  const after = analysis({ completeness: "complete", findings: [] });
  const resolved = compareDiagnosticsAnalyses(before, after);
  assert.equal(resolved.resolved, true);
  assert.deepEqual(resolved.resolvedFindings, before.findings);

  assert.equal(compareDiagnosticsAnalyses(before, analysis({ findings: [] })).resolved, false);
  assert.equal(compareDiagnosticsAnalyses(
    before,
    analysis({ completeness: "complete", findings: [], ruleset: "other-ruleset" }),
  ).resolved, false);
  assert.equal(compareDiagnosticsAnalyses(
    before,
    analysis({ completeness: "complete", findings: [], schemaVersion: 1 }),
  ).resolved, false);
  assert.equal(compareDiagnosticsAnalyses(
    before,
    analysis({ completeness: "complete", findings: before.findings }),
  ).resolved, false);
});

test("analysis consumers accept strict v1 and v2 provenance but reject mixed or future shapes", () => {
  assert.doesNotThrow(() => createDiagnosticsEscalation({ analysis: analysis({ schemaVersion: 1 }) }));
  assert.doesNotThrow(() => createDiagnosticsEscalation({ analysis: analysis({ schemaVersion: 2 }) }));

  const mixed = analysis({ schemaVersion: 1 });
  mixed.analyzerBuild.buildCommit = null;
  assert.throws(() => createDiagnosticsEscalation({ analysis: mixed }), /provenance is invalid/u);

  const future = analysis({ schemaVersion: 3 });
  assert.throws(() => createDiagnosticsEscalation({ analysis: future }), /analysis is invalid/u);

  const wrongInference = analysis({ schemaVersion: 2 });
  wrongInference.inferenceMode = "unresolved";
  assert.throws(() => createDiagnosticsEscalation({ analysis: wrongInference }), /provenance is invalid/u);
});

test("escalation is deterministic, escapes Markdown, and separates non-authoritative notes", () => {
  const malicious = analysis({ findings: [{
    findingId: "runtime_failed",
    severity: "high",
    summary: "[open](https://evil.invalid) <script>bad</script>",
  }] });
  const first = createDiagnosticsEscalation({ analysis: malicious, agentNotes: ["Possible local cause"] });
  const second = createDiagnosticsEscalation({ analysis: malicious, agentNotes: ["Possible local cause"] });
  assert.deepEqual(first, second);
  assert.doesNotMatch(first.escalationMarkdown, /<script>|\]\(https:/u);
  assert.match(first.escalationMarkdown, /https&#58;/u);
  assert.doesNotMatch(first.escalationJson, /Possible local cause/u);
  assert.deepEqual(JSON.parse(first.agentNotesJson), {
    authority: "non-authoritative",
    notes: ["Possible local cause"],
    notesSchemaVersion: 1,
  });
});

test("publishes a private self-contained directory without clobbering supplied bytes", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-self-service-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "case-export");
  const suppliedBundle = bundleBytes();
  const suppliedAnalysis = Buffer.from(JSON.stringify(analysis()));
  const result = await publishDiagnosticsExport(exportInput({
    outputPath, bundleBytes: suppliedBundle, analysisBytes: suppliedAnalysis,
  }));
  assert.equal(result.outputPath, outputPath);
  assert.deepEqual(
    await readFile(path.join(outputPath, "observability-bundle-v2.json")),
    suppliedBundle,
  );
  assert.deepEqual(await readFile(path.join(outputPath, "analysis.json")), suppliedAnalysis);
  if (process.platform !== "win32") {
    assert.equal((await stat(outputPath)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(outputPath, "analysis.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(outputPath, "SKILL.md"))).mode & 0o777, 0o600);
  }
  assert.equal(JSON.parse(await readFile(path.join(outputPath, "export-manifest.json"), "utf8")).knowledgeDigest, result.knowledgeDigest);
  assert.equal(
    await readFile(path.join(outputPath, ".catalyst-publication.complete"), "utf8"),
    await readFile(path.join(outputPath, ".catalyst-publication.incomplete"), "utf8"),
  );
});

test("publishes retained history only through the local owner-only projection", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-local-history-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "local");
  const input = localExportInput({ outputPath });
  await publishLocalDiagnosticsExport(input, { platform: "darwin" });
  assert.deepEqual(
    await readFile(path.join(outputPath, "local-diagnostics-history-v1.json")),
    input.localHistoryBytes,
  );
  if (process.platform !== "win32") {
    assert.equal((await stat(outputPath)).mode & 0o777, 0o700);
    assert.equal(
      (await stat(path.join(outputPath, "local-diagnostics-history-v1.json"))).mode & 0o777,
      0o600,
    );
  }
  await assert.rejects(
    publishDiagnosticsExport({ ...exportInput({ outputPath: path.join(root, "support") }), localHistoryBytes: input.localHistoryBytes }),
    /cannot publish local history/u,
  );
  assert.deepEqual(await readdir(root), ["local"]);
});

test("Windows local publication proves owner-only ACLs before writing completion", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-local-history-acl-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "local");
  let protectedDirectory = null;
  await publishLocalDiagnosticsExport(localExportInput({ outputPath }), {
    platform: "win32",
    protectWindowsAcl: async (directory) => {
      protectedDirectory = directory;
      assert.equal(await readFile(path.join(directory, ".catalyst-publication.complete"), "utf8"), "");
      assert.notEqual(await readFile(path.join(directory, ".catalyst-publication.incomplete"), "utf8"), "");
      assert.ok((await readdir(directory)).includes("local-diagnostics-history-v1.json"));
    },
  });
  assert.equal(protectedDirectory, await realpath(outputPath));
  assert.equal(
    await readFile(path.join(outputPath, ".catalyst-publication.complete"), "utf8"),
    await readFile(path.join(outputPath, ".catalyst-publication.incomplete"), "utf8"),
  );
});

test("Windows local publication fails closed when owner-only ACLs cannot be proven", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-local-history-acl-failure-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "local");
  await assert.rejects(publishLocalDiagnosticsExport(localExportInput({ outputPath }), {
    platform: "win32",
    protectWindowsAcl: async () => { throw new Error("ACL verification failed"); },
  }), /ACL verification failed/u);
  assert.notEqual(
    await readFile(path.join(outputPath, ".catalyst-publication.incomplete"), "utf8"),
    "",
  );
  assert.equal(await readFile(path.join(outputPath, ".catalyst-publication.complete"), "utf8"), "");
});

test("Windows ACL helper uses a fixed hidden PowerShell process contract", async () => {
  let invocation = null;
  const spawnProcess = (executable, args, options) => {
    invocation = { executable, args, options };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => undefined;
    queueMicrotask(() => {
      child.stdout.write("catalyst-owner-only-acl-v1");
      child.emit("close", 0, null);
    });
    return child;
  };
  await applyWindowsOwnerOnlyAcl("C:\\Users\\owner\\diagnosis", {
    platform: "win32",
    systemRoot: "C:\\Windows",
    spawnProcess,
  });
  assert.equal(
    invocation.executable,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assert.deepEqual(invocation.args.slice(0, 6), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
  ]);
  assert.match(invocation.args[6], /WindowsIdentity.*GetCurrent/u);
  assert.match(invocation.args[6], /SetAccessRuleProtection\(\$true, \$false\)/u);
  assert.match(invocation.args[6], /GetAccessRules\(\$true, \$true/u);
  assert.equal(invocation.options.shell, false);
  assert.equal(invocation.options.windowsHide, true);
  assert.equal(
    invocation.options.env.CATALYST_DIAGNOSTICS_ACL_PATH,
    "C:\\Users\\owner\\diagnosis",
  );
});

test("Windows ACL timeout records kill failure without replacing the timeout", async (context) => {
  const records = [];
  configureElectronDiagnosticWriter((record) => { records.push(record); return true; });
  context.after(() => configureElectronDiagnosticWriter(null));
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { throw new Error("kill failed"); };

  await assert.rejects(applyWindowsOwnerOnlyAcl("C:\\Users\\owner\\diagnosis", {
    platform: "win32",
    systemRoot: "C:\\Windows",
    spawnProcess: () => child,
    setTimeoutImpl: (callback) => {
      queueMicrotask(callback);
      return { unref() {} };
    },
    clearTimeoutImpl: () => {},
    timeoutMs: 1,
  }), /timed out/u);
  assert.ok(records.some(({ operation }) => operation === "diagnostics.windows-acl.kill"));
});

test("Windows ACL spawn failure preserves its cause and clears the timeout", async () => {
  const failure = new Error("spawn failed");
  const timer = { unref() {} };
  const cleared = [];

  await assert.rejects(applyWindowsOwnerOnlyAcl("C:\\Users\\owner\\diagnosis", {
    platform: "win32",
    systemRoot: "C:\\Windows",
    spawnProcess: () => { throw failure; },
    setTimeoutImpl: () => timer,
    clearTimeoutImpl: (value) => { cleared.push(value); },
  }), (error) => error.message === "Windows diagnostics ACL helper could not start."
    && error.cause === failure);
  assert.deepEqual(cleared, [timer]);
});

test("support publication never invokes the local Windows ACL gate", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-support-no-local-acl-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  let called = false;
  const outputPath = path.join(root, "support");
  await publishDiagnosticsExport(exportInput({
    outputPath,
    protectWindowsAcl: async () => { called = true; },
  }));
  assert.equal(called, false);
  assert.notEqual(await readFile(path.join(outputPath, ".catalyst-publication.complete"), "utf8"), "");
});

test("local publication fails closed on history schema or digest drift", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-local-history-invalid-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const invalid = JSON.parse(localHistoryBytes());
  invalid.historicalQueueCompleteness = "exact";
  await assert.rejects(publishLocalDiagnosticsExport(localExportInput({
    outputPath: path.join(root, "invalid"),
    localHistoryBytes: Buffer.from(JSON.stringify(invalid)),
  })), /history is invalid/u);

  const mismatched = localExportInput({ outputPath: path.join(root, "digest") });
  const manifest = JSON.parse(mismatched.collectionManifestBytes);
  manifest.modules.at(-1).sha256 = "0".repeat(64);
  await assert.rejects(publishLocalDiagnosticsExport({
    ...mismatched, collectionManifestBytes: JSON.stringify(manifest),
  }), /does not match local history/u);
  assert.deepEqual(await readdir(root), []);
});

test("export rejects unknown sources and preserves an existing destination", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-self-service-existing-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "existing");
  await mkdir(outputPath);
  await writeFile(path.join(outputPath, "customer.txt"), "keep\n");
  await assert.rejects(publishDiagnosticsExport(exportInput({ outputPath })), /already exists/u);
  assert.equal(await readFile(path.join(outputPath, "customer.txt"), "utf8"), "keep\n");

  await assert.rejects(publishDiagnosticsExport(exportInput({
    outputPath: path.join(root, "unknown-source"),
    sourceAllowlist: ["analysis.json", "observability-bundle-v2.json", "private.log"],
  })), /allowlist/u);
});

test("export rejects insufficient or collection-inconsistent evidence", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-self-service-insufficient-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(publishDiagnosticsExport(exportInput({
    outputPath: path.join(root, "insufficient"),
    analysisBytes: JSON.stringify(analysis({ completeness: "insufficient" })),
  })), /Insufficient core diagnostic evidence/u);

  const bytes = bundleBytes();
  const manifest = collectionManifest(bytes);
  manifest.modules[0].loss = "none";
  await assert.rejects(publishDiagnosticsExport(exportInput({
    outputPath: path.join(root, "inconsistent"),
    collectionManifestBytes: JSON.stringify(manifest),
  })), /does not match the bundle/u);
  assert.deepEqual(await readdir(root), []);
});

test("concurrent exports publish exactly one complete directory without clobbering it", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-self-service-race-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "race-export");
  const firstBundle = bundleBytes();
  const secondBundle = Buffer.from(JSON.stringify({
    errors: [], events: [], manifest: { bundleSchemaVersion: 2, candidate: "second" },
  }));
  const attempts = await Promise.allSettled([
    publishDiagnosticsExport(exportInput({ outputPath, bundleBytes: firstBundle })),
    publishDiagnosticsExport(exportInput({ outputPath, bundleBytes: secondBundle })),
  ]);
  assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(attempts.filter(({ status }) => status === "rejected").length, 1);
  const published = await readFile(path.join(outputPath, "observability-bundle-v2.json"));
  assert.equal(published.equals(firstBundle) || published.equals(secondBundle), true);
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith(".catalyst-diagnostics-export-")),
    [],
  );
});

test("a customer empty directory created in the completion window is never replaced or cleaned", { skip: process.platform === "win32" }, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-self-service-replacement-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "customer-output");
  const displaced = path.join(root, "displaced-owned-output");

  await assert.rejects(publishDiagnosticsExport(exportInput({
    outputPath,
    beforeCompletion: async () => {
      await rename(outputPath, displaced);
      await mkdir(outputPath);
    },
  })), /changed during publication/u);

  assert.deepEqual(await readdir(outputPath), []);
  assert.equal((await lstat(outputPath)).isDirectory(), true);
  assert.equal((await readdir(displaced)).includes(".catalyst-publication.incomplete"), true);
  assert.equal(await readFile(path.join(displaced, ".catalyst-publication.complete"), "utf8"), "");
});

test("a replacement after file reservation receives no diagnostic bytes", { skip: process.platform === "win32" }, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-self-service-reserved-race-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "customer-output");
  const displaced = path.join(root, "displaced-owned-output");

  await assert.rejects(publishDiagnosticsExport(exportInput({
    outputPath,
    beforeWrite: async () => {
      await rename(outputPath, displaced);
      await mkdir(outputPath);
    },
  })), /changed during publication/u);

  assert.deepEqual(await readdir(outputPath), []);
  assert.deepEqual(await readFile(path.join(displaced, "observability-bundle-v2.json")), bundleBytes());
  assert.equal(await readFile(path.join(displaced, ".catalyst-publication.complete"), "utf8"), "");
});

test("same-inode output mutations cannot complete a diagnostics export", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-self-service-content-race-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const races = [
    ["skill-overwrite", "SKILL.md", async (file) => {
      await writeFile(file, Buffer.alloc((await stat(file)).size, 0x78));
    }],
    ["bundle-truncate", "observability-bundle-v2.json", (file) => writeFile(file, "")],
    ["analysis-append", "analysis.json", (file) => appendFile(file, "changed")],
  ];

  for (const [caseName, target, mutate] of races) {
    const outputPath = path.join(root, caseName);
    await assert.rejects(publishDiagnosticsExport(exportInput({
      outputPath,
      beforeCompletion: () => mutate(path.join(outputPath, target)),
    })), /changed before completion/u, caseName);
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

test("rejects a retargeted parent alias and retains only the original incomplete reservation", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-self-service-parent-race-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const first = path.join(root, "first", "nested");
  const second = path.join(root, "second", "nested");
  await Promise.all([mkdir(first, { recursive: true }), mkdir(second, { recursive: true })]);
  const alias = path.join(root, "selected");
  await symlink(path.dirname(first), alias, "dir");
  const outputPath = path.join(alias, "nested", "diagnosis");

  await assert.rejects(publishDiagnosticsExport(exportInput({
    outputPath,
    beforeCompletion: async () => {
      await rm(alias);
      await symlink(path.dirname(second), alias, "dir");
    },
  })), /changed during publication/u);

  assert.equal(
    await readFile(path.join(first, "diagnosis", ".catalyst-publication.complete"), "utf8"),
    "",
  );
  await assert.rejects(lstat(path.join(second, "diagnosis")), { code: "ENOENT" });
});
