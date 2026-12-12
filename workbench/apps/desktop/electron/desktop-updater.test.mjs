// Core regression: trusted feed selection, updater state and consent/shutdown/install recovery.
// Fixture owner: each coordinator gets independent fake updater/native EventEmitters, SDK/fetch
// and Backend replies; individual cases own gate, preference writer and handoff completion.
// Trigger: updater coordinator, audience/feed contract, install sequencing or these fixtures change.
// Minimum entry: node --test apps/desktop/electron/desktop-updater.test.mjs
// Does not prove remote audience authorization, a real download, installer or platform qualification;
// platform names below select injected JS branches, not native platform execution.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  createDesktopUpdaterCoordinator,
  electronBuilderFeedDirectory,
  readLocalBackendAccountSnapshot,
  resolveDesktopUpdateChannel,
} from "./desktop-updater.mjs";

import { confirmDesktopUpdateInstall } from "./desktop-quit.mjs";
import { createDesktopInstallLifecycleGate } from "./desktop-update-install-lifecycle.mjs";

const DEVICE_ID = "11111111-1111-4111-8111-111111111111";

function brokerResponse(value, status = 200) {
  return {
    status,
    headers: [],
    body: Buffer.from(JSON.stringify(value)).toString("base64"),
  };
}

class FakeUpdater extends EventEmitter {
  constructor() {
    super();
    this.feed = null;
    this.checks = 0;
    this.installs = 0;
  }

  setFeedURL(feed) {
    this.feed = feed;
  }

  async checkForUpdates() {
    this.checks += 1;
  }

  async downloadUpdate() {}

  quitAndInstall() {
    this.installs += 1;
  }

  normalQuit() {
    if (this.autoInstallOnAppQuit) this.quitAndInstall();
  }
}

function updateResult(overrides = {}) {
  return {
    updateAvailable: true,
    updateUrl: "https://download.wisetokenai.com/desktop-updates/release/Cata.exe",
    changelog: "",
    critical: false,
    isIntermediateRequired: false,
    possibleRollback: false,
    packageUrls: [{
      package: "yml",
      url: "https://download.wisetokenai.com/desktop-updates/release/latest.yml?signature=secret",
    }],
    source: "api",
    ...overrides,
  };
}

function coordinator(overrides = {}) {
  const updater = overrides.updater ?? new FakeUpdater();
  const nativeUpdater = overrides.nativeUpdater ?? new EventEmitter();
  const sdkCalls = [];
  const faynoClient = overrides.faynoClient ?? {
    async checkForUpdates(options) {
      sdkCalls.push(options);
      return updateResult();
    },
  };
  const requestLocalBackend = overrides.requestLocalBackend ?? (async () => brokerResponse({
    account: {
      authenticated: false,
      access: "signedOut",
      capabilities: [],
    },
  }));
  const fetchImpl = overrides.fetchImpl ?? (async () => Response.json({ channel: "stable" }));
  const shutdownLocalBackend = overrides.shutdownLocalBackend ?? (async () => {});
  return {
    sdkCalls,
    updater,
    value: createDesktopUpdaterCoordinator({
      updater,
      nativeUpdater,
      faynoClient,
      requestLocalBackend,
      fetchImpl,
      shutdownLocalBackend,
      deviceId: DEVICE_ID,
      currentVersion: "0.1.45",
      platform: "win32",
      arch: "x64",
      packaged: true,
      audienceUrl: "https://updates-api.wisetokenai.com/catalyst/desktop-update-audience",
      ...overrides,
    }),
  };
}

