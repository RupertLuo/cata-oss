import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import {
  DIAGNOSTICS_BUNDLE_MAX_BYTES,
  OBSERVABILITY_FILE_MAX_BYTES,
  OBSERVABILITY_QUEUE_CAPACITY,
  OBSERVABILITY_RECORD_MAX_BYTES,
  OBSERVABILITY_RELATIVE_DIRECTORY,
  OBSERVABILITY_TOTAL_MAX_BYTES,
  openObservabilityStore,
  validateObservabilityEventInput,
} from "./observability-store.mjs";

const SESSION = "00000000-0000-4000-8000-000000000001";
const PROCESS = "00000000-0000-4000-8000-000000000002";
const OTHER_SESSION = "00000000-0000-4000-8000-000000000003";
const SAFE_ERROR_CONTRACT = JSON.parse(readFileSync(
  new URL("../../../crates/local-api/tests/fixtures/safe-error-contract.json", import.meta.url),
  "utf8",
));

function event(overrides = {}) {
  return {
    schemaVersion: 1,
    recordedAtMs: 1_800_000_000_000,
    diagnosticSessionId: SESSION,
    processRole: "electron",
    processInstanceId: PROCESS,
    navigationGeneration: null,
    navigationId: null,
    serviceGeneration: null,
    serviceInstanceId: null,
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

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-observability-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("validates the exact schema 1 allowlist and bounded enum fields", () => {
  assert.equal(validateObservabilityEventInput(event()), true);
  assert.equal(validateObservabilityEventInput({ ...event(), payload: "customer text" }), false);
  assert.equal(validateObservabilityEventInput(event({ name: "arbitrary" })), false);
  assert.equal(validateObservabilityEventInput(event({ outcome: "cancelled", code: "cancelled" })), true);
  assert.equal(validateObservabilityEventInput(event({
    name: "waitDetached", outcome: "succeeded", code: "wait_detached",
  })), true);
  assert.equal(validateObservabilityEventInput(event({
    name: "waitDetached", outcome: "failed", code: "operation_cancelled",
  })), false);
  assert.equal(validateObservabilityEventInput(event({
    name: "rendererCrash", outcome: "failed", code: "wait_detached",
  })), false);
  assert.equal(validateObservabilityEventInput(event({ name: "localApiMeetingMutation" })), true);
  assert.equal(validateObservabilityEventInput(event({ name: "authorityExpired" })), true);
  assert.equal(validateObservabilityEventInput(event({ operationId: "/customer/path" })), false);
  assert.equal(validateObservabilityEventInput(event({ durationMs: -1 })), false);
  assert.doesNotThrow(() => assert.equal(validateObservabilityEventInput(new Proxy({}, {
    ownKeys() { throw new Error("hostile"); },
  })), false));
});

test("writes private bounded NDJSON under the isolated observability directory", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root);
  assert.equal(store.write(event()), true);
  assert.deepEqual(await store.close(), { accepted: 1, persisted: 1, dropped: 0, rejected: 0 });

  const directory = path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY);
  const manifest = JSON.parse(await readFile(path.join(directory, "store-manifest.json"), "utf8"));
  const stored = (await readFile(path.join(directory, "events.ndjson"), "utf8")).trim();
  assert.equal(JSON.parse(stored).name, "electronReady");
  assert.equal(manifest.maxRecordBytes, OBSERVABILITY_RECORD_MAX_BYTES);
  assert.equal(manifest.maxFileBytes, OBSERVABILITY_FILE_MAX_BYTES);
  assert.equal(manifest.maxTotalBytes, OBSERVABILITY_TOTAL_MAX_BYTES);
  if (process.platform !== "win32") {
    assert.equal((await lstat(directory)).mode & 0o777, 0o700);
    assert.equal((await lstat(path.join(directory, "events.ndjson"))).mode & 0o777, 0o600);
  }
});

