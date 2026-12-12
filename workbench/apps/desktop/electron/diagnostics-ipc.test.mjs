import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerDiagnosticsIpc } from "./diagnostics-ipc.mjs";

function fixture() {
  const handlers = new Map();
  const events = [];
  let allowed = false;
  let navigationId = null;
  let store = null;
  let selected = 0;
  const coordinator = registerDiagnosticsIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: { getPath: () => "/tmp", getVersion: () => "1.0.0" },
    dialog: {
      showSaveDialog: async () => {
        selected++;
        return { canceled: true };
      },
    },
    errorLog: {},
    observability: {
      recordRendererEventForNavigation: (...args) => {
        events.push(args);
        return true;
      },
    },
    getObservabilityStore: () => store,
    getRendererNavigationId: () => navigationId,
    getVendor: () => null,
    mainWindow: () => null,
    development: false,
    DEV_ORIGIN: "",
    packagedAppRoot: "file:///desktop/dist/",
    rendererIpcAuthorized: () => allowed,
    runHostFileWriter: (_operation, task) => task(),
    preStoreObservabilityLoss: {},
    localBackendDiagnosticLossSnapshot: () => ({}),
    localBackendDiagnosticExportBarrier: async () => ({}),
    workbenchBuildProvenance: null,
  });
  return {
    handlers,
    coordinator,
    events,
    allow: () => {
      allowed = true;
    },
    navigation: (value) => {
      navigationId = value;
    },
    ready: () => {
      store = {};
    },
    selected: () => selected,
  };
}

test("diagnostic IPC uses live sender and navigation state after registration", () => {
  const f = fixture();
  assert.equal(typeof f.coordinator.runtimeFinalObserved, "function");
  const context = f.handlers.get("diagnostics:navigation-context");
  const record = f.handlers.get("diagnostics:event");
  assert.equal(context({}), null);
  assert.equal(record({}, { navigationId: "n", record: {} }), false);
  f.allow();
  f.navigation("n");
  assert.deepEqual(context({}), { schemaVersion: 1, navigationId: "n" });
  assert.equal(
    record({}, { navigationId: "n", record: {}, extra: true }),
    false,
  );
  assert.equal(record({}, { navigationId: "n", record: {} }), true);
  assert.deepEqual(f.events, [["n", {}]]);
});

test("export remains unavailable before authorization and store readiness, then preserves cancel", async () => {
  const f = fixture();
  const exportBundle = f.handlers.get("diagnostics:export");
  const unavailable = {
    status: "failed",
    code: "diagnostics_export_unavailable",
  };
  assert.deepEqual(await exportBundle({}), unavailable);
  for (const channel of ["diagnostics:copy-support-summary", "diagnostics:copy-local-guidance"]) {
    assert.deepEqual(await f.handlers.get(channel)({}), unavailable);
  }
  f.allow();
  assert.deepEqual(await exportBundle({}), unavailable);
  assert.deepEqual(await f.handlers.get("diagnostics:copy-support-summary")({}), unavailable);
  assert.equal(f.selected(), 0);
  f.ready();
  assert.deepEqual(await exportBundle({}), { status: "cancelled" });
  assert.equal(f.selected(), 1);
});

function deferred() {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
}