test("reads only an active, authenticated id from the projected Local Backend snapshot", async () => {
  const calls = [];
  const active = await readLocalBackendAccountSnapshot(async (descriptor) => {
    calls.push(descriptor);
    return brokerResponse({
      account: {
        authenticated: true,
        access: "active",
        user: { id: "user-1", email: "private@example.test", name: "Private", role: "user" },
        capabilities: [],
      },
    });
  });
  assert.equal(active, "user-1");
  assert.deepEqual(calls, [{
    method: "GET",
    path: "/v1/snapshot",
    headers: [["accept", "application/json"]],
  }]);

  for (const response of [
    brokerResponse({ account: { authenticated: false, access: "signedOut", capabilities: [] } }),
    brokerResponse({ account: { authenticated: true, access: "inviteRequired", capabilities: [] } }),
    brokerResponse({ account: { authenticated: true, access: "active", user: { id: "slash/user" } } }),
    brokerResponse({ account: { authenticated: true, access: "active", user: { id: "user" } } }, 503),
    brokerResponse({ authenticated: true, access: "active", user: { id: "legacy-shape" } }),
    { status: 200, headers: [], body: "not-base64-json" },
  ]) {
    assert.equal(await readLocalBackendAccountSnapshot(async () => response), null);
  }
});

test("resolves internal only from the exact audience response", async () => {
  const urls = [];
  const channel = await resolveDesktopUpdateChannel({
    userId: "user-1",
    audienceUrl: "https://updates-api.wisetokenai.com/catalyst/desktop-update-audience",
    fetchImpl: async (url) => {
      urls.push(String(url));
      return Response.json({ channel: "internal" });
    },
  });
  assert.equal(channel, "internal");
  assert.equal(
    urls[0],
    "https://updates-api.wisetokenai.com/catalyst/desktop-update-audience?user_id=user-1",
  );

  for (const response of [
    Response.json({ channel: "stable" }),
    Response.json({ channel: "internal", user: "leak" }),
    Response.json({ channel: "preview" }),
    Response.json({ channel: "internal" }, { status: 503 }),
  ]) {
    assert.equal(await resolveDesktopUpdateChannel({
      userId: "user-1",
      audienceUrl: "https://updates-api.wisetokenai.com/catalyst/desktop-update-audience",
      fetchImpl: async () => response,
    }), "stable");
  }
  assert.equal(await resolveDesktopUpdateChannel({
    userId: "user-1",
    audienceUrl: "https://updates-api.wisetokenai.com/catalyst/desktop-update-audience",
    fetchImpl: async () => { throw new Error("offline"); },
  }), "stable");
  assert.equal(await resolveDesktopUpdateChannel({
    userId: null,
    audienceUrl: "https://updates-api.wisetokenai.com/catalyst/desktop-update-audience",
    fetchImpl: async () => { throw new Error("must not fetch"); },
  }), "stable");
});

test("accepts only trusted Electron Builder YAML package URLs", () => {
  assert.equal(
    electronBuilderFeedDirectory(updateResult()),
    "https://download.wisetokenai.com/desktop-updates/release/",
  );
  for (const packageUrls of [
    [],
    [{ package: "exe", url: "https://download.wisetokenai.com/release/Cata.exe" }],
    [{ package: "yml", url: "http://download.wisetokenai.com/release/latest.yml" }],
    [{ package: "yml", url: "https://evil.example/release/latest.yml" }],
    [{ package: "yml", url: "https://download.wisetokenai.com/release/latest.json" }],
    [{ package: "yml", url: "https://user@download.wisetokenai.com/release/latest.yml" }],
  ]) {
    assert.throws(() => electronBuilderFeedDirectory(updateResult({ packageUrls })), /YAML feed/u);
  }
});

test("checks the official SDK with stable defaults and configures electron-updater", async () => {
  const { sdkCalls, updater, value } = coordinator();
  await value.check();

  assert.deepEqual(sdkCalls, [{
    owner: "updates",
    appName: "desktop",
    version: "0.1.45",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    deviceId: DEVICE_ID,
  }]);
  assert.deepEqual(updater.feed, {
    provider: "generic",
    url: "https://download.wisetokenai.com/desktop-updates/release/",
  });
  assert.equal(updater.checks, 1);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.allowDowngrade, false);
  assert.equal(updater.disableDifferentialDownload, false);
});