test("rejects invalid input and bounds the in-memory queue without throwing", async (context) => {
  const root = await fixture(context);
  const blockedRoot = path.join(root, "blocked");
  await writeFile(blockedRoot, "not-a-directory");
  const store = openObservabilityStore(blockedRoot);
  assert.equal(store.write({ arbitrary: true }), false);
  for (let index = 0; index < OBSERVABILITY_QUEUE_CAPACITY; index += 1) {
    assert.equal(store.write(event({ recordedAtMs: index })), true);
  }
  assert.equal(store.write(event()), false);
  const result = await store.close();
  assert.equal(result.accepted, OBSERVABILITY_QUEUE_CAPACITY);
  assert.equal(result.persisted, 0);
  assert.equal(result.dropped, OBSERVABILITY_QUEUE_CAPACITY);
  assert.equal(result.rejected, 2);
});

test("permission-denied storage drops diagnostics without changing the caller", async (context) => {
  if (process.platform === "win32") return context.skip("POSIX permission contract");
  const root = await fixture(context);
  await chmod(root, 0o000);
  try {
    const store = openObservabilityStore(root);
    assert.equal(store.write(event()), true);
    assert.deepEqual(await store.close(), { accepted: 1, persisted: 0, dropped: 1, rejected: 0 });
  } finally {
    await chmod(root, 0o700);
  }
});

test("refuses a symlinked diagnostics directory and leaves its target untouched", async (context) => {
  const root = await fixture(context);
  const outside = await mkdtemp(path.join(os.tmpdir(), "catalyst-observability-outside-"));
  context.after(() => rm(outside, { force: true, recursive: true }));
  if (process.platform !== "win32") await chmod(outside, 0o755);
  const outsideMode = (await lstat(outside)).mode & 0o777;
  await symlink(outside, path.join(root, "diagnostics"));
  const store = openObservabilityStore(root);
  assert.equal(store.write(event()), true);
  assert.deepEqual(await store.close(), { accepted: 1, persisted: 0, dropped: 1, rejected: 0 });
  await assert.rejects(lstat(path.join(outside, "observability-v1")), { code: "ENOENT" });
  assert.equal((await lstat(outside)).mode & 0o777, outsideMode);
});

test("refuses a hard-linked event generation without deleting either name", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root);
  assert.equal(store.write(event()), true);
  await store.flush();
  const current = path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY, "events.ndjson");
  const outsideName = path.join(root, "linked-evidence.ndjson");
  await link(current, outsideName);
  const original = await readFile(outsideName, "utf8");

  assert.equal(store.write(event({ recordedAtMs: 2 })), true);
  const closed = await store.close();
  assert.equal(closed.dropped, 1);
  assert.equal(await readFile(outsideName, "utf8"), original);
  assert.equal((await lstat(current)).nlink, 2);
  assert.equal((await lstat(outsideName)).nlink, 2);
});

test("persists eight queued records through one durability barrier", async (context) => {
  const root = await fixture(context);
  let barriers = 0;
  const store = openObservabilityStore(root, {
    syncHandle: async (handle) => {
      barriers += 1;
      await handle.datasync();
    },
  });
  for (let index = 0; index < 8; index += 1) {
    assert.equal(store.write(event({ recordedAtMs: index })), true);
  }

  assert.deepEqual(await store.close(), { accepted: 8, persisted: 8, dropped: 0, rejected: 0 });
  assert.equal(barriers, 1);
  const records = (await readFile(
    path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY, "events.ndjson"),
    "utf8",
  )).trim().split("\n");
  assert.equal(records.length, 8);
});