// Keep the IPC and collection coordinator real; replace only host IO boundaries.
function collectionFixture(overrides = {}) {
  const handlers = new Map();
  const order = [];
  const inputs = [];
  const copied = [];
  let authorized = true;
  let navigationId = "navigation-1";
  const barrier = deferred();
  const barrierStarted = deferred();
  const bundleBytes = Buffer.from("collected support bundle");
  const localHistoryBytes = Buffer.from("local history");
  const errorSnapshot = { records: [] };
  const store = {
    beginCollectionCut: () => {
      order.push("event-cut");
      return {
        collectBundle: async (input, mode) => {
          inputs.push({ input, mode });
          order.push(`collect:${mode}`);
          return overrides.collect
            ? overrides.collect()
            : { status: "collected", bundleBytes, localHistoryBytes };
        },
        release: async () => { order.push("event-release"); },
      };
    },
    publishCollectedBundle: async (target, bytes) => {
      order.push("publish");
      assert.equal(target, "/downloads/support.json");
      assert.equal(bytes, bundleBytes);
      return overrides.publish ? overrides.publish() : { status: "exported" };
    },
  };
  const coordinator = registerDiagnosticsIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: { getPath: (name) => `/${name}`, getVersion: () => "1.0.0", isPackaged: true },
    clipboard: { writeText: (text) => {
      if (overrides.writeText) overrides.writeText(text);
      order.push("clipboard");
      copied.push(text);
    } },
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: "/downloads/support.json" }),
      showOpenDialog: async () => {
        order.push("choose-output");
        return { canceled: false, filePaths: [overrides.outputRoot ?? "/downloads"] };
      },
    },
    errorLog: {
      beginCollectionCut: () => {
        order.push("error-cut");
        return {
          snapshotForExport: async () => errorSnapshot,
          release: async () => { order.push("error-release"); },
        };
      },
    },
    observability: {
      context: () => ({ diagnosticSessionId: "session-1" }),
      lossSnapshot: (exportId) => {
        order.push(`loss:${exportId}`);
        return { runtime: { exact: true } };
      },
      releaseDiagnosticExport: async (exportId) => { order.push(`runtime-release:${exportId}`); },
    },
    getObservabilityStore: () => store,
    getRendererNavigationId: () => navigationId,
    getVendor: () => ({ buildIdentity: { protocolVersion: 7, absent: null } }),
    mainWindow: () => null,
    development: false,
    DEV_ORIGIN: "",
    packagedAppRoot: "file:///desktop/dist/",
    rendererIpcAuthorized: () => authorized,
    runHostFileWriter: (_operation, task) => task(),
    preStoreObservabilityLoss: { snapshot: () => ({ count: 0 }) },
    localBackendDiagnosticLossSnapshot: () => ({ count: 0 }),
    localBackendDiagnosticExportBarrier: () => {
      order.push("runtime-barrier");
      barrierStarted.resolve();
      return barrier.promise;
    },
    workbenchBuildProvenance: { buildCommit: "commit-1" },
    prepareTemporaryRoot: async (parent) => {
      assert.equal(parent, "/temp");
      order.push("prepare-temp");
      return "/temp/private-diagnostics";
    },
    exportLocal: overrides.exportLocal,
  });
  return { handlers, coordinator, order, inputs, barrier, barrierStarted, errorSnapshot, copied,
    authorize: (value) => { authorized = value; },
    navigate: (value) => { navigationId = value; },
  };
}

test("support IPC opens cuts at Runtime final and releases them before publishing frozen bytes", async () => {
  const f = collectionFixture();
  const operation = f.handlers.get("diagnostics:export")({});
  await f.barrierStarted.promise;
  assert.deepEqual(f.order, ["runtime-barrier"]);
  assert.equal(f.coordinator.runtimeFinalObserved("cut-1"), true);
  assert.deepEqual(f.order, ["runtime-barrier", "event-cut", "error-cut"]);
  f.barrier.resolve({ exportId: "cut-1" });
  assert.deepEqual(await operation, { status: "exported" });
  assert.deepEqual(f.order, [
    "runtime-barrier", "event-cut", "error-cut", "loss:cut-1", "collect:support",
    "error-release", "event-release", "runtime-release:cut-1", "publish",
  ]);
  const [{ input, mode }] = f.inputs;
  assert.equal(mode, "support");
  assert.equal(input.collectionMode, "support");
  assert.equal(input.diagnosticSessionId, "session-1");
  assert.equal(input.errorSnapshot, f.errorSnapshot);
  assert.equal(input.environment.buildCommit, "commit-1");
  assert.equal(input.environment.protocolVersion, 7);
  assert.equal(Object.hasOwn(input.environment, "absent"), false);
  assert.deepEqual(input.evidenceLoss.queues.runtime, { exact: true });
});

