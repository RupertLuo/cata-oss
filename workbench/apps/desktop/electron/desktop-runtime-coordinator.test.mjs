import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";

import {
  developmentDesktopRuntimeRoot,
  prepareDesktopRuntime,
  terminateDesktopRuntimeInstaller,
} from "./desktop-runtime-coordinator.mjs";
import {
  completedChild,
  createFixture,
  createTestLauncher,
  event,
  hangingChild,
  runningInstallerChild,
  scriptedChild,
} from "./desktop-runtime-coordinator.fixture.mjs";

test("non-packaged Runtime preparation remains disabled without an explicit development opt-in", async (t) => {
  const fixture = await createFixture(t);
  let spawned = false;
  const result = await prepareDesktopRuntime({
    ...fixture.options,
    app: { isPackaged: false },
    spawnImpl: () => { spawned = true; return completedChild(fixture); },
  });
  assert.equal(result.resolution, null);
  assert.equal(spawned, false);
});

test("development Runtime preparation rejects arbitrary cache roots outside the isolated data root", async (t) => {
  const fixture = await createFixture(t);
  await assert.rejects(
    prepareDesktopRuntime({
      ...fixture.options,
      app: { isPackaged: false, getPath: fixture.options.app.getPath },
      allowDevelopment: true,
      runtimeRoot: path.join(fixture.options.app.getPath("home"), "unapproved-runtime-cache"),
    }),
    /Development Desktop Runtime root must stay inside the isolated data root/,
  );
});

test("development Runtime preparation uses schema 2 vendor state and a reusable short cache root", async (t) => {
  const fixture = await createFixture(t);
  const userDataRoot = fixture.options.userDataRoot;
  const runtimeRoot = developmentDesktopRuntimeRoot(
    fixture.options.app.getPath("home"),
    "windows-x64",
  );
  const leasePath = path.join(runtimeRoot, "leases", "lease.json");
  const resolutionPath = path.join(runtimeRoot, "resolution.json");
  const resolution = {
    ...fixture.resolution,
    components: {
      funasr: path.join(runtimeRoot, "components", "funasr", "a".repeat(64)),
    },
    resolutionPath,
    leasePath,
  };
  await mkdir(path.dirname(leasePath), { recursive: true });
  await writeFile(leasePath, "{}");
  await writeFile(resolutionPath, JSON.stringify(resolution));
  await writeFile(path.join(fixture.options.vendorRoot, "active.json"), JSON.stringify({
    schemaVersion: 2,
    platform: "windows-x64",
    core: "bin/core.exe",
  }));

  let invocation;
  const result = await prepareDesktopRuntime({
    ...fixture.options,
    app: { isPackaged: false, getPath: fixture.options.app.getPath },
    allowDevelopment: true,
    runtimeRoot,
    spawnImpl: (command, args, options) => {
      invocation = { command, args, options };
      return completedChild({ ...fixture, resolution });
    },
  });

  assert.equal(invocation.command, fixture.core);
  assert.deepEqual(invocation.args, [
    "install-desktop-runtime",
    "--platform", "windows-x64",
    "--lock", fixture.lock,
    "--runtime-root", runtimeRoot,
    "--json-lines",
  ]);
  assert.equal(result.resolution.components.funasr, resolution.components.funasr);
  await result.release();
});

test("ready cache returns its bounded resolution without showing recovery", async (t) => {
  const fixture = await createFixture(t);
  let recovered = false;
  const result = await prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => completedChild(fixture),
    onFailure: async () => { recovered = true; return "quit"; },
  });
  assert.equal(result.resolution.componentSetId, fixture.resolution.componentSetId);
  assert.equal(recovered, false);
  await result.release();
  assert.equal(result.released, true);
});

