import assert from "node:assert/strict";
import {
  mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalDiagnosticsJson } from "./observability-contract.mjs";
import {
  exportLocalDiagnosis,
  prepareDiagnosticsTemporaryRoot,
} from "./diagnostics-export-service.mjs";

const CONTRACT_FIXTURE_URL = new URL("./fixtures/diagnostics-contract-v1.json", import.meta.url);

function mergePatch(target, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return structuredClone(patch);
  const result = target !== null && typeof target === "object" && !Array.isArray(target)
    ? structuredClone(target)
    : {};
  for (const [key, value] of Object.entries(patch)) result[key] = mergePatch(result[key], value);
  return result;
}

function bundle() {
  return {
    errors: [],
    events: [],
    manifest: {
      bundleSchemaVersion: 2,
      corruptErrorRecordCount: 0,
      corruptRecordCount: 0,
      createdAtMs: 1_900_000_000_000,
      environment: { appVersion: "0.2.1-test", arch: "arm64", build: "development", platform: "darwin" },
      errorLogTruncated: false,
      errorRecordCount: 0,
      errorRecordSchemaVersion: 2,
      eventCount: 0,
      eventSchemaVersion: 1,
      eventTimeRange: null,
      evidenceLoss: {
        priorSessions: "unknown",
        queues: {
          "electron.errorLog": { accepted: 0, completeness: "exact", dropped: 0, forwarded: null, persisted: 0, rejected: 0 },
          "electron.observabilityStore": { accepted: 0, completeness: "exact", dropped: 0, forwarded: null, persisted: 0, rejected: 0 },
        },
        schemaVersion: 1,
        scope: "current_diagnostic_session",
      },
      futureSchemaRecordCount: 0,
      limits: { maxFileBytes: 2_097_152, maxRecordBytes: 4_096, maxTotalBytes: 4_194_304 },
      missingErrorGenerations: [],
      missingGenerations: [],
      truncated: false,
    },
  };
}

function collectedBundle(value = bundle()) {
  return {
    status: "collected",
    bundleBytes: Buffer.from(canonicalDiagnosticsJson(value)),
    localHistoryBytes: Buffer.from(canonicalDiagnosticsJson({
      createdAtMs: 1_900_000_000_000,
      errorRecordSchemaVersion: 2,
      errors: [],
      eventSchemaVersion: 1,
      events: [],
      generations: {
        error: ["previous", "current"],
        event: ["previous", "current"],
        missingError: [],
        missingEvent: [],
      },
      historicalBuildCompleteness: "unknown",
      historicalQueueCompleteness: "unknown",
      historySchemaVersion: 1,
      integrity: {
        corruptErrorRecordCount: 0,
        corruptEventRecordCount: 0,
        errorLogTruncated: false,
        eventLogTruncated: false,
        futureEventSchemaRecordCount: 0,
      },
      scope: "retained_local_generations",
    })),
  };
}

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "diagnostics-export-service-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("exclusively publishes a self-contained local diagnosis", async (context) => {
  const root = await fixture(context);
  const outputPath = path.join(root, "published");
  const result = await exportLocalDiagnosis({
    temporaryRoot: root,
    analyzerBuildProvenance: {
      buildCommit: "a".repeat(40),
      protocolVersion: "41",
    },
    collectBundle: async (...args) => {
      assert.deepEqual(args, []);
      return collectedBundle();
    },
    chooseOutputPath: async () => outputPath,
    now: () => 1_900_000_000_000,
    collectionId: () => "00000000-0000-4000-8000-000000000010",
  });
  assert.deepEqual(result, { status: "exported" });
  assert.deepEqual((await readdir(outputPath)).sort(), [
    ".catalyst-publication.complete", ".catalyst-publication.incomplete", "SKILL.md",
    "analysis.json", "collection-manifest.json", "diagnostics-catalog.json",
    "export-manifest.json", "human-instructions.md", "local-diagnostics-history-v1.json",
    "observability-bundle-v2.json",
    "prompt.md", "summary.md",
  ]);
  const manifest = JSON.parse(await readFile(path.join(outputPath, "collection-manifest.json")));
  assert.deepEqual(manifest.modules.map(({ moduleId, loss }) => ({ moduleId, loss })), [
    { moduleId: "observability-bundle-v2", loss: "none" },
    { moduleId: "local-diagnostics-history-v1", loss: "unknown" },
  ]);
  const analysis = JSON.parse(await readFile(path.join(outputPath, "analysis.json")));
  assert.equal(analysis.completeness, "complete");
  assert.equal(analysis.analyzerBuild.buildCommit, "a".repeat(40));
  assert.equal(analysis.analyzerBuild.protocolVersion, "41");
  assert.equal(analysis.inferenceMode, "artifact_only");
  assert.deepEqual(analysis.sourceRevisionExamined, []);
  assert.equal((await readdir(root)).filter((name) => name.startsWith("catalyst-local-diagnosis-")).length, 1);
});

test("exports a producer-shaped Runtime startup-stage support bundle", async (context) => {
  const root = await fixture(context);
  const contract = JSON.parse(await readFile(CONTRACT_FIXTURE_URL, "utf8"));
  const golden = contract.cases.find(({ caseId }) => caseId === "producer-startup-stages");
  assert.ok(golden);
  const startupBundle = mergePatch(contract.baseBundle, golden.mergePatch);
  const outputPath = path.join(root, "published-startup-stages");

  const result = await exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => collectedBundle(startupBundle),
    chooseOutputPath: async () => outputPath,
    now: () => 1_900_000_000_000,
    collectionId: () => "00000000-0000-4000-8000-000000000010",
  });

  assert.deepEqual(result, { status: "exported" });
  const analysis = JSON.parse(await readFile(path.join(outputPath, "analysis.json"), "utf8"));
  assert.equal(analysis.classification, "valid");
  assert.equal(analysis.completeness, "complete");
  assert.equal(analysis.evidence.eventCount, 3);
});