test("support IPC preserves collection and publication failure unions and catches thrown failures", async (t) => {
  const failed = { status: "failed", code: "diagnostics_export_failed" };
  const conflict = { status: "failed", code: "diagnostics_export_conflict" };
  for (const [name, overrides, expected, published] of [
    ["collection result", { collect: () => failed }, failed, false],
    ["collection exception", { collect: () => { throw new Error("collect failed"); } }, failed, false],
    ["publication result", { publish: () => conflict }, conflict, true],
    ["publication exception", { publish: () => { throw new Error("publish failed"); } }, failed, true],
  ]) {
    await t.test(name, async () => {
      const f = collectionFixture(overrides);
      f.barrier.resolve({ exportId: "cut-failure" });
      assert.deepEqual(await f.handlers.get("diagnostics:export")({}), expected);
      assert.equal(f.order.includes("publish"), published);
      assert.deepEqual(f.order.filter((entry) => entry.includes("release")), [
        "error-release", "event-release", "runtime-release:cut-failure",
      ]);
    });
  }
});

test("local IPC coalesces the whole export and permits another operation after failure", async () => {
  let attempts = 0;
  const publication = deferred();
  const publicationStarted = deferred();
  const f = collectionFixture({
    exportLocal: async ({ temporaryRoot, collectBundle, analyzerBuildProvenance, chooseOutputPath }) => {
      attempts++;
      assert.equal(temporaryRoot, "/temp/private-diagnostics");
      assert.deepEqual(analyzerBuildProvenance, { buildCommit: "commit-1", protocolVersion: 7 });
      const collected = await collectBundle();
      assert.equal(collected.status, "collected");
      assert.ok(Buffer.isBuffer(collected.localHistoryBytes));
      assert.equal(await chooseOutputPath({ collectionId: "collection-1" }),
        "/downloads/Catalyst-Local-Diagnosis-collection-1");
      if (attempts === 1) {
        publicationStarted.resolve();
        await publication.promise;
        throw new Error("publication failed");
      }
      return { status: "exported" };
    },
  });
  f.barrier.resolve({ exportId: "local-cut" });
  const exportLocal = f.handlers.get("diagnostics:export-local");
  const first = exportLocal({});
  await publicationStarted.promise;
  const second = exportLocal({});
  assert.equal(attempts, 1);
  assert.equal(f.order.filter((entry) => entry === "prepare-temp").length, 1);
  assert.equal(f.inputs.length, 1);
  assert.equal(f.inputs[0].mode, "local");
  assert.equal(f.inputs[0].input.collectionMode, "local");
  assert.ok(f.order.indexOf("runtime-release:local-cut") < f.order.indexOf("choose-output"));
  publication.resolve();
  const failed = { status: "failed", code: "diagnostics_export_failed" };
  assert.deepEqual(await first, failed);
  assert.deepEqual(await second, failed);
  assert.deepEqual(await exportLocal({}), { status: "exported" });
  assert.equal(attempts, 2);
  assert.equal(f.inputs.length, 2);
  assert.equal(f.order.filter((entry) => entry === "prepare-temp").length, 2);
});

async function supportBytes() {
  const fixture = JSON.parse(await readFile(new URL("./fixtures/diagnostics-contract-v1.json", import.meta.url)));
  return Buffer.from(JSON.stringify(fixture.baseBundle));
}

test("clipboard summary uses the support cut, releases writers and never opens a save dialog", async () => {
  const bundleBytes = await supportBytes();
  const f = collectionFixture({ collect: () => ({ status: "collected", bundleBytes }) });
  f.barrier.resolve({ exportId: "copy-cut" });
  const result = await f.handlers.get("diagnostics:copy-support-summary")({}, "renderer payload");
  assert.deepEqual(result, { status: "copied" });
  assert.equal(f.inputs[0].mode, "support");
  assert.ok(f.order.indexOf("runtime-release:copy-cut") < f.order.indexOf("clipboard"));
  assert.equal(f.order.includes("publish"), false);
  assert.equal(f.order.includes("choose-output"), false);
  assert.match(f.copied[0], /非完整诊断文件/u);
  assert.doesNotMatch(f.copied[0], /renderer payload|local history/u);
  assert.deepEqual(Object.keys(result), ["status"]);
});

