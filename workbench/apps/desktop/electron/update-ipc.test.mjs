import assert from "node:assert/strict";
import test from "node:test";

import { registerDesktopUpdateIpc } from "./update-ipc.mjs";

function fixture(coordinatorInput) {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  const calls = [];
  let listener = null;
  const coordinator = {
    status: () => ({ state: "idle" }),
    check: async () => {
      calls.push("check");
    },
    download: async () => {
      calls.push("download");
    },
    requestInstall: async () => {
      calls.push("request");
    },
    cancelInstall: async () => {
      calls.push("cancel");
    },
    restartAndInstall: async () => {
      calls.push("confirm");
    },
    retryRecovery: async () => {
      calls.push("retry");
    },
    preferences: () => ({ automaticChecks: true, backgroundDownloads: true }),
    setPreferences: async (value) => {
      calls.push("preferences");
      return value;
    },
    onState: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  };
  const published = [];
  const dispose = registerDesktopUpdateIpc({
    ipcMain,
    coordinator: coordinatorInput ?? coordinator,
    publishState: (state) => published.push(state),
  });
  return {
    calls,
    coordinator,
    dispose,
    handlers,
    published,
    publish: (state) => listener?.(state),
  };
}

test("registers the narrow update IPC surface", async () => {
  const { calls, handlers } = fixture();
  assert.deepEqual([...handlers.keys()].sort(), [
    "update:cancel-install",
    "update:check",
    "update:download",
    "update:preferences",
    "update:request-install",
    "update:retry-recovery",
    "update:set-preferences",
    "update:status",
  ]);
  assert.deepEqual(await handlers.get("update:status")({}), { state: "idle" });
  await handlers.get("update:check")({});
  await handlers.get("update:request-install")({});
  assert.deepEqual(calls, ["check", "request"]);
});

test("rejects every renderer argument before it reaches the coordinator", async () => {
  const { calls, handlers } = fixture();
  for (const channel of [...handlers.keys()].filter(
    (value) => value !== "update:set-preferences",
  )) {
    await assert.rejects(
      handlers.get(channel)(
        {},
        { channel: "internal", url: "https://evil.example" },
      ),
      /accepts no renderer input/u,
    );
  }
  await assert.rejects(
    handlers.get("update:set-preferences")(
      {},
      { automaticChecks: true },
      "extra",
    ),
    /accepts one preferences object/u,
  );
  assert.deepEqual(calls, []);
});

test("publishes coordinator state and removes handlers on disposal", async () => {
  const { dispose, handlers, published, publish } = fixture();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(published, [{ state: "idle" }]);
  publish({ state: "ready", version: "0.1.46" });
  assert.deepEqual(published, [
    { state: "idle" },
    { state: "ready", version: "0.1.46" },
  ]);
  dispose();
  assert.equal(handlers.size, 0);
  publish({ state: "failed", retryable: true });
  assert.equal(published.length, 2);
});

test("registers immediately and queues early calls until a deferred coordinator binds", async () => {
  let resolveCoordinator;
  const ready = new Promise((resolve) => {
    resolveCoordinator = resolve;
  });
  const fixtureValue = fixture(ready);
  const status = fixtureValue.handlers.get("update:status")({});
  const check = fixtureValue.handlers.get("update:check")({});
  assert.equal(fixtureValue.handlers.size, 8);
  resolveCoordinator(fixtureValue.coordinator);
  assert.deepEqual(await status, { state: "idle" });
  await check;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixtureValue.calls, ["check"]);
  assert.deepEqual(fixtureValue.published, [{ state: "idle" }]);
});

test("disposing before deferred binding removes handlers and never subscribes", async () => {
  let resolveCoordinator;
  const ready = new Promise((resolve) => {
    resolveCoordinator = resolve;
  });
  const fixtureValue = fixture(ready);
  fixtureValue.dispose();
  resolveCoordinator(fixtureValue.coordinator);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixtureValue.handlers.size, 0);
  fixtureValue.publish({ state: "ready", version: "1.0.0" });
  assert.deepEqual(fixtureValue.published, []);
});