test("cancellation and collection failure retain bounded incomplete evidence", async (context) => {
  const root = await fixture(context);
  const cancelled = await exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => collectedBundle(),
    chooseOutputPath: async () => null,
  });
  assert.deepEqual(cancelled, { status: "cancelled" });
  assert.equal((await readdir(root)).length, 1);

  const failed = await exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => ({ status: "failed", code: "diagnostics_export_failed" }),
    chooseOutputPath: async () => path.join(root, "must-not-exist"),
  });
  assert.deepEqual(failed, { status: "failed", code: "diagnostics_export_failed" });
  assert.equal((await readdir(root)).length, 2);
});

test("rejects an insufficient core bundle before path selection or publication", async (context) => {
  const root = await fixture(context);
  let pathSelected = false;
  const future = bundle();
  future.manifest.bundleSchemaVersion = 3;
  const result = await exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => collectedBundle(future),
    chooseOutputPath: async () => {
      pathSelected = true;
      return path.join(root, "must-not-exist");
    },
  });
  assert.deepEqual(result, { status: "failed", code: "diagnostics_export_failed" });
  assert.equal(pathSelected, false);
  assert.equal((await readdir(root)).length, 1);
});

test("temporary collection replacement before collection cannot receive diagnostic bytes", async (context) => {
  const root = await fixture(context);
  let replacement = null;
  let displaced = null;
  await assert.rejects(exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => {
      const name = (await readdir(root)).find((entry) => entry.startsWith("catalyst-local-diagnosis-"));
      replacement = path.join(root, name);
      displaced = `${replacement}-displaced`;
      await rename(replacement, displaced);
      await mkdir(replacement);
      return collectedBundle();
    },
    chooseOutputPath: async () => path.join(root, "must-not-exist"),
  }), /changed identity/u);

  assert.deepEqual(await readdir(replacement), []);
  assert.equal((await readdir(displaced)).includes(".catalyst-publication.incomplete"), true);
});

test("temporary collection rejects a retargeted root alias", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await fixture(context);
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  await Promise.all([mkdir(first), mkdir(second)]);
  const alias = path.join(root, "selected");
  await symlink(first, alias, "dir");

  await assert.rejects(exportLocalDiagnosis({
    temporaryRoot: alias,
    collectBundle: async () => {
      await rm(alias);
      await symlink(second, alias, "dir");
      return collectedBundle();
    },
    chooseOutputPath: async () => path.join(root, "must-not-exist"),
  }), /root changed during diagnostics collection/u);

  assert.equal((await readdir(first)).filter((name) => name.startsWith("catalyst-local-diagnosis-")).length, 1);
  assert.deepEqual(await readdir(second), []);
});

test("temporary collection capacity refuses new work without removing retained evidence", async (context) => {
  const root = await fixture(context);
  for (let index = 0; index < 16; index += 1) {
    assert.deepEqual(await exportLocalDiagnosis({
      temporaryRoot: root,
      collectBundle: async () => ({ status: "failed", code: "diagnostics_export_failed" }),
      chooseOutputPath: async () => path.join(root, `unused-${index}`),
    }), { status: "failed", code: "diagnostics_export_failed" });
  }
  await assert.rejects(exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => {
      throw new Error("must not collect beyond capacity");
    },
    chooseOutputPath: async () => path.join(root, "unused-overflow"),
  }), /capacity is exhausted/u);
  assert.equal((await readdir(root)).length, 16);
});

test("temporary collection reserves the hard cap before concurrent collection awaits", async (context) => {
  const root = await fixture(context);
  const attempts = Array.from({ length: 17 }, (_, index) => exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => ({ status: "failed", code: "diagnostics_export_failed" }),
    chooseOutputPath: async () => path.join(root, `unused-${index}`),
  }));
  const results = await Promise.allSettled(attempts);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 16);
  assert.equal(results.filter(({ status }) => status === "rejected").length, 1);
  assert.match(results.find(({ status }) => status === "rejected").reason.message, /capacity is exhausted/u);
  assert.equal((await readdir(root)).length, 16);
});

test("private diagnostics root leaves large unrelated parent temp clutter unscanned", async (context) => {
  const parent = await fixture(context);
  await Promise.all(Array.from({ length: 128 }, (_, index) => (
    writeFile(path.join(parent, `unrelated-${index}`), "unrelated")
  )));
  const root = await prepareDiagnosticsTemporaryRoot(parent);

  const result = await exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => ({ status: "failed", code: "diagnostics_export_failed" }),
    chooseOutputPath: async () => path.join(parent, "unused"),
  });

  assert.deepEqual(result, { status: "failed", code: "diagnostics_export_failed" });
  assert.equal(path.dirname(root), await realpath(parent));
  assert.equal((await readdir(parent)).filter((name) => name.startsWith("unrelated-")).length, 128);
  assert.equal((await readdir(root)).length, 1);
});

test("private diagnostics root fails closed on unexpected entry overflow", async (context) => {
  const parent = await fixture(context);
  const root = await prepareDiagnosticsTemporaryRoot(parent);
  await Promise.all(Array.from({ length: 17 }, (_, index) => (
    writeFile(path.join(root, `unexpected-${index}`), "unexpected")
  )));
  let collected = false;

  await assert.rejects(exportLocalDiagnosis({
    temporaryRoot: root,
    collectBundle: async () => { collected = true; return collectedBundle(); },
    chooseOutputPath: async () => path.join(parent, "unused"),
  }), /unexpected entries|inspection limit/u);

  assert.equal(collected, false);
  assert.equal((await readdir(root)).length, 17);
});
