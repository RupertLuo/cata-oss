import assert from "node:assert/strict";
import test from "node:test";

import { createDiagnosticsCollectionCoordinator } from "./diagnostics-collection-coordinator.mjs";
import { configureElectronDiagnosticWriter } from "./best-effort-diagnostics.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, reject, resolve };
}

test("coalesces overlapping export collections behind one frozen cut", async () => {
  const barrier = deferred();
  const order = [];
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: () => barrier.promise,
    beginObservabilityCut: () => {
      order.push("event-cut");
      return {
        collectBundle: async (input, collectionMode) => {
          order.push("collect");
          assert.equal(collectionMode, "support");
          assert.deepEqual(input, {
            collectionMode: "support", errorSnapshot: "errors", evidenceLoss: "loss",
          });
          return { status: "collected", bundleBytes: Buffer.from("bundle") };
        },
        release: async () => { order.push("event-release"); },
      };
    },
    beginErrorCut: () => {
      order.push("error-cut");
      return {
        snapshotForExport: async () => "errors",
        release: async () => { order.push("error-release"); },
      };
    },
    captureEvidenceLoss: (exportId) => {
      assert.equal(exportId, "cut-1");
      return "loss";
    },
    createBundleInput: (input) => input,
    releaseRuntime: (exportId) => { order.push(`runtime-release:${exportId}`); },
  });

  const support = coordinator.collect("support");
  const secondSupport = coordinator.collect("support");
  assert.equal(support, secondSupport);
  barrier.resolve({ exportId: "cut-1" });
  assert.equal((await support).status, "collected");
  assert.deepEqual(order, [
    "event-cut", "error-cut", "collect", "error-release", "event-release",
    "runtime-release:cut-1",
  ]);
});

test("opens host writer cuts synchronously when the Runtime final is observed", async () => {
  const barrier = deferred();
  const order = [];
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: () => barrier.promise,
    beginObservabilityCut: () => {
      order.push("event-cut");
      return { collectBundle: async () => ({ status: "collected" }), release: async () => {} };
    },
    beginErrorCut: () => {
      order.push("error-cut");
      return { snapshotForExport: async () => ({}), release: async () => {} };
    },
    captureEvidenceLoss: () => ({}),
    createBundleInput: (input) => input,
    releaseRuntime: () => {},
  });

  const collection = coordinator.collect("support");
  await Promise.resolve();
  assert.equal(coordinator.runtimeFinalObserved("cut-sync"), true);
  assert.deepEqual(order, ["event-cut", "error-cut"]);
  barrier.resolve({ exportId: "cut-sync" });
  assert.equal((await collection).status, "collected");
});

test("releases every acquired owner on collection failure and Runtime timeout", async (context) => {
  const released = [];
  const records = [];
  configureElectronDiagnosticWriter((record) => { records.push(record); return true; });
  context.after(() => configureElectronDiagnosticWriter(null));
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: async () => { throw new Error("timeout"); },
    beginObservabilityCut: () => ({
      collectBundle: async () => { throw new Error("collection failed"); },
      release: async () => { released.push("event"); },
    }),
    beginErrorCut: () => ({
      snapshotForExport: async () => "errors",
      release: async () => { released.push("error"); },
    }),
    captureEvidenceLoss: (exportId) => {
      assert.equal(exportId, null);
      return "lower-bound";
    },
    createBundleInput: (input) => input,
    releaseRuntime: () => { released.push("runtime"); },
  });

  await assert.rejects(coordinator.collect("support"), /collection failed/u);
  assert.deepEqual(released, ["error", "event"]);
  assert.ok(records.some(({ operation }) => operation === "diagnostics.collection.runtime-barrier"));
  assert.ok(records.some(({ operation }) => operation === "diagnostics.collection.queue"));
});

test("finishes all freezes before a caller begins slow publication", async () => {
  let frozen = true;
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: async () => ({ exportId: "cut-2" }),
    beginObservabilityCut: () => ({
      collectBundle: async () => ({ status: "collected", bundleBytes: Buffer.from("bundle") }),
      release: async () => { frozen = false; },
    }),
    beginErrorCut: () => ({ snapshotForExport: async () => ({}), release: async () => {} }),
    captureEvidenceLoss: () => ({}),
    createBundleInput: (input) => input,
    releaseRuntime: () => { assert.equal(frozen, false); },
  });

  const collected = await coordinator.collect("support");
  assert.equal(frozen, false);
  const publication = deferred();
  const slowPublish = (async () => {
    assert.equal(frozen, false);
    await publication.promise;
    return collected.bundleBytes;
  })();
  publication.resolve();
  assert.equal((await slowPublish).toString(), "bundle");
});

test("releases an acknowledged Runtime freeze but does not trust a changed generation", async () => {
  let captured;
  let released;
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: async () => ({ exportId: "stale-cut", generationCurrent: false }),
    beginObservabilityCut: () => ({
      collectBundle: async () => ({ status: "collected" }),
      release: async () => {},
    }),
    beginErrorCut: () => ({ snapshotForExport: async () => ({}), release: async () => {} }),
    captureEvidenceLoss: (exportId) => { captured = exportId; return {}; },
    createBundleInput: (input) => input,
    releaseRuntime: (exportId) => { released = exportId; },
  });

  await coordinator.collect("support");
  assert.equal(captured, null);
  assert.equal(released, "stale-cut");
});