test("uses stable feed when Local Backend is unavailable", async () => {
  let audienceCalls = 0;
  const { sdkCalls, updater, value } = coordinator({
    requestLocalBackend: async () => {
      throw new Error("local backend unavailable");
    },
    fetchImpl: async () => {
      audienceCalls += 1;
      throw new Error("audience must not be queried without an active user");
    },
  });

  await value.check();

  assert.deepEqual(sdkCalls, [{
    owner: "updates",
    appName: "desktop",
    version: "0.1.45",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    deviceId: DEVICE_ID,
  }]);
  assert.equal(audienceCalls, 0);
  assert.deepEqual(updater.feed, {
    provider: "generic",
    url: "https://download.wisetokenai.com/desktop-updates/release/",
  });
  assert.equal(updater.checks, 1);
});

test("a normal app quit never installs an already downloaded update", () => {
  const updater = new FakeUpdater();
  const { value } = coordinator({ updater });
  updater.emit("update-downloaded", { version: "0.1.46" });

  updater.normalQuit();

  assert.deepEqual(value.status(), { state: "ready", version: "0.1.46" });
  assert.equal(updater.installs, 0);
});

test("uses internal only for a verified active ADMIN audience", async () => {
  const { sdkCalls, value } = coordinator({
    requestLocalBackend: async () => brokerResponse({
      account: {
        authenticated: true,
        access: "active",
        user: { id: "admin-user" },
        capabilities: [],
      },
    }),
    fetchImpl: async () => Response.json({ channel: "internal" }),
  });
  await value.check();
  assert.equal(sdkCalls[0].channel, "internal");
});

test("does not contact Fayno or electron-updater in unpackaged development", async () => {
  let sdkChecks = 0;
  const updater = new FakeUpdater();
  const { value } = coordinator({
    packaged: false,
    updater,
    faynoClient: { checkForUpdates: async () => { sdkChecks += 1; return updateResult(); } },
  });
  await value.check();
  assert.equal(sdkChecks, 0);
  assert.equal(updater.checks, 0);
  assert.deepEqual(value.status(), { state: "idle" });
});

test("maps updater events into sanitized renderer state and supports unsubscribe", async () => {
  const { updater, value } = coordinator();
  const states = [];
  const unsubscribe = value.onState((state) => states.push(state));
  await value.check();
  updater.emit("update-available", { version: "0.1.46" });
  updater.emit("download-progress", { percent: 27.9 });
  updater.emit("update-downloaded", { version: "0.1.46" });
  unsubscribe();
  updater.emit("error", new Error("https://signed.example/?secret=leak"));

  assert.deepEqual(states, [
    { state: "checking" },
    { state: "available", version: "0.1.46" },
    { state: "downloading", version: "0.1.46", progressPercent: 27 },
    { state: "ready", version: "0.1.46" },
  ]);
  assert.deepEqual(value.status(), { state: "ready", version: "0.1.46" });
  assert.equal(JSON.stringify(value.status()).includes("secret"), false);
});

test("exposes only bounded plain-text release notes", () => {
  const unsafe = coordinator();
  unsafe.updater.emit("update-available", {
    version: "0.1.46",
    releaseNotes: "<strong>remote HTML</strong>",
  });
  assert.deepEqual(unsafe.value.status(), { state: "available", version: "0.1.46" });

  const safe = coordinator();
  safe.updater.emit("update-available", {
    version: "0.1.46",
    releaseNotes: "修复更新恢复\n提升会议稳定性",
  });
  assert.deepEqual(safe.value.status(), {
    state: "available",
    version: "0.1.46",
    releaseNotes: "修复更新恢复\n提升会议稳定性",
  });
});

test("uses Fayno changelog when Electron metadata omits release notes", async () => {
  const { updater, value } = coordinator({
    faynoClient: {
      checkForUpdates: async () => updateResult({ changelog: "Fayno 版本说明" }),
    },
  });
  await value.check();
  updater.emit("update-available", { version: "0.1.46" });
  assert.deepEqual(value.status(), {
    state: "available",
    version: "0.1.46",
    releaseNotes: "Fayno 版本说明",
  });
});

