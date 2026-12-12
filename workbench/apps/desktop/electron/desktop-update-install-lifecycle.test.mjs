import assert from "node:assert/strict";
import test from "node:test";

import {
  createDesktopInstallLifecycleGate,
  recoverDesktopAfterUpdateInstallFailure,
} from "./desktop-update-install-lifecycle.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, reject, resolve };
}

test("clears quit preparation only after Runtime and Local Backend recovery both finish", async () => {
  const runtime = deferred();
  const backend = deferred();
  let cleared = false;
  let reloaded = false;
  let reloadFailures;
  const recovery = recoverDesktopAfterUpdateInstallFailure({
    clearQuitPreparation: () => { cleared = true; },
    prepareRuntime: () => runtime.promise,
    reloadRenderer: (failures) => { reloaded = true; reloadFailures = failures; },
    startLocalBackend: () => backend.promise,
  });

  await Promise.resolve();
  assert.equal(cleared, false);
  runtime.resolve();
  await Promise.resolve();
  assert.equal(cleared, false);
  backend.resolve();
  await recovery;
  assert.equal(cleared, true);
  assert.equal(reloaded, true);
  assert.deepEqual(reloadFailures, []);
});

test("does not restart the Local Backend when the Runtime lease cannot be recovered", async () => {
  const runtimeFailure = new Error("Runtime lease failed");
  let cleared = false;
  let reloaded = false;
  let reloadFailures;
  let backendStarts = 0;

  await assert.rejects(recoverDesktopAfterUpdateInstallFailure({
    clearQuitPreparation: () => { cleared = true; },
    prepareRuntime: () => { throw runtimeFailure; },
    reloadRenderer: (failures) => { reloaded = true; reloadFailures = failures; },
    startLocalBackend: () => { backendStarts += 1; },
  }), (error) => (
    error instanceof AggregateError
    && error.errors.includes(runtimeFailure)
  ));
  assert.equal(cleared, true);
  assert.equal(reloaded, true);
  assert.deepEqual(reloadFailures, [runtimeFailure]);
  assert.equal(backendStarts, 0);
});

test("keeps installation frozen when the Renderer cannot reload", async () => {
  const reloadFailure = new Error("Renderer reload failed");
  let cleared = false;

  await assert.rejects(recoverDesktopAfterUpdateInstallFailure({
    clearQuitPreparation: () => { cleared = true; },
    prepareRuntime: () => {},
    reloadRenderer: () => { throw reloadFailure; },
    startLocalBackend: () => {},
  }), (error) => (
    error instanceof AggregateError
    && error.errors.includes(reloadFailure)
  ));

  assert.equal(cleared, false);
});

test("waits for asynchronous Renderer business readiness before clearing recovery", async () => {
  const renderer = deferred();
  let cleared = false;
  const recovery = recoverDesktopAfterUpdateInstallFailure({
    clearQuitPreparation: () => { cleared = true; },
    prepareRuntime: () => {},
    reloadRenderer: () => renderer.promise,
    startLocalBackend: () => {},
  });

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(cleared, false);
  renderer.resolve();
  await recovery;
  assert.equal(cleared, true);
});

test("keeps installation frozen after asynchronous Renderer recovery rejection", async () => {
  const renderer = deferred();
  const rendererFailure = new Error("Renderer business readiness timed out");
  let cleared = false;
  const recovery = recoverDesktopAfterUpdateInstallFailure({
    clearQuitPreparation: () => { cleared = true; },
    prepareRuntime: () => {},
    reloadRenderer: () => renderer.promise,
    startLocalBackend: () => {},
  });

  renderer.reject(rendererFailure);
  await assert.rejects(recovery, (error) => (
    error instanceof AggregateError
    && error.errors.includes(rendererFailure)
  ));
  assert.equal(cleared, false);
});

test("freezes new lifecycle work and waits for admitted work before installation", async () => {
  const gate = createDesktopInstallLifecycleGate();
  const admitted = deferred();
  const operation = gate.run("local-backend:start", () => admitted.promise);
  await Promise.resolve();
  let installReady = false;
  const install = gate.beginInstall().then(() => { installReady = true; });

  await Promise.resolve();
  assert.equal(gate.isInstalling(), true);
  assert.equal(installReady, false);
  await assert.rejects(
    gate.run("local-backend:shutdown", () => Promise.resolve()),
    /unavailable during update installation/u,
  );

  admitted.resolve();
  await operation;
  await install;
  assert.equal(installReady, true);
  gate.beginRecovery();
  gate.finishRecovery();
  await gate.run("local-backend:start", () => Promise.resolve());
});

test("serializes ordinary lifecycle operations", async () => {
  const gate = createDesktopInstallLifecycleGate();
  const first = deferred();
  const order = [];
  const firstOperation = gate.run("first", async () => {
    order.push("first:start");
    await first.promise;
    order.push("first:end");
  });
  const secondOperation = gate.run("second", () => { order.push("second"); });

  await Promise.resolve();
  assert.deepEqual(order, ["first:start"]);
  first.resolve();
  await Promise.all([firstOperation, secondOperation]);
  assert.deepEqual(order, ["first:start", "first:end", "second"]);
});

test("rejects serialized work that was queued before the install freeze but had not started", async () => {
  const gate = createDesktopInstallLifecycleGate({ drainTimeoutMs: 0 });
  const first = deferred();
  let queuedStarted = false;
  const active = gate.run("active", () => first.promise);
  const queued = gate.run("queued", () => { queuedStarted = true; });

  await Promise.resolve();
  await gate.beginInstall();
  first.resolve();
  await active;

  await assert.rejects(queued, /unavailable during update installation/u);
  assert.equal(queuedStarted, false);
});

test("rejects concurrent work frozen before its task microtask executes", async () => {
  const gate = createDesktopInstallLifecycleGate({ drainTimeoutMs: 0 });
  let taskStarted = false;
  const queued = gate.runConcurrent("queued", () => { taskStarted = true; });

  await gate.beginInstall();

  await assert.rejects(queued, /unavailable during update installation/u);
  assert.equal(taskStarted, false);
});

test("waits for admitted backend requests and rejects new ones after freezing", async () => {
  const gate = createDesktopInstallLifecycleGate();
  const request = deferred();
  const admitted = gate.runConcurrent("local-backend:request", () => request.promise);
  await Promise.resolve();
  let installReady = false;
  const install = gate.beginInstall().then(() => { installReady = true; });

  await Promise.resolve();
  assert.equal(installReady, false);
  await assert.rejects(
    gate.runConcurrent("local-backend:request", () => Promise.resolve()),
    /unavailable during update installation/u,
  );
  request.resolve();
  await admitted;
  await install;
  assert.equal(installReady, true);
});

test("force-update freeze stops waiting after the bounded drain window", async () => {
  const gate = createDesktopInstallLifecycleGate({ drainTimeoutMs: 5 });
  const neverSettles = new Promise(() => undefined);
  void gate.runConcurrent("local-backend:request", () => neverSettles, "visibleTurn");
  await Promise.resolve();

  await gate.beginInstall();

  assert.equal(gate.phase(), "installing");
  assert.deepEqual(gate.activeWork(), [{ category: "visibleTurn", count: 1 }]);
});