test("continues releasing all owners when one release and snapshot fail", async (context) => {
  const released = [];
  const records = [];
  configureElectronDiagnosticWriter((record) => { records.push(record); return true; });
  context.after(() => configureElectronDiagnosticWriter(null));
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: async () => ({ exportId: "cut-failure" }),
    beginObservabilityCut: () => ({
      collectBundle: async () => ({ status: "collected" }),
      release: async () => { released.push("event"); },
    }),
    beginErrorCut: () => ({
      snapshotForExport: async () => { throw new Error("snapshot failed"); },
      release: async () => { released.push("error"); throw new Error("release failed"); },
    }),
    captureEvidenceLoss: () => ({}),
    createBundleInput: (input) => input,
    releaseRuntime: async () => { released.push("runtime"); },
  });

  await assert.rejects(coordinator.collect("support"), /snapshot failed/u);
  assert.deepEqual(released, ["error", "event", "runtime"]);
  assert.ok(records.some(({ operation }) => (
    operation === "diagnostics.collection.error-cut-release"
  )));
});

test("records Runtime release failure without replacing a collected result", async (context) => {
  const records = [];
  configureElectronDiagnosticWriter((record) => { records.push(record); return true; });
  context.after(() => configureElectronDiagnosticWriter(null));
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: async () => ({ exportId: "cut-release" }),
    beginObservabilityCut: () => ({
      collectBundle: async () => ({ status: "collected" }),
      release: async () => {},
    }),
    beginErrorCut: () => ({ snapshotForExport: async () => ({}), release: async () => {} }),
    captureEvidenceLoss: () => ({}),
    createBundleInput: (input) => input,
    releaseRuntime: async () => { throw new Error("release failed"); },
  });

  assert.equal((await coordinator.collect("support")).status, "collected");
  assert.ok(records.some(({ operation }) => operation === "diagnostics.collection.runtime-release"));
});

test("host cut creation failure remains caller-visible and is recorded", async (context) => {
  const records = [];
  let released = false;
  const failure = new Error("error cut failed");
  configureElectronDiagnosticWriter((record) => { records.push(record); return true; });
  context.after(() => configureElectronDiagnosticWriter(null));
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: async () => ({ exportId: "cut-host" }),
    beginObservabilityCut: () => ({
      collectBundle: async () => ({ status: "collected" }),
      release: async () => { released = true; },
    }),
    beginErrorCut: () => { throw failure; },
    captureEvidenceLoss: () => ({}),
    createBundleInput: (input) => input,
    releaseRuntime: async () => {},
  });

  await assert.rejects(coordinator.collect("support"), (error) => error === failure);
  assert.equal(released, true);
  assert.ok(records.some(({ operation }) => operation === "diagnostics.collection.host-cut"));
});

test("serializes differing support and local modes without overlapping cuts", async () => {
  const firstCollection = deferred();
  let barriers = 0;
  let activeCuts = 0;
  let maximumCuts = 0;
  const modes = [];
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: async () => ({ exportId: `cut-${++barriers}` }),
    beginObservabilityCut: () => {
      activeCuts += 1;
      maximumCuts = Math.max(maximumCuts, activeCuts);
      return {
        collectBundle: async (_input, collectionMode) => {
          modes.push(collectionMode);
          if (collectionMode === "support") await firstCollection.promise;
          return collectionMode === "local"
            ? { status: "collected", bundleBytes: Buffer.from("bundle"), localHistoryBytes: Buffer.from("history") }
            : { status: "collected", bundleBytes: Buffer.from("bundle") };
        },
        release: async () => { activeCuts -= 1; },
      };
    },
    beginErrorCut: () => ({ snapshotForExport: async () => ({}), release: async () => {} }),
    captureEvidenceLoss: () => ({}),
    createBundleInput: (input) => input,
    releaseRuntime: () => {},
  });

  const support = coordinator.collect("support");
  const local = coordinator.collect("local");
  assert.notEqual(support, local);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(barriers, 1);
  assert.deepEqual(modes, ["support"]);
  firstCollection.resolve();
  assert.equal((await support).localHistoryBytes, undefined);
  const localResult = await local;
  assert.equal(localResult.localHistoryBytes.toString(), "history");
  assert.equal(barriers, 2);
  assert.deepEqual(modes, ["support", "local"]);
  assert.equal(maximumCuts, 1);
});

test("rejects nominal local collection success without required history bytes", async () => {
  const coordinator = createDiagnosticsCollectionCoordinator({
    requestRuntimeBarrier: async () => { throw new Error("unavailable"); },
    beginObservabilityCut: () => ({
      collectBundle: async () => ({ status: "collected", bundleBytes: Buffer.from("bundle") }),
      release: async () => {},
    }),
    beginErrorCut: () => ({ snapshotForExport: async () => ({}), release: async () => {} }),
    captureEvidenceLoss: () => ({}),
    createBundleInput: (input) => input,
    releaseRuntime: () => {},
  });

  assert.deepEqual(await coordinator.collect("local"), {
    status: "failed",
    code: "diagnostics_export_failed",
  });
});
