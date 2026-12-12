import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  canonicalDiagnosticsJson,
  createEvidenceLossCounter,
  diagnosticsCollectionCompleteness,
  DIAGNOSTICS_ARTIFACT_CONTRACT_VERSION,
  DIAGNOSTICS_BUNDLE_SCHEMA_VERSION,
  DIAGNOSTICS_COLLECTION_MODULE,
  DIAGNOSTICS_COLLECTION_PROFILE,
  DIAGNOSTICS_ERROR_RECORD_SCHEMA_VERSION,
  DIAGNOSTICS_EVENT_SCHEMA_VERSION,
  DIAGNOSTICS_LOSS_QUEUE_IDS,
  escapeUntrustedDiagnosticMarkdown,
  LIFECYCLE_EVENT_CODES,
  LIFECYCLE_EVENT_NAMES,
  LIFECYCLE_TERMINALS,
  LOCAL_DIAGNOSTICS_HISTORY_MODULE,
  LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION,
  lifecycleTerminal,
  matchesLifecycleTerminalTuple,
  projectSupportErrorRecord,
  validateDiagnosticsCollectionManifest,
  validateLocalDiagnosticsHistory,
} from "./observability-contract.mjs";

const CONTRACT_FIXTURE_URL = new URL("./fixtures/diagnostics-contract-v1.json", import.meta.url);

test("maps every frozen lifecycle terminal to one exact schema tuple", () => {
  assert.deepEqual(Object.keys(LIFECYCLE_TERMINALS), [
    "waitDetached",
    "lateResultDiscarded",
    "publicationSuppressed",
    "handlerTaskAborted",
    "cancelRequested",
    "operationCancelled",
    "processTreeForceStopped",
    "staleGenerationDiscarded",
  ]);
  for (const [terminal, tuple] of Object.entries(LIFECYCLE_TERMINALS)) {
    assert.equal(lifecycleTerminal(terminal), tuple);
    assert.equal(LIFECYCLE_EVENT_NAMES.includes(tuple.name), true);
    assert.equal(LIFECYCLE_EVENT_CODES.includes(tuple.code), true);
  }
  assert.equal(lifecycleTerminal("cancelled"), null);
  assert.equal(matchesLifecycleTerminalTuple({
    kind: "lifecycle", name: "waitDetached", outcome: "succeeded", code: "wait_detached",
  }), true);
  assert.equal(matchesLifecycleTerminalTuple({
    kind: "lifecycle", name: "waitDetached", outcome: "failed", code: "operation_cancelled",
  }), false);
  assert.equal(matchesLifecycleTerminalTuple({
    kind: "lifecycle", name: "rendererCrash", outcome: "failed", code: "wait_detached",
  }), false);
});

test("bounds process-local loss without inventing persistence or wrapping", () => {
  const relay = createEvidenceLossCounter();
  relay.accept(2);
  relay.forward();
  relay.drop();
  relay.reject();
  relay.accept(Number.MAX_SAFE_INTEGER);
  assert.deepEqual(relay.snapshot("lower_bound"), {
    accepted: 0x7fff_ffff,
    forwarded: 1,
    persisted: null,
    dropped: 1,
    rejected: 1,
    completeness: "lower_bound",
  });
  assert.equal(relay.persist(), false);
});

