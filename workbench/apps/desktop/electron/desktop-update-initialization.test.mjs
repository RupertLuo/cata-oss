import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopUpdateInitialization } from "./desktop-update-initialization.mjs";
import { registerDesktopUpdateIpc } from "./update-ipc.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fixture(overrides = {}) {
  const calls = [];
  const config = deferred();
  const coordinator = { checkAutomatically: () => calls.push("check") };
  const preferencesStore = {
    read: () => ({ automaticChecks: true, backgroundDownloads: false }),
    write: (value) => value,
  };
  const owner = createDesktopUpdateInitialization({
    loadConfig: () => {
      calls.push("config");
      return config.promise;
    },
    createCoordinator: (value) => {
      assert.equal(value.preferencesStore, preferencesStore);
      calls.push("coordinator");
      return coordinator;
    },
    startPolling: ({ check }) => {
      calls.push("poll");
      check();
      return () => calls.push("stop");
    },
    isQuitting: () => false,
    reportFailure: (operation, error) => calls.push([operation, error]),
    ...overrides,
  });
  return {
    owner,
    calls,
    config,
    coordinator,
    preferencesStore,
    configure: () => config.resolve({ deviceId: "device", preferencesStore }),
  };
}

test("initialization is deferred and shared; polling stops once and can restart after recovery", async () => {
  const f = fixture();
  assert.deepEqual(f.calls, []);
  assert.equal(f.owner.begin(), f.owner.ready);
  assert.equal(f.owner.begin(), f.owner.ready);
  assert.deepEqual(f.calls, ["config"]);
  f.configure();
  assert.equal(await f.owner.ready, f.coordinator);
  f.owner.startPolling();
  f.owner.stopPolling();
  f.owner.stopPolling();
  f.owner.startPolling();
  f.owner.close();
  f.owner.close();
  f.owner.startPolling();
  await f.owner.begin();
  assert.deepEqual(f.calls, [
    "config",
    "coordinator",
    "poll",
    "check",
    "stop",
    "poll",
    "check",
    "stop",
  ]);
});

test("configuration or coordinator failure settles waiting IPC with unavailable updater", async () => {
  for (const phase of ["config", "coordinator"]) {
    const error = new Error(phase);
    const f = fixture(
      phase === "coordinator"
        ? {
            createCoordinator: () => {
              throw error;
            },
          }
        : {},
    );
    const handlers = new Map();
    const dispose = registerDesktopUpdateIpc({
      ipcMain: {
        handle: (name, fn) => handlers.set(name, fn),
        removeHandler: (name) => handlers.delete(name),
      },
      coordinator: f.owner.ready,
      authorize: () => {},
      publishState: () => {},
    });
    const status = handlers.get("update:status")({});
    f.owner.begin();
    if (phase === "config") f.config.reject(error);
    else f.configure();
    assert.deepEqual(await status, { state: "failed", retryable: true });
    const unavailable = await f.owner.ready;
    assert.deepEqual(
      await unavailable.preferences(),
      phase === "config"
        ? { automaticChecks: false, backgroundDownloads: false }
        : f.preferencesStore.read(),
    );
    await assert.rejects(unavailable.requestInstall(), /unavailable/);
    assert.deepEqual(f.calls.at(-1), ["desktop-update.post-ready", error]);
    assert.equal(f.calls.includes("poll"), false);
    dispose();
    f.owner.close();
    assert.equal(handlers.size, 0);
  }
});

test("close settles readiness before initialization and prevents later acquisition", async () => {
  const f = fixture();
  f.owner.close();
  assert.deepEqual((await f.owner.ready).status(), {
    state: "failed",
    retryable: true,
  });
  await f.owner.begin();
  f.owner.startPolling();
  assert.deepEqual(f.calls, []);
});

test("close during configuration settles waiting callers and ignores late success or failure", async () => {
  for (const fail of [false, true]) {
    const f = fixture();
    f.owner.begin();
    f.owner.close();
    const result = await f.owner.ready;
    if (fail) f.config.reject(new Error("late failure"));
    else f.configure();
    await Promise.resolve();
    assert.equal(await f.owner.begin(), result);
    assert.equal(f.calls.includes("coordinator"), false);
    assert.equal(f.calls.includes("poll"), false);
  }
});

test("quit intent before or during initialization does not acquire updater resources", async () => {
  for (const quitBefore of [false, true]) {
    let quitting = quitBefore;
    const f = fixture({ isQuitting: () => quitting });
    f.owner.begin();
    quitting = true;
    f.configure();
    assert.deepEqual((await f.owner.ready).status(), {
      state: "failed",
      retryable: true,
    });
    assert.equal(f.calls.includes("coordinator"), false);
    assert.equal(f.calls.includes("poll"), false);
  }
});

test("failed polling release retains its lease for the next shutdown attempt", async () => {
  let attempts = 0;
  const f = fixture({
    startPolling: () => () => {
      if (++attempts === 1) throw new Error("stop failed");
    },
  });
  f.owner.begin();
  f.configure();
  await f.owner.ready;
  assert.throws(() => f.owner.stopPolling(), /stop failed/);
  f.owner.close();
  f.owner.close();
  assert.equal(attempts, 2);
});
