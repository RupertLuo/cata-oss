import assert from "node:assert/strict";
import test from "node:test";
import { createOrdinaryQuitCoordinator } from "./desktop-quit.mjs";
import { createDesktopOperationalLifecycle } from "./desktop-operational-lifecycle.mjs";

function fixture() {
  const calls = [];
  let approve = false;
  let handoff = false;
  let failCleanup = false;
  const lifecycle = createDesktopOperationalLifecycle({
    acquireResources: async () => {},
    stopPolling: () => calls.push("stop-polling"),
    shutdownLocalBackendProcess: async () => calls.push("stop-backend"),
    cancelDesktopModelsPreparation: async () => calls.push("cancel-models"),
    releaseDesktopRuntimePreparation: async () => calls.push("release-models"),
    recordElectronBestEffortFailure: () => {},
  });
  lifecycle.begin().register("host", () => {
    calls.push("close-host");
    if (failCleanup) throw new Error("host busy");
  });
  const startup = new AbortController();
  const begin = createOrdinaryQuitCoordinator({
    getEditorHost: () => ({
      closeAll: async (options) => {
        assert.equal(options, undefined, "dirty close must never be forced");
        calls.push("ask-editor");
        return typeof approve === "boolean" ? approve : approve.promise;
      },
    }),
    isHandoffPreparing: () => handoff,
    prepareQuit: async () => {
      startup.abort();
      await lifecycle.shutdown({ reason: "ordinary-quit" });
      calls.push("close-process-resources");
      return true;
    },
    finishQuit: () => calls.push("quit"),
  });
  return {
    calls,
    lifecycle,
    startup,
    begin,
    approve: (value) => {
      approve = value;
    },
    handoff: (value) => {
      handoff = value;
    },
    failCleanup: (value) => {
      failCleanup = value;
    },
  };
}

test("canceling a dirty editor leaves startup and host available, then a later quit succeeds", async () => {
  const f = fixture();
  const resources = f.lifecycle.current();
  await f.begin();
  assert.deepEqual(f.calls, ["ask-editor"]);
  assert.equal(f.startup.signal.aborted, false);
  assert.equal(f.lifecycle.current(), resources);
  assert.doesNotThrow(() => f.lifecycle.requireWork("continue-editing"));
  f.approve(true);
  await f.begin();
  assert.equal(f.startup.signal.aborted, true);
  assert.equal(f.lifecycle.current(), null);
  assert.deepEqual(f.calls.slice(1), [
    "ask-editor",
    "stop-polling",
    "stop-backend",
    "cancel-models",
    "release-models",
    "close-host",
    "close-process-resources",
    "quit",
  ]);
});

test("concurrent quit requests share pending editor consent and cancellation can retry", async () => {
  const f = fixture();
  const consent = Promise.withResolvers();
  f.approve(consent);
  const first = f.begin();
  assert.equal(f.begin(), first);
  assert.deepEqual(f.calls, ["ask-editor"]);
  consent.resolve(false);
  await first;
  f.approve(true);
  await f.begin();
  assert.equal(f.calls.filter((call) => call === "quit").length, 1);
});

test("failed host cleanup does not quit and a later request retries its retained owner", async () => {
  const f = fixture();
  f.approve(true);
  f.failCleanup(true);
  await f.begin();
  assert.equal(f.calls.includes("quit"), false);
  assert.equal(f.calls.includes("close-process-resources"), false);
  assert.equal(f.lifecycle.current().phase(), "closing");
  f.failCleanup(false);
  await f.begin();
  assert.equal(f.lifecycle.current(), null);
  assert.equal(f.calls.filter((call) => call === "quit").length, 1);
});

test("ordinary quit cannot start while update handoff owns shutdown", () => {
  const f = fixture();
  f.handoff(true);
  assert.equal(f.begin(), undefined);
  assert.deepEqual(f.calls, []);
  assert.equal(f.startup.signal.aborted, false);
});