test("first download publishes only bounded UI progress", async (t) => {
  const fixture = await createFixture(t);
  const events = [];
  const result = await prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => scriptedChild([
      event({ type: "plan", components: ["funasr"], totalBytes: 500 }),
      event({ type: "componentStarted", component: "funasr" }),
      event({ type: "downloadProgress", component: "funasr", completedBytes: 125, totalBytes: 500 }),
      event({ type: "componentReady", component: "funasr", path: fixture.resolution.components.funasr }),
      event({ type: "completed", resolution: fixture.resolution }),
    ], 0),
    onEvent: (value) => events.push(value),
  });
  assert.deepEqual(events, [
    { type: "plan", components: ["funasr"], totalBytes: 500 },
    { type: "componentStarted", component: "funasr" },
    { type: "downloadProgress", component: "funasr", completedBytes: 125, totalBytes: 500 },
    { type: "componentReady", component: "funasr" },
  ]);
  await result.release();
});

test("accepts a valid progress stream larger than one megabyte", async (t) => {
  const fixture = await createFixture(t);
  const totalBytes = 835_206_016;
  const progress = Array.from({ length: 12_000 }, (_, index) => event({
    type: "downloadProgress",
    component: "funasr",
    completedBytes: (index + 1) * 4_096,
    totalBytes,
  }));
  assert.ok(Buffer.byteLength(progress.join("")) > 1024 * 1024);

  const result = await prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => scriptedChild([
      event({ type: "plan", components: ["funasr"], totalBytes }),
      event({ type: "componentStarted", component: "funasr" }),
      ...progress,
      event({ type: "componentReady", component: "funasr", path: fixture.resolution.components.funasr }),
      event({ type: "completed", resolution: fixture.resolution }),
    ], 0),
  });
  await result.release();
});

for (const [name, stdout, pattern] of [
  ["malformed JSON", "not-json\n", /invalid progress/u],
  ["oversized line", `${"x".repeat(1024 * 1024 + 1)}\n`, /output limit/u],
  ["unknown event", '{"type":"surprise"}\n', /invalid progress/u],
]) {
  test(`rejects ${name}`, async (t) => {
    const fixture = await createFixture(t);
    await assert.rejects(prepareDesktopRuntime({
      ...fixture.options,
      spawnImpl: () => scriptedChild([stdout], 0),
    }), pattern);
  });
}

test("rejects a child crash without a completed resolution", async (t) => {
  const fixture = await createFixture(t);
  await assert.rejects(prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => scriptedChild([], 32),
  }), /exited before completion/u);
});

test("rejects progress after a terminal event", async (t) => {
  const fixture = await createFixture(t);
  await assert.rejects(prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => scriptedChild([
      event({ type: "completed", resolution: fixture.resolution }),
      event({ type: "componentStarted", component: "funasr" }),
    ], 0),
  }), /invalid progress/u);
});

test("a failed event cannot be converted into success by exit code zero", async (t) => {
  const fixture = await createFixture(t);
  await assert.rejects(prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => scriptedChild([
      event({ type: "failed", code: "desktop_runtime_integrity_failed" }),
    ], 0),
  }), (error) => error?.supportCode === "desktop_runtime_integrity_failed");
});

test("cancellation terminates the exact child and never retries", async (t) => {
  const fixture = await createFixture(t);
  const child = hangingChild();
  const controller = new AbortController();
  let failures = 0;
  let didSpawn;
  const spawned = new Promise((resolve) => { didSpawn = resolve; });
  const pending = prepareDesktopRuntime({
    ...fixture.options,
    signal: controller.signal,
    spawnImpl: () => { didSpawn(); return child; },
    onFailure: async () => { failures += 1; return "retry"; },
  });
  await spawned;
  controller.abort();
  await assert.rejects(pending, /cancelled/u);
  assert.equal(child.killed, true);
  assert.equal(failures, 0);
});

test("delegates Runtime installer termination to its injected POSIX owner", async () => {
  const child = runningInstallerChild(701);
  const launcher = createTestLauncher({
    owner: child,
    stop: async (owner, { requestGraceful }) => {
      await requestGraceful(owner);
      return true;
    },
  });

  assert.equal(await terminateDesktopRuntimeInstaller(child, {
    processTreeLauncher: launcher,
  }), true);

  assert.equal(child.kill.mock.callCount(), 1);
  assert.equal(launcher.stopOwnedTree.mock.callCount(), 1);
});