test("clipboard gates authorization, concurrent writes and stale navigation", async () => {
  const bundleBytes = await supportBytes();
  const f = collectionFixture({ collect: () => ({ status: "collected", bundleBytes }) });
  const copy = f.handlers.get("diagnostics:copy-support-summary");
  const unavailable = { status: "failed", code: "diagnostics_export_unavailable" };
  f.authorize(false);
  assert.deepEqual(await copy({}), unavailable);
  assert.equal(f.order.length, 0);
  f.authorize(true);
  const pending = copy({});
  await f.barrierStarted.promise;
  assert.deepEqual(await copy({}), unavailable);
  f.navigate("navigation-2");
  f.barrier.resolve({ exportId: "copy-cut" });
  assert.deepEqual(await pending, unavailable);
  assert.equal(f.copied.length, 0);
  assert.deepEqual(await copy({}), { status: "copied" });
});

test("clipboard failures preserve existing contents and remain retryable", async () => {
  const bytes = await supportBytes();
  let invalid = true;
  let clipboardFailure = true;
  const f = collectionFixture({
    collect: () => ({ status: "collected", bundleBytes: invalid ? Buffer.from("invalid") : bytes }),
    writeText: () => { if (clipboardFailure) throw new Error("clipboard private failure"); },
  });
  f.barrier.resolve({ exportId: "copy-cut" });
  const copy = f.handlers.get("diagnostics:copy-support-summary");
  const failed = { status: "failed", code: "diagnostics_copy_failed" };
  assert.deepEqual(await copy({}), failed);
  assert.equal(f.copied.length, 0);
  invalid = false;
  assert.deepEqual(await copy({}), failed);
  assert.equal(f.copied.length, 0);
  clipboardFailure = false;
  assert.deepEqual(await copy({}), { status: "copied" });
});

test("local guidance references only a completed current-navigation export and detects missing files", async (t) => {
  const outputRoot = await mkdtemp(path.join(os.tmpdir(), "diagnostics-copy-"));
  t.after(() => rm(outputRoot, { recursive: true, force: true }));
  let cancel = false;
  let outputPath;
  const f = collectionFixture({
    outputRoot,
    exportLocal: async ({ chooseOutputPath }) => {
      if (cancel) return { status: "cancelled" };
      outputPath = await chooseOutputPath({ collectionId: "saved-1" });
      await mkdir(outputPath, { recursive: true });
      await writeFile(path.join(outputPath, "summary.md"), "private evidence must not enter clipboard");
      await writeFile(path.join(outputPath, ".catalyst-publication.complete"), "completion");
      return { status: "exported" };
    },
  });
  const copy = f.handlers.get("diagnostics:copy-local-guidance");
  const save = f.handlers.get("diagnostics:export-local");
  const required = { status: "failed", code: "diagnostics_local_export_required" };
  assert.deepEqual(await copy({}, "/forged/path"), required);
  assert.deepEqual(await save({}), { status: "exported" });
  assert.deepEqual(await copy({}, "/forged/path"), { status: "copied" });
  assert.ok(f.copied[0].includes(JSON.stringify(outputPath)));
  assert.match(f.copied[0], /summary.md/u);
  assert.doesNotMatch(f.copied[0], /private evidence|forged/u);
  f.navigate("navigation-2");
  assert.deepEqual(await copy({}), required);
  f.navigate("navigation-1");
  await rm(path.join(outputPath, "summary.md"));
  assert.deepEqual(await copy({}), required);
  await save({});
  cancel = true;
  assert.deepEqual(await save({}), { status: "cancelled" });
  assert.deepEqual(await copy({}), required);
  assert.equal(f.copied.length, 1);
});