test("freezes the bundle, collection, and fixed loss-owner contract", async () => {
  const fixture = JSON.parse(await readFile(CONTRACT_FIXTURE_URL, "utf8"));
  assert.equal(DIAGNOSTICS_ARTIFACT_CONTRACT_VERSION, 1);
  assert.equal(DIAGNOSTICS_BUNDLE_SCHEMA_VERSION, 2);
  assert.equal(DIAGNOSTICS_EVENT_SCHEMA_VERSION, 1);
  assert.equal(DIAGNOSTICS_ERROR_RECORD_SCHEMA_VERSION, 2);
  assert.equal(LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION, 1);
  assert.equal(LOCAL_DIAGNOSTICS_HISTORY_MODULE, "local-diagnostics-history-v1");
  assert.equal(DIAGNOSTICS_COLLECTION_PROFILE, "bundle-v2-analysis");
  assert.equal(DIAGNOSTICS_COLLECTION_MODULE, "observability-bundle-v2");
  assert.deepEqual(DIAGNOSTICS_LOSS_QUEUE_IDS, [
    "electron.preStoreObservability",
    "electron.observabilityStore",
    "electron.errorLog",
    "electron.preconfiguredErrors",
    "electron.backendEarlyDelivery",
    "electron.operationContexts",
    "localBackend.runtimeObserver",
    "localBackend.runtimeRelay",
    "localBackend.stdioDiagnostic",
    "localBackend.runtimeSequence",
  ]);
  assert.equal(validateDiagnosticsCollectionManifest(fixture.collectionManifest), true);
  assert.equal(diagnosticsCollectionCompleteness(fixture.collectionManifest), "complete");

  const unknownModule = structuredClone(fixture.collectionManifest);
  unknownModule.modules.push({
    moduleId: "future-safe-module",
    status: "not_requested",
    schemaVersion: null,
    sha256: null,
    bytes: null,
    loss: "unknown",
  });
  assert.equal(validateDiagnosticsCollectionManifest(unknownModule), true);
  assert.equal(diagnosticsCollectionCompleteness(unknownModule), "complete");

  const unavailable = structuredClone(fixture.collectionManifest);
  unavailable.modules[0] = {
    ...unavailable.modules[0], status: "unavailable", schemaVersion: null,
    sha256: null, bytes: null, loss: "unknown",
  };
  assert.equal(diagnosticsCollectionCompleteness(unavailable), "insufficient");
});

test("freezes the exact local retained-history envelope", () => {
  const history = {
    createdAtMs: 1_900_000_000_000,
    errorRecordSchemaVersion: 2,
    errors: [],
    eventSchemaVersion: 1,
    events: [],
    generations: {
      error: ["previous", "current"],
      event: ["previous", "current"],
      missingError: ["store"],
      missingEvent: ["previous"],
    },
    historicalBuildCompleteness: "unknown",
    historicalQueueCompleteness: "unknown",
    historySchemaVersion: 1,
    integrity: {
      corruptErrorRecordCount: 1,
      corruptEventRecordCount: 2,
      errorLogTruncated: true,
      eventLogTruncated: false,
      futureEventSchemaRecordCount: 3,
    },
    scope: "retained_local_generations",
  };
  const validators = { validateError: () => true, validateEvent: () => true };
  assert.equal(validateLocalDiagnosticsHistory(history, validators), true);
  assert.equal(validateLocalDiagnosticsHistory({ ...history, customerPath: "/private" }, validators), false);
  assert.equal(validateLocalDiagnosticsHistory({
    ...history, historicalQueueCompleteness: "exact",
  }, validators), false);
  assert.equal(validateLocalDiagnosticsHistory(history), false);
});

test("keeps support projection structured and neutralizes untrusted presentation text", async () => {
  const raw = await readFile(CONTRACT_FIXTURE_URL, "utf8");
  const fixture = JSON.parse(raw);
  assert.equal(canonicalDiagnosticsJson(fixture), raw.replaceAll("\r\n", "\n"));
  assert.deepEqual(fixture.cases.map(({ caseId }) => caseId), [
    "normal", "producer-startup-stages", "corrupt", "future", "truncated", "loss", "malicious-text",
  ]);
  const malicious = fixture.cases.at(-1);
  assert.deepEqual(
    malicious.mergePatch.errors.map(projectSupportErrorRecord),
    malicious.expected.supportErrors,
  );
  assert.equal(
    escapeUntrustedDiagnosticMarkdown(malicious.untrustedMarkdown),
    malicious.expected.escapedMarkdown,
  );
  assert.throws(
    () => canonicalDiagnosticsJson(JSON.parse('{"__proto__":{"polluted":true}}')),
    /Unsafe JSON key/u,
  );
  assert.deepEqual(projectSupportErrorRecord({
    timestamp: "2026-08-21T00:00:00.000Z",
    level: "error",
    source: "runtime",
    operation: "runtime.request",
    code: "runtime_failed",
    diagnostic: { rawCode: "SYNTHETIC_ACCOUNT_IDENTIFIER_123" },
  }), {
    timestamp: "2026-08-21T00:00:00.000Z",
    level: "error",
    source: "runtime",
    operation: "runtime.request",
    code: "runtime_failed",
  });
});