test("a healthy Windows installer tree terminal does not invoke force-stop", async () => {
  const owner = runningInstallerChild(702);
  const launcher = createTestLauncher({ owner, stop: async () => false });

  assert.equal(await terminateDesktopRuntimeInstaller(owner, {
    processTreeLauncher: launcher,
  }), false);
  assert.equal(owner.kill.mock.callCount(), 0);
});

test("a failed Windows supervisor stop blocks a completed Runtime lease and retry", async (t) => {
  const fixture = await createFixture(t);
  const owner = runningInstallerChild(705);
  const launcher = createTestLauncher({
    owner,
    stop: async () => { throw new Error("supervisor stop exit=1"); },
  });
  const controller = new AbortController();
  let didSpawn;
  const spawned = new Promise((resolve) => { didSpawn = resolve; });
  let recoveryCalls = 0;
  const pending = prepareDesktopRuntime({
    ...fixture.options,
    signal: controller.signal,
    processTreeLauncher: {
      ...launcher,
      spawnOwnedProcess: () => {
        didSpawn();
        queueMicrotask(() => owner.stdout.write(event({
          type: "completed",
          resolution: fixture.resolution,
        })));
        return owner;
      },
    },
    onFailure: async () => { ++recoveryCalls; return "retry"; },
    installerShutdownTimeoutMs: 1,
  });
  await spawned;
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();

  await assert.rejects(pending, (error) => error?.supportCode === "desktop_runtime_child_stop_failed");
  assert.equal(owner.kill.mock.callCount(), 0);
  assert.equal(recoveryCalls, 0);
});

test("a Windows supervisor attach failure cannot publish a lease or enter installer retry", async (t) => {
  const fixture = await createFixture(t);
  const owner = runningInstallerChild(706);
  let rejectReady;
  const ready = new Promise((_resolve, reject) => { rejectReady = reject; });
  const attachError = new Error("supervisor attach failed");
  const launcher = createTestLauncher({
    owner,
    ready: () => ready,
    classify: () => ({ status: "fatalUnknown", classification: "fatalQuarantine" }),
    stop: async () => { throw attachError; },
  });
  let recoveryCalls = 0;
  const progress = [];
  let didSpawn;
  const spawned = new Promise((resolve) => { didSpawn = resolve; });
  const pending = prepareDesktopRuntime({
    ...fixture.options,
    processTreeLauncher: {
      ...launcher,
      spawnOwnedProcess: () => { didSpawn(); return owner; },
    },
    onEvent: (value) => progress.push(value),
    onFailure: async () => { recoveryCalls += 1; return "retry"; },
  });
  await spawned;
  owner.stdout.write(event({ type: "plan", components: ["funasr"], totalBytes: 1 }));
  owner.stdout.write(event({ type: "completed", resolution: fixture.resolution }));
  rejectReady(attachError);
  owner.emit("close", 125, null);

  await assert.rejects(pending, (error) => (
    error?.supportCode === "desktop_runtime_child_stop_failed"
    && error.cause?.message === "supervisor attach failed"
  ));
  assert.equal(recoveryCalls, 0);
  assert.deepEqual(progress, []);
});

test("a Windows handled-failure 65 releases a rejected setup owner as a retryable start failure", async (t) => {
  const fixture = await createFixture(t);
  const owner = runningInstallerChild(708);
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const terminalFailureEmpty = { status: "terminalFailureEmpty", classification: "handledFailureEmpty" };
  const launcher = createTestLauncher({
    owner,
    ready: () => ready,
    classify: () => terminalFailureEmpty,
    stop: async () => false,
  });
  let recoveryCalls = 0;
  let didSpawn;
  const spawned = new Promise((resolve) => { didSpawn = resolve; });
  const pending = prepareDesktopRuntime({
    ...fixture.options,
    processTreeLauncher: {
      ...launcher,
      spawnOwnedProcess: () => { didSpawn(); return owner; },
    },
    onFailure: async () => {
      ++recoveryCalls;
      return "quit";
    },
  });
  await spawned;
  resolveReady(terminalFailureEmpty);
  owner.exitCode = 65;
  owner.emit("close", 65, null);

  await assert.rejects(pending, (error) => error?.supportCode === "desktop_runtime_quit_requested");
  assert.equal(recoveryCalls, 1);
  assert.equal(owner.kill.mock.callCount(), 0);
});