test("drops a batch on ENOSPC without throwing or retrying", async (context) => {
  const root = await fixture(context);
  let barriers = 0;
  const store = openObservabilityStore(root, {
    syncHandle: async () => {
      barriers += 1;
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  });
  for (let index = 0; index < 8; index += 1) {
    assert.doesNotThrow(() => assert.equal(store.write(event({ recordedAtMs: index })), true));
  }

  assert.deepEqual(await store.close(), { accepted: 8, persisted: 0, dropped: 8, rejected: 0 });
  assert.equal(barriers, 1);
});

test("bounds fallback output during repeated disk failures with blocked stderr", async (context) => {
  const root = await fixture(context);
  const stderr = new Writable({ highWaterMark: 256, write() {} });
  context.after(() => stderr.destroy());
  context.mock.getter(process, "stderr", () => stderr);
  const store = openObservabilityStore(root, {
    syncHandle: async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  });
  context.after(() => store.close());
  for (let index = 0; index < 64; index += 1) {
    assert.equal(store.write(event({ recordedAtMs: index })), true);
    await store.flush();
  }
  assert.deepEqual(await store.close(), { accepted: 64, persisted: 0, dropped: 64, rejected: 0 });
  assert.ok(stderr.writableLength <= stderr.writableHighWaterMark + 128,
    `fallback buffered ${stderr.writableLength} bytes despite stderr backpressure`);
});

test("publishes the store manifest atomically and recovers after staging sync failure", async (context) => {
  const root = await fixture(context);
  const interrupted = openObservabilityStore(root, {
    syncManifestHandle: async () => {
      throw Object.assign(new Error("interrupted manifest sync"), { code: "EIO" });
    },
  });
  assert.equal(interrupted.write(event()), true);
  assert.deepEqual(
    await interrupted.close(),
    { accepted: 1, persisted: 0, dropped: 1, rejected: 0 },
  );
  const directory = path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY);
  await assert.rejects(lstat(path.join(directory, "store-manifest.json")), { code: "ENOENT" });
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.startsWith(".store-manifest-")),
    [],
  );

  const recovered = openObservabilityStore(root);
  assert.equal(recovered.write(event()), true);
  assert.deepEqual(
    await recovered.close(),
    { accepted: 1, persisted: 1, dropped: 0, rejected: 0 },
  );
  assert.equal(
    JSON.parse(await readFile(path.join(directory, "store-manifest.json"), "utf8")).schemaVersion,
    1,
  );
});

test("recovers manifest publication interrupted before or after the no-clobber link", async (context) => {
  for (const point of ["before-link", "after-link"]) {
    const root = await fixture(context);
    await openObservabilityStore(root).close();
    const directory = path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY);
    const manifest = path.join(directory, "store-manifest.json");
    const staging = path.join(directory, ".store-manifest.staging");
    if (point === "before-link") await rename(manifest, staging);
    else await link(manifest, staging);

    const recovered = openObservabilityStore(root);
    assert.equal(recovered.write(event()), true);
    assert.deepEqual(
      await recovered.close(),
      { accepted: 1, persisted: 1, dropped: 0, rejected: 0 },
      point,
    );
    await assert.rejects(lstat(staging), { code: "ENOENT" });
    assert.equal((await lstat(manifest)).nlink, 1);
  }
});

test("rotates into exactly current and previous generations at the two MiB cap", async (context) => {
  const root = await fixture(context);
  await openObservabilityStore(root).close();
  const directory = path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY);
  await writeFile(
    path.join(directory, "events.ndjson"),
    Buffer.alloc(OBSERVABILITY_FILE_MAX_BYTES - 1, "x"),
    { mode: 0o600 },
  );
  const store = openObservabilityStore(root);
  assert.equal(store.write(event()), true);
  await store.close();
  const current = await lstat(path.join(directory, "events.ndjson"));
  const previous = await lstat(path.join(directory, "events.previous.ndjson"));
  assert.ok(current.size <= OBSERVABILITY_FILE_MAX_BYTES);
  assert.ok(previous.size <= OBSERVABILITY_FILE_MAX_BYTES);
  assert.ok(current.size + previous.size <= OBSERVABILITY_TOTAL_MAX_BYTES);
});