test("on macOS waits for the native updater before reporting a downloaded update ready", () => {
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  let nativeChecks = 0;
  nativeUpdater.checkForUpdates = () => { nativeChecks += 1; };
  const { value } = coordinator({ updater, nativeUpdater, platform: "darwin" });

  updater.emit("update-available", { version: "0.1.46" });
  updater.emit("update-downloaded", { version: "0.1.46" });
  assert.equal(nativeChecks, 1);
  assert.deepEqual(value.status(), {
    state: "downloading",
    version: "0.1.46",
    progressPercent: 100,
  });

  nativeUpdater.emit("update-downloaded");
  assert.deepEqual(value.status(), { state: "ready", version: "0.1.46" });
});

test("on macOS never enters MacUpdater's uncancellable pre-download install wait", async () => {
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  let squirrelDownloadedUpdate = false;
  let uncancellableListenerAdded = false;
  nativeUpdater.checkForUpdates = () => {};
  nativeUpdater.on("update-downloaded", () => { squirrelDownloadedUpdate = true; });
  updater.quitAndInstall = () => {
    updater.installs += 1;
    if (!squirrelDownloadedUpdate) {
      uncancellableListenerAdded = true;
      nativeUpdater.on("update-downloaded", () => nativeUpdater.emit("before-quit-for-update"));
      return;
    }
    nativeUpdater.emit("before-quit-for-update");
  };
  const { value } = coordinator({ updater, nativeUpdater, platform: "darwin" });

  updater.emit("update-downloaded", { version: "0.1.46" });
  await assert.rejects(value.restartAndInstall(), /not confirmed/u);
  nativeUpdater.emit("update-downloaded");
  await value.requestInstall();
  await value.restartAndInstall();

  assert.equal(updater.installs, 1);
  assert.equal(uncancellableListenerAdded, false);
});

test("no update returns idle and SDK/update failures are retryable", async () => {
  const noUpdate = coordinator({
    faynoClient: { checkForUpdates: async () => updateResult({ updateAvailable: false, packageUrls: [] }) },
  });
  await noUpdate.value.check();
  assert.deepEqual(noUpdate.value.status(), { state: "idle" });
  assert.equal(noUpdate.updater.checks, 0);

  const failed = coordinator({
    faynoClient: { checkForUpdates: async () => { throw new Error("private URL"); } },
  });
  await failed.value.check();
  assert.deepEqual(failed.value.status(), { state: "failed", retryable: true });
});