test("an abort after completed output still rejects and reaps before a lease can publish", async (t) => {
  const fixture = await createFixture(t);
  const owner = runningInstallerChild(703);
  const stop = mock.fn(async () => {
    owner.signalCode = "SIGKILL";
    queueMicrotask(() => owner.emit("close", null, "SIGKILL"));
    return true;
  });
  const launcher = createTestLauncher({
    owner,
    stop,
  });
  const controller = new AbortController();
  let didSpawn;
  const spawned = new Promise((resolve) => { didSpawn = resolve; });
  const pending = prepareDesktopRuntime({
    ...fixture.options,
    signal: controller.signal,
    processTreeLauncher: {
      ...launcher,
      spawnOwnedProcess: () => {
        didSpawn();
        queueMicrotask(() => owner.stdout.write(event({
          type: "completed",
          resolution: fixture.resolution,
        })));
        return owner;
      },
    },
    installerShutdownTimeoutMs: 1,
  });
  await spawned;
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();

  await assert.rejects(pending, (error) => error?.supportCode === "desktop_runtime_cancelled");
  assert.equal(stop.mock.callCount(), 1);
});

test("a Windows completed lease waits for the supervised tree-terminal close", async (t) => {
  const fixture = await createFixture(t);
  const owner = runningInstallerChild(707);
  const launcher = createTestLauncher({ owner });
  let settled = false;
  let didSpawn;
  const spawned = new Promise((resolve) => { didSpawn = resolve; });
  const pending = prepareDesktopRuntime({
    ...fixture.options,
    processTreeLauncher: {
      ...launcher,
      spawnOwnedProcess: () => {
        didSpawn();
        return owner;
      },
    },
  }).then((value) => {
    settled = true;
    return value;
  });

  await spawned;
  owner.stdout.write(event({ type: "completed", resolution: fixture.resolution }));
  owner.exitCode = 0;
  owner.emit("exit", 0, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  owner.emit("close", 0, null);
  const result = await pending;
  assert.equal(settled, true);
  await result.release();
});

test("Windows Runtime preparation fails closed without an absolute supervisor", async (t) => {
  const fixture = await createFixture(t);
  let spawned = false;
  await assert.rejects(prepareDesktopRuntime({
    ...fixture.options,
    processSupervisorExecutable: "supervisor.exe",
    processTreeLauncher: createTestLauncher({
      spawnOwnedProcess: () => { spawned = true; return runningInstallerChild(709); },
    }),
  }), (error) => error?.supportCode === "desktop_runtime_configuration_invalid");
  assert.equal(spawned, false);
});

test("retry starts a fresh child after a classified failure", async (t) => {
  const fixture = await createFixture(t);
  const children = [
    () => scriptedChild([event({ type: "failed", code: "desktop_runtime_download_failed" })], 32),
    () => completedChild(fixture),
  ];
  let attempts = 0;
  const result = await prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => children[attempts++](),
    onFailure: async ({ code }) => {
      assert.equal(code, "desktop_runtime_download_failed");
      return "retry";
    },
  });
  assert.equal(attempts, 2);
  await result.release();
});

test("spawns Local Backend without a shell and preserves spaces and unicode as argv", async (t) => {
  const fixture = await createFixture(t, { unicode: true });
  let invocation;
  const result = await prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: (command, args, options) => {
      invocation = { command, args, options };
      return completedChild(fixture);
    },
  });
  assert.equal(invocation.options.shell, false);
  assert.equal(invocation.command, fixture.core);
  assert.deepEqual(invocation.args, [
    "install-desktop-runtime",
    "--platform", "windows-x64",
    "--lock", fixture.lock,
    "--runtime-root", fixture.runtimeRoot,
    "--json-lines",
  ]);
  await result.release();
});