test("exports a strict single JSON bundle while ignoring corrupt and future records", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root, { now: () => 1_900_000_000_000 });
  assert.equal(store.write(event()), true);
  await store.flush();
  const current = path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY, "events.ndjson");
  await writeFile(current, [
    `${JSON.stringify(event())}\n`,
    `${JSON.stringify({ schemaVersion: 2, private: "must-not-export" })}\n`,
    `${JSON.stringify(event({
      name: "waitDetached", outcome: "failed", code: "operation_cancelled",
    }))}\n`,
    "not-json\n",
  ].join(""), { flag: "a" });
  const target = path.join(root, "support-bundle.json");
  assert.deepEqual(await store.exportBundle({
    target,
    diagnosticSessionId: SESSION,
    environment: {
      appVersion: "0.2.1",
      platform: "darwin",
      arch: "arm64",
      build: "development",
      observabilityMode: "detailed",
    },
  }), { status: "exported" });
  const bundle = JSON.parse(await readFile(target, "utf8"));
  assert.equal(bundle.manifest.bundleSchemaVersion, 2);
  assert.equal(bundle.events.length, 2);
  assert.equal(bundle.manifest.corruptRecordCount, 2);
  assert.equal(bundle.manifest.futureSchemaRecordCount, 1);
  assert.equal(bundle.manifest.truncated, true);
  assert.equal(bundle.manifest.createdAtMs, 1_900_000_000_000);
  assert.deepEqual(bundle.manifest.evidenceLoss.queues["electron.observabilityStore"], {
    accepted: 1,
    forwarded: null,
    persisted: 1,
    dropped: 0,
    rejected: 0,
    completeness: "exact",
  });
  assert.doesNotMatch(JSON.stringify(bundle), /must-not-export|not-json|support-bundle/u);
  assert.equal((await readFile(current, "utf8")).includes("must-not-export"), true);
});

test("collects bounded bundle bytes without a target path", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root, { now: () => 1_900_000_000_000 });
  assert.equal(store.write(event()), true);

  const result = await store.collectBundle({
    diagnosticSessionId: SESSION,
    environment: {
      appVersion: "0.2.1",
      platform: "darwin",
      arch: "arm64",
      build: "development",
    },
  });

  assert.equal(result.status, "collected");
  assert.equal(Buffer.isBuffer(result.bundleBytes), true);
  assert.ok(result.bundleBytes.length > 0);
  assert.ok(result.bundleBytes.length <= DIAGNOSTICS_BUNDLE_MAX_BYTES);
  assert.equal(JSON.parse(result.bundleBytes).events.length, 1);
  assert.equal(Buffer.isBuffer(result.localHistoryBytes), true);
  const history = JSON.parse(result.localHistoryBytes);
  assert.equal(history.historySchemaVersion, 1);
  assert.equal(history.historicalBuildCompleteness, "unknown");
  assert.equal(history.historicalQueueCompleteness, "unknown");
  assert.deepEqual((await readdir(root)).sort(), ["diagnostics"]);
});

test("collection cut excludes and defers events written while immutable bytes are read", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root, { now: () => 1_900_000_000_000 });
  assert.equal(store.write(event({ recordedAtMs: 1 })), true);
  const cut = store.beginCollectionCut();
  assert.equal(store.write(event({ recordedAtMs: 2 })), true);

  const collected = await cut.collectBundle({
    diagnosticSessionId: SESSION,
    environment: { appVersion: "0.2.1", platform: "darwin", arch: "arm64", build: "development" },
  });
  const bundle = JSON.parse(collected.bundleBytes);
  assert.deepEqual(bundle.events.map(({ recordedAtMs }) => recordedAtMs), [1]);
  assert.equal(bundle.manifest.evidenceLoss.queues["electron.observabilityStore"].accepted, 1);

  await cut.release();
  await store.flush();
  const next = await store.collectBundle({
    diagnosticSessionId: SESSION,
    environment: { appVersion: "0.2.1", platform: "darwin", arch: "arm64", build: "development" },
  });
  assert.deepEqual(JSON.parse(next.bundleBytes).events.map(({ recordedAtMs }) => recordedAtMs), [1, 2]);
  assert.equal(JSON.parse(next.bundleBytes).manifest.evidenceLoss
    .queues["electron.observabilityStore"].accepted, 2);
});

