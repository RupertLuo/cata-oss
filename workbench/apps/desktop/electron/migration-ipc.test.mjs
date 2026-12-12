import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { registerMigrationIpc } from "./migration-ipc.mjs";
import { runMigration } from "./migration/index.mjs";

function host({
  appData,
  userData,
  createPendingRelocation,
  readRelocation = async () => null,
  resolutionSource = "pointer",
  retryRelocation,
  archiveRelocation,
  shutdownLocalBackend = async () => {},
  startLocalBackend = async () => {},
  relaunch,
}) {
  const handlers = new Map();
  registerMigrationIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: { getPath: (name) => name === "appData" ? appData : userData },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shutdownLocalBackend,
    startLocalBackend,
    createPendingRelocation,
    readRelocation,
    retryRelocation,
    archiveRelocation,
    resolveRoot: () => ({ root: userData, source: resolutionSource, warning: null }),
    reportFailure: (_operation, code, error) => ({ code, message: error.message }),
    ...(relaunch ? { relaunch } : {}),
  });
  return handlers;
}

test("app relaunch uses the host-owned startup-channel cleanup boundary", async () => {
  let relaunched = 0;
  const handlers = host({
    appData: path.resolve("C:/catalyst-test/app-data"),
    userData: path.resolve("C:/catalyst-test/user-data"),
    createPendingRelocation: async () => {},
    relaunch: async () => {
      relaunched += 1;
    },
  });

  await handlers.get("app:relaunch")();
  assert.equal(relaunched, 1);
});

test("data-root set schedules next-start relocation without stopping the live backend", async () => {
  const appData = path.resolve("C:/catalyst-test/app-data");
  const userData = path.resolve("C:/catalyst-test/user-data");
  const target = path.resolve("C:/catalyst-test/target-data");
  const scheduled = [];
  let stopped = 0;
  let started = 0;
  const handlers = host({
    appData,
    userData,
    shutdownLocalBackend: async () => { stopped += 1; },
    startLocalBackend: async () => { started += 1; },
    createPendingRelocation: async (controlRoot, request) => scheduled.push({ controlRoot, request }),
  });

  const result = await handlers.get("data-root:set")({ sender: { send() {} } }, {
    root: target,
    moveData: true,
  });

  assert.deepEqual(result, {
    status: "ok",
    root: target,
    restartRequired: true,
    relocationStatus: "pending",
  });
  assert.deepEqual(scheduled, [{
    controlRoot: path.join(appData, "catalyst_agent"),
    request: { sourceRoot: userData, targetRoot: target },
  }]);
  assert.equal(stopped, 0);
  assert.equal(started, 0);
});