test("serializes repeated checks", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const { value } = coordinator({
    faynoClient: { checkForUpdates: async () => { calls += 1; await pending; return updateResult({ updateAvailable: false }); } },
  });
  const first = value.check();
  const second = value.check();
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

for (const blockedState of ["available", "downloading", "ready"]) {
  test(`does not restart the update download while ${blockedState}`, async () => {
    const { sdkCalls, updater, value } = coordinator();
    updater.emit("update-available", { version: "0.1.46" });
    if (blockedState === "downloading") {
      updater.emit("download-progress", { percent: 42 });
    } else if (blockedState === "ready") {
      updater.emit("update-downloaded", { version: "0.1.46" });
    }

    await value.check();
    assert.equal(sdkCalls.length, 0);
  });
}

test("restarts only a downloaded update after Local Backend shuts down", async () => {
  const order = [];
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  updater.quitAndInstall = () => {
    order.push("install");
    updater.installs += 1;
    nativeUpdater.emit("before-quit-for-update");
  };
  const { value } = coordinator({
    updater,
    nativeUpdater,
    beforeInstallShutdown: () => { order.push("freeze"); },
    shutdownLocalBackend: async () => { order.push("shutdown"); },
    beforeQuitAndInstall: () => { order.push("mark-installing"); },
    beforeNativeHandoff: () => { order.push("flush-writers"); },
  });

  await assert.rejects(value.restartAndInstall(), /not confirmed/u);
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();
  await Promise.all([value.restartAndInstall(), value.restartAndInstall()]);
  assert.deepEqual(order, ["freeze", "shutdown", "mark-installing", "flush-writers", "install"]);
  assert.equal(updater.installs, 1);
});

test("keeps installation pending until the native updater accepts the quit handoff", async () => {
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  const { value } = coordinator({ updater, nativeUpdater });
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();

  let settled = false;
  const install = value.restartAndInstall().finally(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updater.installs, 1);
  assert.equal(settled, false);

  nativeUpdater.emit("before-quit-for-update");
  await install;
  assert.equal(settled, true);
});

test("does not start a competing update check during quit preparation", async () => {
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  const { sdkCalls, value } = coordinator({ updater, nativeUpdater });
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();

  const install = value.restartAndInstall();
  await value.check();
  assert.equal(sdkCalls.length, 0);

  await new Promise((resolve) => setImmediate(resolve));
  nativeUpdater.emit("before-quit-for-update");
  await install;
});

for (const timing of ["synchronous", "asynchronous"]) {
  test(`rolls back and rejects after a ${timing} updater installation error`, async () => {
    const order = [];
    const updater = new FakeUpdater();
    const nativeUpdater = new EventEmitter();
    const failure = new Error(`${timing} install failed`);
    updater.quitAndInstall = () => {
      order.push("install");
      if (timing === "synchronous") {
        updater.emit("error", failure);
        updater.emit("error", new Error("duplicate failure signal"));
      }
      else setImmediate(() => updater.emit("error", failure));
    };
    const { value } = coordinator({
      updater,
      nativeUpdater,
      platform: timing === "asynchronous" ? "darwin" : "win32",
      beforeInstallShutdown: async () => { order.push("freeze"); },
      shutdownLocalBackend: async () => { order.push("shutdown"); },
      beforeQuitAndInstall: async () => { order.push("prepare"); },
      afterQuitAndInstallFailure: async (error) => {
        assert.equal(error, failure);
        order.push("rollback");
      },
    });
    if (timing === "asynchronous") nativeUpdater.emit("update-downloaded");
    updater.emit("update-downloaded", { version: "0.1.46" });
    await value.requestInstall();

    await assert.rejects(value.restartAndInstall(), failure);
    assert.deepEqual(order, ["freeze", "shutdown", "prepare", "install", "rollback"]);
    assert.deepEqual(value.status(), { state: "ready", version: "0.1.46" });
    assert.equal(nativeUpdater.listenerCount("before-quit-for-update"), 0);
  });
}

test("on Windows does not roll back after quitAndInstall has scheduled its native handoff", async () => {
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  let rollbacks = 0;
  updater.quitAndInstall = () => {
    queueMicrotask(() => updater.emit("error", new Error("asynchronous NSIS spawn failure")));
    setImmediate(() => nativeUpdater.emit("before-quit-for-update"));
  };
  const { value } = coordinator({
    updater,
    nativeUpdater,
    platform: "win32",
    afterQuitAndInstallFailure: async () => { rollbacks += 1; },
  });
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();

  await value.restartAndInstall();
  assert.equal(rollbacks, 0);
});

test("on Windows bounds an unobservable native handoff without speculative recovery", async () => {
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  let unknownHandoffs = 0;
  let rollbacks = 0;
  const { sdkCalls, value } = coordinator({
    updater,
    nativeUpdater,
    platform: "win32",
    nativeHandoffTimeoutMs: 5,
    onNativeHandoffUnknown: () => { unknownHandoffs += 1; },
    afterQuitAndInstallFailure: async () => { rollbacks += 1; },
  });
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();

  await value.restartAndInstall();

  assert.equal(updater.installs, 1);
  assert.equal(unknownHandoffs, 1);
  assert.equal(rollbacks, 0);
  assert.deepEqual(value.status(), { state: "handoffUnknown", version: "0.1.46" });
  assert.equal(nativeUpdater.listenerCount("before-quit-for-update"), 0);
  assert.equal(updater.listenerCount("error"), 1);
  updater.emit("error", new Error("late updater error"));
  await value.check();
  assert.deepEqual(value.status(), { state: "handoffUnknown", version: "0.1.46" });
  assert.equal(sdkCalls.length, 0);
  await assert.rejects(value.restartAndInstall(), /not confirmed/u);
});

test("reports both the install and recovery failures without leaving installation locked", async () => {
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  updater.quitAndInstall = () => updater.emit("error", new Error("install failed"));
  const { value } = coordinator({
    updater,
    nativeUpdater,
    afterQuitAndInstallFailure: async () => { throw new Error("recovery failed"); },
  });
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();

  await assert.rejects(value.restartAndInstall(), (error) => (
    error instanceof AggregateError
    && error.errors.some((candidate) => candidate.message === "install failed")
    && error.errors.some((candidate) => candidate.message === "recovery failed")
  ));
  assert.deepEqual(value.status(), {
    state: "failed",
    retryable: true,
    recoveryRequired: true,
  });
});

test("does not install when Local Backend shutdown fails", async () => {
  const order = [];
  let rollbacks = 0;
  const { updater, value } = coordinator({
    beforeInstallShutdown: async () => { order.push("freeze"); },
    shutdownLocalBackend: async () => { order.push("shutdown"); throw new Error("busy"); },
    afterQuitAndInstallFailure: async () => { order.push("rollback"); rollbacks += 1; },
  });
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();
  await assert.rejects(value.restartAndInstall(), /busy/u);
  assert.equal(updater.installs, 0);
  assert.equal(rollbacks, 1);
  assert.deepEqual(order, ["freeze", "shutdown", "rollback"]);
  assert.deepEqual(value.status(), { state: "ready", version: "0.1.46" });
});

test("does not enter native handoff when process writer flush fails", async () => {
  const order = [];
  const failure = new Error("writer flush failed");
  const { updater, value } = coordinator({
    beforeInstallShutdown: async () => { order.push("freeze"); },
    shutdownLocalBackend: async () => { order.push("shutdown"); },
    beforeQuitAndInstall: async () => { order.push("host-cleanup"); },
    beforeNativeHandoff: async () => { order.push("flush"); throw failure; },
    afterQuitAndInstallFailure: async () => { order.push("rollback"); },
  });
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();

  await assert.rejects(value.restartAndInstall(), failure);

  assert.equal(updater.installs, 0);
  assert.deepEqual(order, ["freeze", "shutdown", "host-cleanup", "flush", "rollback"]);
  assert.deepEqual(value.status(), { state: "ready", version: "0.1.46" });
});

test("requires a separate confirmation and cancel never freezes lifecycle", async () => {
  let freezes = 0;
  const { updater, value } = coordinator({
    beforeInstallShutdown: async () => { freezes += 1; },
    getInstallReadiness: async () => ({
      schemaVersion: 1,
      complete: true,
      categories: [{ category: "automationRun", count: 2 }],
    }),
  });
  updater.emit("update-downloaded", { version: "0.1.46" });

  await value.requestInstall();
  assert.deepEqual(value.status(), {
    state: "confirming",
    version: "0.1.46",
    readiness: {
      schemaVersion: 1,
      complete: true,
      categories: [{ category: "automationRun", count: 2 }],
    },
  });
  assert.equal(value.cancelInstall(), true);
  assert.equal(freezes, 0);
  assert.deepEqual(value.status(), { state: "ready", version: "0.1.46" });
});

test("coalesces concurrent install confirmation requests", async () => {
  let confirmations = 0;
  let readinessReads = 0;
  let releaseConfirmation;
  const confirmation = new Promise((resolve) => { releaseConfirmation = resolve; });
  const { updater, value } = coordinator({
    getInstallReadiness: async () => {
      readinessReads += 1;
      return { schemaVersion: 1, complete: true, categories: [] };
    },
    confirmInstall: async () => {
      confirmations += 1;
      return confirmation;
    },
  });
  updater.emit("update-downloaded", { version: "0.1.46" });

  const first = value.requestInstall();
  const second = value.requestInstall();
  assert.equal(first, second);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readinessReads, 1);
  assert.equal(confirmations, 1);

  releaseConfirmation(false);
  await first;
  assert.deepEqual(value.status(), { state: "ready", version: "0.1.46" });
});