test("collection cut bounds deferred writes without charging the current snapshot", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root);
  const cut = store.beginCollectionCut();
  for (let index = 0; index < OBSERVABILITY_QUEUE_CAPACITY; index += 1) {
    assert.equal(store.write(event({ recordedAtMs: index })), true);
  }
  assert.equal(store.write(event({ recordedAtMs: OBSERVABILITY_QUEUE_CAPACITY })), false);
  assert.equal(store.hasCapacity(), false);

  const collected = await cut.collectBundle({
    diagnosticSessionId: SESSION,
    environment: { appVersion: "0.2.1", platform: "darwin", arch: "arm64", build: "development" },
  });
  const current = JSON.parse(collected.bundleBytes);
  assert.equal(current.events.length, 0);
  assert.equal(current.manifest.evidenceLoss.queues["electron.observabilityStore"].accepted, 0);
  assert.equal(current.manifest.evidenceLoss.queues["electron.observabilityStore"].rejected, 0);

  await cut.release();
  assert.deepEqual(await store.close(), {
    accepted: OBSERVABILITY_QUEUE_CAPACITY,
    persisted: OBSERVABILITY_QUEUE_CAPACITY,
    dropped: 0,
    rejected: 1,
  });
});

test("oversized local history fails local mode without blocking a valid support bundle", async (context) => {
  const root = await fixture(context);
  const maximumBytes = 8 * 1024;
  const store = openObservabilityStore(root, {
    diagnosticsBundleMaxBytes: maximumBytes,
    now: () => 1_900_000_000_000,
  });
  assert.equal(store.write(event({ recordedAtMs: 1 })), true);
  for (let index = 0; index < 40; index += 1) {
    assert.equal(store.write(event({
      diagnosticSessionId: OTHER_SESSION,
      recordedAtMs: index + 2,
    })), true);
  }

  const input = {
    diagnosticSessionId: SESSION,
    environment: { appVersion: "0.2.1", platform: "darwin", arch: "arm64", build: "development" },
  };
  const supportCut = store.beginCollectionCut();
  const support = await supportCut.collectBundle(input, "support");
  assert.equal(support.status, "collected");
  assert.ok(support.bundleBytes.length < maximumBytes);
  assert.equal(Object.hasOwn(support, "localHistoryBytes"), false);
  assert.deepEqual(JSON.parse(support.bundleBytes).events.map(({ recordedAtMs }) => recordedAtMs), [1]);
  await supportCut.release();

  const localCut = store.beginCollectionCut();
  assert.deepEqual(
    await localCut.collectBundle(input, "local"),
    { status: "failed", code: "diagnostics_export_failed" },
  );
  await localCut.release();
  await store.close();
});