test("data-root set refuses switching roots without moving customer data", async () => {
  let scheduled = 0;
  const handlers = host({
    appData: path.resolve("C:/catalyst-test/app-data"),
    userData: path.resolve("C:/catalyst-test/user-data"),
    createPendingRelocation: async () => { scheduled += 1; },
  });

  const result = await handlers.get("data-root:set")({}, {
    root: path.resolve("C:/catalyst-test/target"),
    moveData: false,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.code, "data_root_move_required");
  assert.equal(scheduled, 0);
});

test("data-root clear schedules a verified move back to the default root", async () => {
  const appData = path.resolve("C:/catalyst-test/app-data");
  const customRoot = path.resolve("C:/catalyst-test/custom-data");
  const scheduled = [];
  let stopped = 0;
  const handlers = host({
    appData,
    userData: customRoot,
    shutdownLocalBackend: async () => { stopped += 1; },
    createPendingRelocation: async (controlRoot, request) => scheduled.push({ controlRoot, request }),
  });

  const result = await handlers.get("data-root:clear")({ sender: { send() {} } });

  const defaultRoot = path.join(appData, "catalyst_agent");
  assert.deepEqual(result, {
    status: "ok",
    root: defaultRoot,
    restartRequired: true,
    relocationStatus: "pending",
  });
  assert.deepEqual(scheduled, [{
    controlRoot: defaultRoot,
    request: { sourceRoot: customRoot, targetRoot: defaultRoot },
  }]);
  assert.equal(stopped, 0);
});

test("scheduling failures preserve the active pointer and use the native failure boundary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-relocation-ipc-failure-"));
  const appData = path.join(root, "app-data");
  const userData = path.join(root, "user-data");
  const target = path.join(root, "target-data");
  await Promise.all([mkdir(appData), mkdir(userData), mkdir(target)]);
  const pointer = path.join(appData, "catalyst_agent", "data-location.json");
  await mkdir(path.dirname(pointer));
  await writeFile(pointer, `${JSON.stringify({ root: userData })}\n`);
  const handlers = host({
    appData,
    userData,
    createPendingRelocation: async () => {
      throw Object.assign(new Error("Relocation intent could not be persisted."), { code: "EIO" });
    },
  });
  try {
    const result = await handlers.get("data-root:set")({ sender: { send() {} } }, {
      root: target,
      moveData: true,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.code, "data_root_set_failed");
    assert.equal(JSON.parse(await readFile(pointer, "utf8")).root, userData);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("data-root progress reports only intent scheduling in the live process", async () => {
  const messages = [];
  const handlers = host({
    appData: path.resolve("C:/catalyst-test/app-data"),
    userData: path.resolve("C:/catalyst-test/user-data"),
    createPendingRelocation: async () => {},
  });

  await handlers.get("data-root:set")({
    sender: { send: (channel, payload) => messages.push({ channel, payload }) },
  }, { root: path.resolve("C:/catalyst-test/target"), moveData: true });

  assert.deepEqual(messages, [
    { channel: "data-root:progress", payload: { step: "scheduling-relocation", detail: null } },
    { channel: "data-root:progress", payload: { step: "pending-restart", detail: null } },
  ]);
});

test("rescheduling the same failed relocation explicitly retries its preserved transaction", async () => {
  const appData = path.resolve("C:/catalyst-test/app-data");
  const userData = path.resolve("C:/catalyst-test/user-data");
  const target = path.resolve("C:/catalyst-test/target");
  const transactionId = "11111111-1111-4111-8111-111111111111";
  let created = 0;
  const retried = [];
  const handlers = host({
    appData,
    userData,
    createPendingRelocation: async () => { created += 1; },
    readRelocation: async () => ({
      status: "failed",
      sourceRoot: userData,
      targetRoot: target,
      transactionId,
      failures: [{ code: "data_root_relocation_incomplete" }],
    }),
    retryRelocation: async (controlRoot, ownedTransaction) => {
      retried.push({ controlRoot, ownedTransaction });
    },
  });

  const result = await handlers.get("data-root:set")({ sender: { send() {} } }, {
    root: target,
    moveData: true,
  });

  assert.equal(result.status, "ok");
  assert.equal(created, 0);
  assert.deepEqual(retried, [{
    controlRoot: path.join(appData, "catalyst_agent"),
    ownedTransaction: transactionId,
  }]);
});

test("data-root get exposes a bounded failed relocation status", async () => {
  const handlers = host({
    appData: path.resolve("C:/catalyst-test/app-data"),
    userData: path.resolve("C:/catalyst-test/user-data"),
    createPendingRelocation: async () => {},
    readRelocation: async () => ({
      status: "failed",
      targetRoot: path.resolve("C:/catalyst-test/target"),
      failures: [{ code: "data_root_relocation_incomplete" }],
    }),
  });

  const result = await handlers.get("data-root:get")();

  assert.deepEqual(result.relocation, {
    status: "failed",
    targetRoot: path.resolve("C:/catalyst-test/target"),
    failureCode: "data_root_relocation_incomplete",
  });
});

test("environment-managed data roots reject set and clear without scheduling a pointer loop", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-data-root-env-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const appData = path.join(root, "app-data");
  const envRoot = path.join(root, "env-data");
  const target = path.join(root, "target");
  await Promise.all([mkdir(appData), mkdir(envRoot), mkdir(target)]);
  let scheduled = 0;
  const handlers = host({
    appData,
    userData: envRoot,
    resolutionSource: "env",
    createPendingRelocation: async () => { scheduled += 1; },
  });

  const setResult = await handlers.get("data-root:set")({}, { root: target, moveData: true });
  const clearResult = await handlers.get("data-root:clear")({});

  assert.equal(setResult.code, "data_root_environment_managed");
  assert.equal(clearResult.code, "data_root_environment_managed");
  assert.equal(scheduled, 0);
});

test("environment-managed data roots disable every legacy operation before resolving appData", async () => {
  const handlers = host({
    appData: null,
    userData: path.resolve("C:/catalyst-test/env-data"),
    resolutionSource: "env",
    createPendingRelocation: async () => {},
    shutdownLocalBackend: async () => assert.fail("disabled migration must not stop the backend"),
    startLocalBackend: async () => assert.fail("disabled migration must not start the backend"),
  });
  const expected = {
    status: "failed",
    code: "data_migration_disabled",
    message: "Data migration is unavailable for the current data location.",
  };

  for (const channel of [
    "migration:detect",
    "migration:run",
    "migration:describe-deletion",
    "migration:delete-legacy",
  ]) {
    assert.deepEqual(await handlers.get(channel)({}, {}), expected, channel);
  }
});

test("legacy migration failure still restarts the Local Backend and preserves its failure union", async () => {
  const failure = new Error("Local Backend did not stop cleanly.");
  let restarted = 0;
  const handlers = host({
    appData: path.resolve("C:/catalyst-test/app-data"),
    userData: path.resolve("C:/catalyst-test/user-data"),
    createPendingRelocation: async () => {},
    shutdownLocalBackend: async () => { throw failure; },
    startLocalBackend: async () => { restarted += 1; },
  });

  const result = await handlers.get("migration:run")({}, {
    legacyRoot: path.resolve("C:/catalyst-test/legacy"),
  });

  assert.equal(result.status, "failed");
  assert.equal(result.code, "data_migration_run_failed");
  assert.equal(result.message, failure.message);
  assert.equal(restarted, 1);
});

test("migration run uses live inventory and preserves Chromium profile data", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-live-migration-ipc-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const appData = path.join(root, "app-data");
  const legacy = path.join(appData, "Catalyst");
  const userData = path.join(root, "user-data");
  await mkdir(path.join(legacy, "Local Storage"), { recursive: true });
  await mkdir(path.join(legacy, "transfer-station-v1"), { recursive: true });
  await writeFile(path.join(legacy, "Local Storage", "active.dat"), "live\n");
  await writeFile(path.join(legacy, "transfer-station-v1", "queue.json"), "[]\n");
  let stopped = 0;
  let started = 0;
  const handlers = host({
    appData,
    userData,
    createPendingRelocation: async () => {},
    shutdownLocalBackend: async () => { stopped += 1; },
    startLocalBackend: async () => { started += 1; },
  });

  const result = await handlers.get("migration:run")({ sender: { send() {} } }, {});

  assert.equal(result.status, "incomplete-import");
  assert.equal(stopped, 1);
  assert.equal(started, 1);
  assert.equal(existsSync(path.join(userData, "Local Storage")), false);
  assert.equal(await readFile(path.join(legacy, "Local Storage", "active.dat"), "utf8"), "live\n");
  assert.equal(
    await readFile(path.join(userData, "transfer-station-v1", "queue.json"), "utf8"),
    "[]\n",
  );
  assert.deepEqual(result.manifest.preservedSourceEntries, ["Local Storage"]);
  assert.equal(result.manifest.reclaimSafe, false);
});

test("migration deletion IPC reports recoverable quarantine as pending success", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-migration-ipc-reclaim-"));
  const appData = path.join(root, "app-data");
  const legacy = path.join(appData, "Catalyst");
  const userData = path.join(root, "user-data");
  await mkdir(path.join(legacy, "transfer-station-v1"), { recursive: true });
  await writeFile(path.join(legacy, "transfer-station-v1", "queue.json"), "[]\n");
  await runMigration(legacy, userData, { mode: "relocation" });
  const handlers = host({ appData, userData, createPendingRelocation: async () => {} });
  try {
    const result = await handlers.get("migration:delete-legacy")({}, {});

    assert.equal(result.status, "ok");
    assert.equal(result.deleted, false);
    assert.equal(result.pending, true);
    assert.equal(result.reason, "quarantined");
    assert.equal(result.freedBytes, 0);
    assert.equal(await readFile(
      path.join(result.quarantineRoot, "transfer-station-v1", "queue.json"),
      "utf8",
    ), "[]\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