test("persists independent automatic check and background download preferences", async () => {
  const saved = [];
  const { updater, value } = coordinator({
    initialPreferences: { automaticChecks: false, backgroundDownloads: false },
    savePreferences: async (preferences) => { saved.push(preferences); return preferences; },
  });
  assert.equal(updater.autoDownload, false);
  await value.checkAutomatically();
  assert.equal(updater.checks, 0);

  assert.deepEqual(await value.setPreferences({
    automaticChecks: true,
    backgroundDownloads: true,
  }), { automaticChecks: true, backgroundDownloads: true });
  assert.equal(updater.autoDownload, true);
  assert.deepEqual(saved, [{ automaticChecks: true, backgroundDownloads: true }]);
});

test("does not advance update preferences when durable persistence is uncertain", async () => {
  const failure = Object.assign(
    new Error("Desktop update preferences may be visible but were not proven durable."),
    { code: "UPDATE_PREFERENCES_COMMIT_OUTCOME_UNCERTAIN" },
  );
  const { updater, value } = coordinator({
    initialPreferences: { automaticChecks: false, backgroundDownloads: false },
    savePreferences: async () => { throw failure; },
  });

  await assert.rejects(value.setPreferences({
    automaticChecks: true,
    backgroundDownloads: true,
  }), failure);

  assert.deepEqual(value.preferences(), {
    automaticChecks: false,
    backgroundDownloads: false,
  });
  assert.equal(updater.autoDownload, false);
});