test("collects retained events and revalidated privacy-projected errors across sessions", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root, { now: () => 1_900_000_000_000 });
  assert.equal(store.write(event()), true);
  assert.equal(store.write(event({ diagnosticSessionId: OTHER_SESSION })), true);
  const result = await store.collectBundle({
    diagnosticSessionId: SESSION,
    environment: { appVersion: "0.2.1", platform: "darwin", arch: "arm64", build: "development" },
    errorSnapshot: {
      schemaVersion: 1,
      recordSchemaVersion: 2,
      records: [SESSION, OTHER_SESSION].map((diagnosticSessionId, index) => ({
        timestamp: `2026-08-2${index + 1}T00:00:00.000Z`,
        ...SAFE_ERROR_CONTRACT.expectedRendererRecord,
        context: {
          diagnosticSessionId,
          navigationGeneration: 0,
          navigationId: null,
          processInstanceId: PROCESS,
          serviceGeneration: 0,
          serviceInstanceId: null,
          operationId: null,
        },
      })),
      corruptRecordCount: 0,
      missingGenerations: [],
      truncated: false,
      writer: {
        accepted: 2, forwarded: null, persisted: 2, dropped: 0, rejected: 0,
        completeness: "exact",
      },
    },
  });
  assert.equal(result.status, "collected");
  const support = JSON.parse(result.bundleBytes);
  const history = JSON.parse(result.localHistoryBytes);
  assert.deepEqual(support.events.map(({ diagnosticSessionId }) => diagnosticSessionId), [SESSION]);
  assert.deepEqual(history.events.map(({ diagnosticSessionId }) => diagnosticSessionId), [SESSION, OTHER_SESSION]);
  assert.deepEqual(history.errors.map(({ context }) => context.diagnosticSessionId), [SESSION, OTHER_SESSION]);
  for (const error of history.errors) {
    assert.equal(Object.hasOwn(error, "message"), false);
    assert.equal(Object.hasOwn(error, "action"), false);
    assert.equal(Object.hasOwn(error, "diagnostic"), false);
  }
  assert.doesNotMatch(JSON.stringify(history.errors), /rawCode|\/private/u);
});

test("exports exact current-session loss without accepting dynamic queue fields", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root);
  assert.equal(store.write(event()), true);
  assert.equal(store.write(event({ diagnosticSessionId: OTHER_SESSION })), true);
  const environment = {
    appVersion: "0.2.1",
    platform: "darwin",
    arch: "arm64",
    build: "development",
  };
  const target = path.join(root, "loss-bundle.json");
  const evidenceLoss = {
    schemaVersion: 1,
    scope: "current_diagnostic_session",
    priorSessions: "unknown",
    queues: {
      "electron.preStoreObservability": {
        accepted: 2,
        forwarded: 1,
        persisted: null,
        dropped: 1,
        rejected: 0,
        completeness: "exact",
      },
    },
  };
  const errorSnapshot = {
    schemaVersion: 1,
    recordSchemaVersion: 2,
    records: [{
      timestamp: "2026-08-21T00:00:00.000Z",
      ...SAFE_ERROR_CONTRACT.expectedRendererRecord,
      context: {
        diagnosticSessionId: SESSION,
        navigationGeneration: 0,
        navigationId: null,
        processInstanceId: PROCESS,
        serviceGeneration: 0,
        serviceInstanceId: null,
        operationId: null,
      },
    }, {
      timestamp: "2026-08-20T00:00:00.000Z",
      ...SAFE_ERROR_CONTRACT.expectedRendererRecord,
      context: {
        diagnosticSessionId: OTHER_SESSION,
        navigationGeneration: 0,
        navigationId: null,
        processInstanceId: PROCESS,
        serviceGeneration: 0,
        serviceInstanceId: null,
        operationId: null,
      },
    }, {
      timestamp: "2026-08-19T00:00:00.000Z",
      ...SAFE_ERROR_CONTRACT.expectedRendererRecord,
    }],
    corruptRecordCount: 1,
    missingGenerations: ["previous"],
    truncated: true,
    writer: {
      accepted: 2,
      forwarded: null,
      persisted: 1,
      dropped: 1,
      rejected: 0,
      completeness: "exact",
    },
  };
  assert.deepEqual(
    await store.exportBundle({
      target,
      diagnosticSessionId: SESSION,
      environment,
      evidenceLoss,
      errorSnapshot,
    }),
    { status: "exported" },
  );
  const bundle = JSON.parse(await readFile(target, "utf8"));
  assert.deepEqual(bundle.events.map((candidate) => candidate.diagnosticSessionId), [SESSION]);
  assert.deepEqual(
    bundle.manifest.evidenceLoss.queues["electron.preStoreObservability"],
    evidenceLoss.queues["electron.preStoreObservability"],
  );
  assert.deepEqual(bundle.errors, [{
    timestamp: "2026-08-21T00:00:00.000Z",
    level: "error",
    source: "runtime",
    operation: "local-api.post",
    status: 503,
    code: "auth_server_unavailable",
    retryable: true,
    context: {
      diagnosticSessionId: SESSION,
      navigationGeneration: 0,
      navigationId: null,
      processInstanceId: PROCESS,
      serviceGeneration: 0,
      serviceInstanceId: null,
      operationId: null,
    },
  }]);
  assert.equal(Object.hasOwn(bundle.errors[0], "diagnostic"), false);
  assert.doesNotMatch(JSON.stringify(bundle.errors), /rawCode|message|action|Cata authentication/u);
  assert.equal(bundle.manifest.errorRecordCount, 1);
  assert.equal(bundle.manifest.corruptErrorRecordCount, 1);
  assert.deepEqual(bundle.manifest.missingErrorGenerations, ["previous"]);
  assert.equal(bundle.manifest.errorLogTruncated, true);
  assert.deepEqual(
    bundle.manifest.evidenceLoss.queues["electron.errorLog"],
    errorSnapshot.writer,
  );
  assert.deepEqual(await store.exportBundle({
    target: path.join(root, "invalid-loss.json"),
    diagnosticSessionId: SESSION,
    environment,
    evidenceLoss: {
      ...evidenceLoss,
      queues: { "customer/path": evidenceLoss.queues["electron.preStoreObservability"] },
    },
  }), { status: "failed", code: "diagnostics_export_failed" });
  assert.deepEqual(await store.exportBundle({
    target: path.join(root, "invalid-errors.json"),
    diagnosticSessionId: SESSION,
    environment,
    errorSnapshot: { customerPath: "/private/path" },
  }), { status: "failed", code: "diagnostics_export_failed" });
});

test("distinguishes a current-session missing generation from one never created", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root);
  assert.equal(store.write(event()), true);
  await store.flush();
  await unlink(path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY, "events.ndjson"));
  const target = path.join(root, "missing-generation.json");
  assert.deepEqual(await store.exportBundle({
    target,
    diagnosticSessionId: SESSION,
    environment: {
      appVersion: "0.2.1",
      platform: "darwin",
      arch: "arm64",
      build: "development",
    },
  }), { status: "exported" });
  const bundle = JSON.parse(await readFile(target, "utf8"));
  assert.deepEqual(bundle.manifest.missingGenerations, ["current"]);
  assert.equal(bundle.events.length, 0);
});

test("retains observed previous-generation loss in the current session", async (context) => {
  const root = await fixture(context);
  await openObservabilityStore(root).close();
  const previous = path.join(
    root,
    OBSERVABILITY_RELATIVE_DIRECTORY,
    "events.previous.ndjson",
  );
  await writeFile(previous, `${JSON.stringify(event())}\n`, { mode: 0o600 });
  const store = openObservabilityStore(root);
  await store.flush();
  await unlink(previous);
  const target = path.join(root, "missing-previous.json");
  assert.deepEqual(await store.exportBundle({
    target,
    diagnosticSessionId: SESSION,
    environment: {
      appVersion: "0.2.1",
      platform: "darwin",
      arch: "arm64",
      build: "development",
    },
  }), { status: "exported" });
  const bundle = JSON.parse(await readFile(target, "utf8"));
  assert.deepEqual(bundle.manifest.missingGenerations, ["previous"]);
});