// Core regression: editor cancellation keeps work admitted; retry completes native handoff.
// This case owns its gate, updater and native observer. Trigger: consent/install lifecycle changes.
// Minimum entry: node --test --test-name-pattern='^canceling a dirty editor after update consent keeps work admitted and a later install succeeds$' apps/desktop/electron/desktop-updater.test.mjs
// Does not prove real Electron quit or platform installer handoff.
test("canceling a dirty editor after update consent keeps work admitted and a later install succeeds", async () => {
  const calls = [];
  let allowClose = false;
  let unknownHandoffs = 0;
  const gate = createDesktopInstallLifecycleGate();
  const window = { isDestroyed: () => false };
  const updater = new FakeUpdater();
  const nativeUpdater = new EventEmitter();
  const nativeInstallStarted = Promise.withResolvers();
  updater.quitAndInstall = () => {
    updater.installs += 1;
    nativeInstallStarted.resolve();
  };
  const { value } = coordinator({
    updater,
    nativeUpdater,
    getInstallReadiness: async () => ({ schemaVersion: 1, complete: true, categories: [] }),
    confirmInstall: (state) => confirmDesktopUpdateInstall({
      getWindow: () => window,
      getEditorHost: () => ({ closeAll: async (options) => {
        assert.equal(options, undefined);
        calls.push("editor-consent");
        return allowClose;
      } }),
      dialog: { showMessageBox: async () => ({ response: 1 }) },
    }, state),
    beforeInstallShutdown: async () => { calls.push("freeze"); await gate.beginInstall(); },
    shutdownLocalBackend: async () => calls.push("shutdown"),
    beforeQuitAndInstall: async () => calls.push("host-cleanup"),
    beforeNativeHandoff: async () => calls.push("flush"),
    onNativeHandoffUnknown: () => { unknownHandoffs += 1; },
  });
  updater.emit("update-downloaded", { version: "0.1.46" });
  await value.requestInstall();
  assert.deepEqual(calls, ["editor-consent"]);
  assert.equal(updater.installs, 0);
  assert.equal(value.status().state, "ready");
  assert.equal(await gate.runConcurrent("continue-editing", async () => "available"), "available");
  allowClose = true;
  const install = value.requestInstall();
  await nativeInstallStarted.promise;
  try {
    assert.deepEqual(calls.slice(1), ["editor-consent", "freeze", "shutdown", "host-cleanup", "flush"]);
    assert.equal(nativeUpdater.listenerCount("before-quit-for-update"), 1);
  } finally {
    nativeUpdater.emit("before-quit-for-update");
    await install;
  }
  assert.equal(updater.installs, 1);
  assert.deepEqual(value.status(), { state: "installing", version: "0.1.46" });
  assert.equal(unknownHandoffs, 0);
  assert.equal(nativeUpdater.listenerCount("before-quit-for-update"), 0);
});