test("retains previous-generation loss when post-rotation durability fails", async (context) => {
  const root = await fixture(context);
  await openObservabilityStore(root).close();
  const directory = path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY);
  const current = path.join(directory, "events.ndjson");
  const previous = path.join(directory, "events.previous.ndjson");
  await writeFile(current, Buffer.alloc(OBSERVABILITY_FILE_MAX_BYTES - 64, 0x63), {
    mode: 0o600,
  });
  const store = openObservabilityStore(root, {
    syncHandle: async () => { throw new Error("injected durability failure"); },
  });
  assert.equal(store.write(event()), true);
  assert.deepEqual(await store.close(), {
    accepted: 1,
    persisted: 0,
    dropped: 1,
    rejected: 0,
  });
  await unlink(previous);
  const target = path.join(root, "missing-failed-rotation.json");
  assert.deepEqual(await store.exportBundle({
    target,
    diagnosticSessionId: SESSION,
    environment: {
      appVersion: "0.2.1",
      platform: "darwin",
      arch: "arm64",
      build: "development",
    },
  }), { status: "exported" });
  const bundle = JSON.parse(await readFile(target, "utf8"));
  assert.deepEqual(bundle.manifest.missingGenerations, ["previous"]);
});

test("export never overwrites a target and returns no internal path", async (context) => {
  const root = await fixture(context);
  const store = openObservabilityStore(root);
  assert.equal(store.write(event()), true);
  await store.flush();
  const target = path.join(root, "existing.json");
  await writeFile(target, "customer file\n");
  if (process.platform !== "win32") await chmod(root, 0o755);
  const result = await store.exportBundle({
    target,
    diagnosticSessionId: SESSION,
    environment: { appVersion: "0.2.1", platform: "darwin", arch: "arm64", build: "packaged" },
  });
  assert.deepEqual(result, { status: "failed", code: "diagnostics_export_conflict" });
  assert.equal(await readFile(target, "utf8"), "customer file\n");
  if (process.platform !== "win32") assert.equal((await lstat(root)).mode & 0o777, 0o755);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"));
});

test("export rejects an ancestor symlink retarget without publishing to the new target", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await fixture(context);
  const firstParent = path.join(root, "first", "nested");
  const secondParent = path.join(root, "second", "nested");
  await Promise.all([
    mkdir(firstParent, { recursive: true }),
    mkdir(secondParent, { recursive: true }),
  ]);
  const alias = path.join(root, "selected-parent");
  await symlink(path.dirname(firstParent), alias, "dir");
  const target = path.join(alias, "nested", "bundle.json");
  const store = openObservabilityStore(root, {
    beforeExportPublish: async () => {
      await rm(alias, { force: true });
      await symlink(path.dirname(secondParent), alias, "dir");
    },
  });
  assert.equal(store.write(event()), true);
  await store.flush();

  assert.deepEqual(await store.exportBundle({
    target,
    diagnosticSessionId: SESSION,
    environment: { appVersion: "0.2.1", platform: "darwin", arch: "arm64", build: "packaged" },
  }), { status: "failed", code: "diagnostics_export_failed" });
  await assert.rejects(lstat(path.join(firstParent, "bundle.json")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(secondParent, "bundle.json")), { code: "ENOENT" });
  assert.deepEqual(
    (await readdir(firstParent)).filter((name) => name.startsWith(".catalyst-diagnostics-")),
    [],
  );
});

test("future store schema is preserved and degrades to no diagnostics", async (context) => {
  const root = await fixture(context);
  const directory = path.join(root, OBSERVABILITY_RELATIVE_DIRECTORY);
  await mkdir(directory, { recursive: true });
  const futureManifest = `${JSON.stringify({
    schemaVersion: 2,
    kind: "catalyst-observability-store",
  })}\n`;
  await writeFile(
    path.join(directory, "store-manifest.json"),
    futureManifest,
    { mode: 0o600 },
  );
  const store = openObservabilityStore(root);
  assert.equal(store.write(event()), true);
  const result = await store.close();
  assert.equal(result.persisted, 0);
  assert.equal(result.dropped, 1);
  assert.equal(await readFile(path.join(directory, "store-manifest.json"), "utf8"), futureManifest);
});
