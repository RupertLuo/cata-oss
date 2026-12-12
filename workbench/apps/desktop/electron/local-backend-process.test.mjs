import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { mock } from "node:test";

import {
  activateLocalBackendDiagnostics,
  buildLocalBackendEnvironment,
  buildServeArguments,
  conversationWorkspaceRoot,
  createDeferredDiagnosticDelivery,
  describeLocalStoreRecovery,
  emitStartupStage,
  emitStartupProgress,
  isolatedCodexHome,
  launchLocalBackendProcess,
  localBackendDiagnosticExportBarrier,
  localBackendDiagnosticLossSnapshot,
  localStoreRecoveryDomain,
  mergeDiagnosticLoss,
  openLocalBackendLog,
  onLocalBackendLifecycle,
  pptProDataRoot,
  redactLocalBackendStartupMessage,
  repairRolloutPathsBeforeLocalBackendSpawn,
  rendererLocalBackendBootstrap,
  resolveSelectedChannelServerUrl,
  shutdownLocalBackendProcess,
  terminateLocalBackendChild,
  transferStationDataRoot,
  validateResolvedVendorForSpawn,
  windowsProcessPath,
} from "./local-backend-process.mjs";

test("recognizes only supported local-store recovery markers", () => {
  assert.equal(
    localStoreRecoveryDomain(
      "startup failed\nCATALYST_LOCAL_STORE_RECOVERY_REQUIRED:meeting\n",
    ),
    "meeting",
  );
  assert.equal(
    localStoreRecoveryDomain(
      "CATALYST_LOCAL_STORE_RECOVERY_REQUIRED:unknown\n",
    ),
    null,
  );
});

test("passes a one-shot recovery approval only when Main explicitly supplies it", () => {
  const options = {
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    development: true,
    inheritedEnv: {
      PATH: "/system/bin",
      CATALYST_FUNASR_BIN: "/runtime/funasr",
      CATALYST_FUNASR_CONFIG: "/runtime/config.json",
      CATALYST_LOCAL_STORE_RECOVERY_APPROVAL: "meeting",
    },
  };

  assert.equal(
    buildLocalBackendEnvironment(options).CATALYST_LOCAL_STORE_RECOVERY_APPROVAL,
    undefined,
  );
  assert.equal(
    buildLocalBackendEnvironment({
      ...options,
      localStoreRecoveryApproval: "settings",
    }).CATALYST_LOCAL_STORE_RECOVERY_APPROVAL,
    "settings",
  );
  assert.throws(
    () => buildLocalBackendEnvironment({
      ...options,
      localStoreRecoveryApproval: "unknown",
    }),
    /recovery approval is invalid/u,
  );
});

test("describes only local-store artifacts that actually exist", async (context) => {
  const dataRoot = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "catalyst-recovery-test-")),
  );
  context.after(() => rm(dataRoot, { force: true, recursive: true }));
  const previous = path.join(dataRoot, "settings-v1.json.previous");
  await writeFile(previous, "{}", "utf8");

  const description = await describeLocalStoreRecovery({
    appLocalDataDir: dataRoot,
    vendor: { runtimeContentId: "a".repeat(64) },
    development: false,
    domain: "settings",
  });

  assert.deepEqual(description.artifacts, [previous]);
  assert.equal(
    description.quarantineRoot,
    path.join(dataRoot, ".quarantined-data"),
  );
  assert.equal(
    description.diagnosticsRoot,
    path.join(dataRoot, "diagnostics", "observability-v1"),
  );
  assert.equal(
    description.coreLog,
    path.join(dataRoot, "logs", "catalyst-core.log"),
  );
  const database = path.join(dataRoot, "automations-v1.sqlite3");
  const journal = `${database}-journal`;
  await writeFile(database, "database fixture");
  await writeFile(journal, "rollback journal fixture");
  const sqlite = await describeLocalStoreRecovery({
    appLocalDataDir: dataRoot,
    vendor: { runtimeContentId: "a".repeat(64) },
    development: false,
    domain: "automations",
  });
  assert.deepEqual(sqlite.artifacts, [database, journal]);
});

test("repairs the resolved Runtime home with a bounded best-effort pass before spawn", async () => {
  const calls = [];
  assert.deepEqual(
    repairRolloutPathsBeforeLocalBackendSpawn("D:/agent-home", {
      repair: (codexHome, options) => {
        calls.push({ codexHome, options });
        return { checked: 1, repaired: 1, supported: true, truncated: false };
      },
    }),
    { checked: 1, repaired: 1, supported: true, truncated: false },
  );
  assert.deepEqual(calls, [
    {
      codexHome: "D:/agent-home",
      options: { maxCandidates: 250 },
    },
  ]);
  assert.equal(
    repairRolloutPathsBeforeLocalBackendSpawn("D:/agent-home", {
      repair: () => {
        throw new Error("repair failed");
      },
    }),
    null,
  );

  const source = await readFile(
    new URL("./local-backend-process.mjs", import.meta.url),
    "utf8",
  );
  const homeAt = source.indexOf("const codexHome = await isolatedCodexHome(");
  const repairAt = source.indexOf(
    "repairRolloutPathsBeforeLocalBackendSpawn(codexHome);",
    homeAt,
  );
  const spawnAt = source.indexOf(
    "processTreeLauncher.spawnOwnedProcess({",
    repairAt,
  );
  assert.ok(homeAt >= 0);
  assert.ok(repairAt > homeAt);
  assert.ok(spawnAt > repairAt);
});

const secureLogFileOperationsAvailable =
  Number.isInteger(constants.O_NOFOLLOW)
  && constants.O_NOFOLLOW !== 0
  && Number.isInteger(constants.O_DIRECTORY)
  && constants.O_DIRECTORY !== 0;

test("buffers bootstrap-adjacent diagnostics until Main binds the service generation", () => {
  const delivered = [];
  const delivery = createDeferredDiagnosticDelivery(
    (frame) => delivered.push(frame),
    2,
  );
  const first = { schemaVersion: 1, event: "handshake" };
  const second = { schemaVersion: 1, event: "account" };
  assert.equal(delivery.accept(first), true);
  assert.equal(delivery.accept(second), true);
  assert.equal(delivery.accept({ event: "overflow" }), false);
  assert.deepEqual(delivered, []);
  assert.equal(delivery.lossSnapshot().completeness, "lower_bound");

  assert.equal(delivery.activate(), true);
  assert.deepEqual(delivered, [first, second]);
  assert.equal(delivery.accept({ event: "runtime" }), true);
  assert.deepEqual(delivered.at(-1), { event: "runtime" });
  assert.equal(delivery.activate(), false);
  assert.deepEqual(delivery.lossSnapshot(), {
    accepted: 3,
    forwarded: 3,
    persisted: null,
    dropped: 0,
    rejected: 1,
    completeness: "exact",
  });
});

test("closes early-delivery completeness only after the synchronous activation drain", () => {
  const completenessDuringDelivery = [];
  let delivery;
  delivery = createDeferredDiagnosticDelivery(() => {
    completenessDuringDelivery.push(delivery.lossSnapshot().completeness);
  });
  delivery.accept({ event: "bootstrap-adjacent" });

  delivery.activate();

  assert.deepEqual(completenessDuringDelivery, ["lower_bound"]);
  assert.equal(delivery.lossSnapshot().completeness, "exact");
});

test("merges early-delivery completeness across Backend generations", () => {
  const exact = {
    accepted: 1,
    forwarded: 1,
    persisted: null,
    dropped: 0,
    rejected: 0,
    completeness: "exact",
  };
  const incomplete = {
    accepted: 2,
    forwarded: 0,
    persisted: null,
    dropped: 0,
    rejected: 0,
    completeness: "lower_bound",
  };

  assert.equal(mergeDiagnosticLoss(exact, exact).completeness, "exact");
  assert.deepEqual(mergeDiagnosticLoss(exact, incomplete), {
    accepted: 3,
    forwarded: 1,
    persisted: null,
    dropped: 0,
    rejected: 0,
    completeness: "lower_bound",
  });
});

test("keeps the Renderer bootstrap stdio-only and excludes the Local Capability", () => {
  const bootstrap = rendererLocalBackendBootstrap({
    apiVersion: "v1",
    serviceInstanceId: "service-1",
    capabilityToken: "main-process-only",
    desktopHostCapabilityToken: "desktop-host-only",
    productAccountAuthority: "mock",
    accountId: "must-not-enter-renderer-bootstrap",
    ownerNamespaceId: "must-not-enter-renderer-bootstrap",
  });

  assert.deepEqual(bootstrap, {
    apiVersion: "v1",
    address: "stdio.invalid:0",
    serviceInstanceId: "service-1",
    transport: "stdio",
  });
  assert.equal(Object.hasOwn(bootstrap, "capabilityToken"), false);
  assert.equal(Object.hasOwn(bootstrap, "desktopHostCapabilityToken"), false);
});

function fakeRunningChild(pid = 42) {
  return {
    exitCode: null,
    signalCode: null,
    pid,
    stdin: { end: mock.fn() },
    kill: mock.fn(() => true),
  };
}

function fakeLocalBackendChild(pid, { bootstrap = true } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = mock.fn(() => true);
  queueMicrotask(() => {
    child.stdout.write(
      bootstrap
        ? `${JSON.stringify({
            t: "bootstrap",
            apiVersion: "v1",
            serviceInstanceId: `service-${pid}`,
            capabilityToken: "local-capability",
            desktopHostCapabilityToken: "desktop-capability",
            diagnosticExportVersion: 1,
          })}\n`
        : "not-json\n",
    );
  });
  return child;
}

function fakeWindowsOwnedLocalBackend(pid, options = {}) {
  const owner = fakeLocalBackendChild(pid, options);
  owner.tree = {
    terminal: false,
    emptyConfirmed: false,
    forced: false,
  };
  owner.attachPromise = Promise.resolve();
  let resolveWait;
  const wait = new Promise((resolve) => {
    resolveWait = resolve;
  });
  owner.wait = mock.fn(() => wait);
  owner.stopTree = mock.fn(() => wait);
  owner.completeTree = (
    exitCode = 0,
    signalCode = null,
    { forced = false } = {},
  ) => {
    owner.exitCode = exitCode;
    owner.signalCode = signalCode;
    owner.tree.terminal = true;
    owner.tree.emptyConfirmed = true;
    owner.tree.forced = forced;
    owner.emit("exit", exitCode, signalCode);
    owner.emit("close", exitCode, signalCode);
    resolveWait({ exitCode, signalCode, treeTerminal: true });
  };
  return owner;
}

function fakeProcessTreeLauncher(
  owner,
  {
    platformKind = "posix-process-group",
    ready = async () => ({ status: "ready", classification: "owned" }),
    stop = async (child, { requestGraceful }) => {
      await requestGraceful?.(child);
      return false;
    },
  } = {},
) {
  return {
    platformKind,
    spawnOwnedProcess: mock.fn(() => owner),
    waitForOwnedProcessReady: mock.fn(ready),
    stopOwnedTree: mock.fn(stop),
  };
}

function localBackendLaunchFixture(appLocalDataDir, child, terminateChild) {
  const absolute = (name) => path.join(appLocalDataDir, name);
  return {
    appLocalDataDir,
    browserTool: { url: "http://127.0.0.1:32001", token: "browser" },
    desktopExecutable: absolute("Catalyst"),
    vendor: {
      platform: "darwin-arm64",
      runtimeContentId: "a".repeat(64),
      localBackendExecutable: absolute("catalyst-core-service"),
      agentRuntime: absolute("agent-runtime"),
      providerCatalog: absolute("provider-catalog.toml"),
      privateSkillsRelease: absolute("private-skills"),
      processSupervisorExecutable: null,
      pythonExecutable: absolute("python"),
      pandocExecutable: absolute("pandoc"),
      funasrBinary: absolute("funasr"),
      funasrConfig: absolute("funasr-config.json"),
    },
    development: false,
    desktopVersion: "test",
    desktopPlatform: "darwin-arm64",
    processTreeLauncher: fakeProcessTreeLauncher(child),
    terminateChild,
  };
}

async function useWindowsSupervisor(options, owner) {
  options.desktopPlatform = "win32-x64";
  options.vendor.processSupervisorExecutable = await realpath(
    new URL("./local-backend-process.test.mjs", import.meta.url),
  );
  options.processTreeLauncher = fakeProcessTreeLauncher(owner, {
    platformKind: "windows-job",
    ready: () => owner.attachPromise,
    stop: async (child, { requestGraceful }) => {
      await requestGraceful(child);
      await child.wait();
      return Boolean(child.tree.forced);
    },
  });
  return options;
}

function deferredCall(value) {
  let resolve;
  const promise = new Promise((finish) => {
    resolve = () => finish(value);
  });
  return { call: mock.fn(() => promise), resolve };
}

test("waits for a graceful Local Backend exit before returning", async () => {
  const child = fakeRunningChild();
  const launcher = fakeProcessTreeLauncher(child);

  assert.equal(
    await terminateLocalBackendChild(child, { processTreeLauncher: launcher }),
    false,
  );

  assert.equal(child.stdin.end.mock.callCount(), 1);
  assert.equal(launcher.stopOwnedTree.mock.callCount(), 1);
  assert.equal(child.kill.mock.callCount(), 0);
});

test("waits again after force-stopping a Local Backend on macOS", async () => {
  const child = fakeRunningChild();
  const launcher = fakeProcessTreeLauncher(child, {
    stop: async (owner, { requestGraceful, timeoutMs }) => {
      assert.equal(owner, child);
      assert.equal(timeoutMs, 12_000);
      await requestGraceful(owner);
      return true;
    },
  });

  assert.equal(
    await terminateLocalBackendChild(child, {
      processTreeLauncher: launcher,
    }),
    true,
  );

  assert.equal(launcher.stopOwnedTree.mock.callCount(), 1);
  assert.equal(child.kill.mock.callCount(), 0);
  assert.equal(child.stdin.end.mock.callCount(), 1);
});

test("accepts a healthy Windows supervisor close without taskkill or force-stop", async () => {
  const owner = fakeWindowsOwnedLocalBackend(84);
  const launcher = fakeProcessTreeLauncher(owner, {
    platformKind: "windows-job",
    stop: async (child, { requestGraceful }) => {
      await requestGraceful(child);
      await child.wait();
      return false;
    },
  });
  const stopping = terminateLocalBackendChild(owner, {
    processTreeLauncher: launcher,
    timeoutMs: 100,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(owner.stdin.writableEnded, true);
  owner.completeTree(0);

  assert.equal(await stopping, false);
  assert.equal(launcher.stopOwnedTree.mock.callCount(), 1);
});

test("requires a process-tree launcher owner instead of guessing platform semantics", async () => {
  await assert.rejects(
    terminateLocalBackendChild(fakeRunningChild(86), { timeoutMs: 0 }),
    /missing its process-tree launcher owner/u,
  );
});

test("a Windows supervisor attach failure is terminal and never retries through a vanished control pipe", async () => {
  const owner = fakeWindowsOwnedLocalBackend(87);
  const failure = new Error("supervisor attach failed with code 125");
  const launcher = fakeProcessTreeLauncher(owner, {
    platformKind: "windows-job",
    stop: async () => {
      throw failure;
    },
  });

  await assert.rejects(
    terminateLocalBackendChild(owner, {
      processTreeLauncher: launcher,
      timeoutMs: 0,
    }),
    failure,
  );

  assert.equal(launcher.stopOwnedTree.mock.callCount(), 1);
});

test("fails closed when a force-stopped Local Backend never exits", async () => {
  const child = fakeRunningChild();
  const launcher = fakeProcessTreeLauncher(child, {
    stop: async () => {
      throw new Error(
        "Owned POSIX process group survived its force-stop timeout.",
      );
    },
  });
  await assert.rejects(
    terminateLocalBackendChild(child, {
      processTreeLauncher: launcher,
    }),
    /survived its force-stop timeout/u,
  );
});

test("reaps an owned POSIX process group after its root exits gracefully", async () => {
  const child = fakeRunningChild(85);
  child.exitCode = 0;
  const launcher = fakeProcessTreeLauncher(child, {
    stop: async (owner, { requestGraceful }) => {
      assert.equal(owner, child);
      await requestGraceful(owner);
      return true;
    },
  });

  assert.equal(
    await terminateLocalBackendChild(child, {
      processTreeLauncher: launcher,
    }),
    true,
  );
  assert.equal(launcher.stopOwnedTree.mock.callCount(), 1);
});

test("coalesces shutdown of one Local Backend generation and blocks a replacement until reap", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-owner-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = fakeLocalBackendChild(501);
  let failFirstReap;
  let reapAttempts = 0;
  const firstReap = new Promise((_resolve, reject) => {
    failFirstReap = reject;
  });
  const terminateChild = mock.fn(() =>
    ++reapAttempts === 1 ? firstReap : Promise.resolve(false),
  );
  const options = localBackendLaunchFixture(
    appLocalDataDir,
    child,
    terminateChild,
  );

  const bootstrap = await launchLocalBackendProcess(options);
  assert.equal(bootstrap.serviceInstanceId, "service-501");
  const spawnRequest =
    options.processTreeLauncher.spawnOwnedProcess.mock.calls[0].arguments[0];
  assert.equal(
    spawnRequest.targetExecutable,
    options.vendor.localBackendExecutable,
  );
  assert.equal(Object.hasOwn(spawnRequest, "detached"), false);

  const firstStop = shutdownLocalBackendProcess();
  const secondStop = shutdownLocalBackendProcess();
  await assert.rejects(
    launchLocalBackendProcess(options),
    /shutdown is still in progress/u,
  );
  assert.equal(terminateChild.mock.callCount(), 1);

  failFirstReap(new Error("tree still alive"));
  const failed = await Promise.allSettled([firstStop, secondStop]);
  assert.deepEqual(
    failed.map(({ status }) => status),
    ["rejected", "rejected"],
  );
  await assert.rejects(
    launchLocalBackendProcess(options),
    /ownership has not been reaped/u,
  );

  await shutdownLocalBackendProcess();
  assert.equal(terminateChild.mock.callCount(), 2);
});

test("requires the Runtime to join the desktop Backend containment on POSIX", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-containment-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  t.after(() => shutdownLocalBackendProcess());
  const child = fakeLocalBackendChild(550);
  const options = localBackendLaunchFixture(
    appLocalDataDir,
    child,
    async () => false,
  );
  await launchLocalBackendProcess(options);
  const request =
    options.processTreeLauncher.spawnOwnedProcess.mock.calls[0].arguments[0];
  assert.equal(
    request.targetArgs.includes("--runtime-in-host-process-group"),
    true,
  );
});

test("launches the Local Backend without the retired optional Pandoc runtime", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-no-pandoc-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = fakeLocalBackendChild(502);
  const options = localBackendLaunchFixture(
    appLocalDataDir,
    child,
    async () => false,
  );
  options.vendor.pandocExecutable = null;

  const bootstrap = await launchLocalBackendProcess(options);

  assert.equal(bootstrap.serviceInstanceId, "service-502");
  const spawnRequest =
    options.processTreeLauncher.spawnOwnedProcess.mock.calls[0].arguments[0];
  assert.equal(Object.hasOwn(spawnRequest.env, "CATALYST_PANDOC_PATH"), false);
  await shutdownLocalBackendProcess();
});

test("publishes force-stop diagnostics only after the owned generation is reaped", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-forced-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = fakeLocalBackendChild(509);
  const options = localBackendLaunchFixture(
    appLocalDataDir,
    child,
    mock.fn(async () => true),
  );
  const lifecycle = [];
  const dispose = onLocalBackendLifecycle((event) =>
    lifecycle.push(event.kind),
  );
  t.after(dispose);

  await launchLocalBackendProcess(options);
  await shutdownLocalBackendProcess();

  assert.deepEqual(lifecycle.slice(-3), [
    "stopping",
    "forceStopped",
    "stopped",
  ]);
});

test("publishes unexpected-exit reap completion only after process-tree ownership settles", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-crash-reap-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = fakeLocalBackendChild(510);
  const reap = deferredCall(false);
  const options = localBackendLaunchFixture(appLocalDataDir, child, reap.call);
  const lifecycle = [];
  let resolveReaped;
  const reaped = new Promise((resolve) => {
    resolveReaped = resolve;
  });
  const dispose = onLocalBackendLifecycle((event) => {
    lifecycle.push(event.kind);
    if (event.kind === "unexpectedExitReaped") resolveReaped();
  });
  t.after(dispose);

  await launchLocalBackendProcess(options);
  child.exitCode = 17;
  child.emit("exit", 17, null);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(reap.call.mock.callCount(), 1);
  assert.equal(lifecycle.at(-1), "exited");
  assert.equal(lifecycle.includes("unexpectedExitReaped"), false);

  reap.resolve();
  await reaped;
  assert.equal(lifecycle.at(-1), "unexpectedExitReaped");
});

test("does not publish unexpected-exit reap completion after shutdown is requested", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-crash-quit-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = fakeLocalBackendChild(511);
  const reap = deferredCall(false);
  const options = localBackendLaunchFixture(appLocalDataDir, child, reap.call);
  const lifecycle = [];
  const dispose = onLocalBackendLifecycle((event) =>
    lifecycle.push(event.kind),
  );
  t.after(dispose);

  await launchLocalBackendProcess(options);
  child.exitCode = 17;
  child.emit("exit", 17, null);
  await new Promise((resolve) => setImmediate(resolve));
  const shutdown = shutdownLocalBackendProcess();

  reap.resolve();
  await shutdown;
  assert.equal(lifecycle.includes("unexpectedExitReaped"), false);
});

test("retains early diagnostic loss across Local Backend generations", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-loss-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const before = localBackendDiagnosticLossSnapshot();
  const firstChild = fakeLocalBackendChild(510);
  const first = localBackendLaunchFixture(
    appLocalDataDir,
    firstChild,
    mock.fn(async () => false),
  );
  first.onDiagnostic = () => {};
  await launchLocalBackendProcess(first);
  assert.equal(activateLocalBackendDiagnostics(), true);
  firstChild.stdout.write(
    `${JSON.stringify({
      t: "diagnostic",
      schemaVersion: 1,
      serviceInstanceId: "service-510",
      event: { component: "agentRuntime" },
    })}\n`,
  );
  await new Promise((resolve) => setImmediate(resolve));
  await shutdownLocalBackendProcess();
  const afterFirst = localBackendDiagnosticLossSnapshot();
  assert.equal(afterFirst.accepted, before.accepted + 1);
  assert.equal(afterFirst.forwarded, before.forwarded + 1);

  const secondChild = fakeLocalBackendChild(511);
  const second = localBackendLaunchFixture(
    appLocalDataDir,
    secondChild,
    mock.fn(async () => false),
  );
  second.onDiagnostic = () => {};
  await launchLocalBackendProcess(second);
  const duringSecond = localBackendDiagnosticLossSnapshot();
  assert.equal(duringSecond.accepted, afterFirst.accepted);
  assert.equal(duringSecond.forwarded, afterFirst.forwarded);
  await shutdownLocalBackendProcess();
});

test("binds a diagnostic export final to the currently owned Local Backend generation", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-cut-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = fakeLocalBackendChild(512);
  const options = localBackendLaunchFixture(
    appLocalDataDir,
    child,
    mock.fn(async () => false),
  );
  options.onDiagnostic = () => {};
  await launchLocalBackendProcess(options);
  activateLocalBackendDiagnostics();

  const inbound = once(child.stdin, "data");
  const barrier = localBackendDiagnosticExportBarrier();
  const [chunk] = await inbound;
  const cut = JSON.parse(chunk.toString("utf8").trim());
  child.stdout.write(
    `${JSON.stringify({
      t: "diagnosticExportFinal",
      schemaVersion: 1,
      serviceInstanceId: "service-512",
      exportId: cut.exportId,
      finalSequence: 0,
      lossSummary: {
        schemaVersion: 1,
        runtimeObserver: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
        runtimeRelay: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
        stdioDiagnostic: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
      },
    })}\n`,
  );
  assert.equal((await barrier).serviceInstanceId, "service-512");
  await shutdownLocalBackendProcess();
});

test("startup failure awaits rollback of the exact child before rejecting", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-rollback-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = fakeLocalBackendChild(502, { bootstrap: false });
  const terminate = deferredCall(false);
  const options = localBackendLaunchFixture(
    appLocalDataDir,
    child,
    terminate.call,
  );
  let didSpawn;
  const spawned = new Promise((resolve) => {
    didSpawn = resolve;
  });
  options.processTreeLauncher.spawnOwnedProcess = mock.fn(() => {
    didSpawn();
    return child;
  });
  const pending = launchLocalBackendProcess(options);
  let rejected = false;
  pending.catch(() => {
    rejected = true;
  });
  await spawned;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(terminate.call.mock.callCount(), 1);
  assert.equal(rejected, false);

  terminate.resolve();
  await assert.rejects(pending, /protocol/u);
});

test("shutdown seals a just-spawned Local Backend and terminates it within the shutdown budget", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-start-stop-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = new EventEmitter();
  child.pid = 506;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = mock.fn(() => true);
  const terminated = deferredCall(false);
  const options = localBackendLaunchFixture(
    appLocalDataDir,
    child,
    terminated.call,
  );
  let didSpawn;
  const spawned = new Promise((resolve) => {
    didSpawn = resolve;
  });
  options.processTreeLauncher.spawnOwnedProcess = mock.fn(() => {
    didSpawn();
    return child;
  });

  const startup = launchLocalBackendProcess(options);
  await spawned;
  await new Promise((resolve) => setImmediate(resolve));
  const shutdown = shutdownLocalBackendProcess({ timeoutMs: 25 });
  await Promise.resolve();

  assert.equal(terminated.call.mock.callCount(), 1);
  assert.ok(terminated.call.mock.calls[0].arguments[1].timeoutMs <= 25);
  terminated.resolve();
  await shutdown;
  await assert.rejects(startup, /closed|cancelled|bootstrap/u);
});

test("shutdown cancels a blocked pre-spawn startup and the sealed attempt rejects without spawning", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-pre-spawn-stop-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const child = fakeLocalBackendChild(507);
  const stage = deferredCall();
  const options = localBackendLaunchFixture(
    appLocalDataDir,
    child,
    async () => false,
  );
  options.onStage = (name) =>
    name === "coreSpawnRequested" ? stage.call() : undefined;

  const startup = launchLocalBackendProcess(options);
  while (stage.call.mock.callCount() === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const shutdown = shutdownLocalBackendProcess({ timeoutMs: 5 });
  await shutdown;
  await assert.rejects(startup, /cancelled by Host shutdown/u);
  assert.equal(
    options.processTreeLauncher.spawnOwnedProcess.mock.callCount(),
    0,
  );
});

test("launches the Windows Local Backend through the supervisor and accepts a healthy tree close", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-windows-owner-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const owner = fakeWindowsOwnedLocalBackend(503);
  const terminateChild = (child, { processTreeLauncher }) =>
    terminateLocalBackendChild(child, {
      processTreeLauncher,
      timeoutMs: 100,
    });
  const options = await useWindowsSupervisor(
    localBackendLaunchFixture(appLocalDataDir, owner, terminateChild),
    owner,
  );

  const bootstrap = await launchLocalBackendProcess(options);
  assert.equal(bootstrap.serviceInstanceId, "service-503");
  assert.equal(
    options.processTreeLauncher.spawnOwnedProcess.mock.callCount(),
    1,
  );
  const spawnRequest =
    options.processTreeLauncher.spawnOwnedProcess.mock.calls[0].arguments[0];
  assert.equal(
    spawnRequest.supervisorExecutable,
    options.vendor.processSupervisorExecutable,
  );
  assert.equal(
    spawnRequest.targetExecutable,
    options.vendor.localBackendExecutable,
  );
  assert.deepEqual(spawnRequest.stdio, ["pipe", "pipe", "pipe"]);
  assert.deepEqual(
    spawnRequest.targetArgs.slice(
      spawnRequest.targetArgs.indexOf("--process-supervisor"),
      spawnRequest.targetArgs.indexOf("--process-supervisor") + 2,
    ),
    ["--process-supervisor", options.vendor.processSupervisorExecutable],
  );
  assert.equal(spawnRequest.targetArgs.includes("--runtime-in-host-process-group"), false);

  const stopping = shutdownLocalBackendProcess();
  owner.completeTree(0);
  await stopping;
  assert.equal(options.processTreeLauncher.stopOwnedTree.mock.callCount(), 1);
});

test("coalesces Windows stopTree failure, retains ownership, and retries the same owner", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-windows-retry-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const owner = fakeWindowsOwnedLocalBackend(504);
  let stopAttempt = 0;
  owner.stopTree = mock.fn(() => {
    stopAttempt += 1;
    if (stopAttempt === 1) {
      return Promise.reject(new Error("supervisor stop returned nonzero"));
    }
    owner.completeTree(1, null, { forced: true });
    return owner.wait();
  });
  const terminateChild = (child, { processTreeLauncher }) =>
    terminateLocalBackendChild(child, {
      processTreeLauncher,
      timeoutMs: 0,
    });
  const options = await useWindowsSupervisor(
    localBackendLaunchFixture(appLocalDataDir, owner, terminateChild),
    owner,
  );
  options.processTreeLauncher.stopOwnedTree = mock.fn(async () => {
    await Promise.resolve();
    await owner.stopTree();
    return Boolean(owner.tree.forced);
  });

  await launchLocalBackendProcess(options);
  const first = shutdownLocalBackendProcess();
  const coalesced = shutdownLocalBackendProcess();
  const failed = await Promise.allSettled([first, coalesced]);
  assert.deepEqual(
    failed.map(({ status }) => status),
    ["rejected", "rejected"],
  );
  assert.equal(options.processTreeLauncher.stopOwnedTree.mock.callCount(), 1);
  await assert.rejects(
    launchLocalBackendProcess(options),
    /ownership has not been reaped/u,
  );

  await shutdownLocalBackendProcess();
  assert.equal(options.processTreeLauncher.stopOwnedTree.mock.callCount(), 2);
  assert.equal(owner.tree.terminal, true);
});

test("startup failure reuses the Windows supervisor owner for rollback", async (t) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-windows-rollback-test-"),
  );
  t.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const owner = fakeWindowsOwnedLocalBackend(505, { bootstrap: false });
  let stopRequested;
  const requested = new Promise((resolve) => {
    stopRequested = resolve;
  });
  owner.stopTree = mock.fn(() => {
    stopRequested();
    return owner.wait();
  });
  const terminateChild = (child, { processTreeLauncher }) =>
    terminateLocalBackendChild(child, {
      processTreeLauncher,
      timeoutMs: 0,
    });
  const options = await useWindowsSupervisor(
    localBackendLaunchFixture(appLocalDataDir, owner, terminateChild),
    owner,
  );
  options.processTreeLauncher.stopOwnedTree = mock.fn(async () => {
    await Promise.resolve();
    await owner.stopTree();
    return Boolean(owner.tree.forced);
  });

  const pending = launchLocalBackendProcess(options);
  await requested;
  assert.equal(options.processTreeLauncher.stopOwnedTree.mock.callCount(), 1);
  owner.completeTree(1, null, { forced: true });
  await assert.rejects(pending, /protocol/u);
});

test("startup stage callbacks preserve facts and can never fail Local Backend startup", async () => {
  const calls = [];
  await emitStartupStage(
    (stage, facts) => calls.push({ stage, facts }),
    "coreProcessStarted",
    {
      pid: "42",
    },
  );
  await assert.doesNotReject(() =>
    emitStartupStage(() => {
      throw new Error("transport failed");
    }, "coreTransportReady"),
  );
  await assert.doesNotReject(() =>
    emitStartupStage(
      async () => Promise.reject(new Error("spool failed")),
      "coreTransportReady",
    ),
  );
  assert.deepEqual(calls, [
    { stage: "coreProcessStarted", facts: { pid: "42" } },
  ]);
});

test("uses an extended Windows path only when the launch path is long", () => {
  const short = String.raw`C:\Program Files\Cata\catalyst-core-service.exe`;
  const long = `C:\\${"nested\\".repeat(40)}catalyst-core-service.exe`;
  assert.equal(windowsProcessPath(short, "win32"), short);
  assert.equal(windowsProcessPath(long, "win32"), `\\\\?\\${long}`);
  assert.equal(windowsProcessPath(long, "darwin"), long);
});

test("redacts secrets from bounded Local Backend startup diagnostics", () => {
  const message =
    "Authorization: Bearer abc capabilityToken=local-capability desktopHostCapabilityToken=host-capability token=secret API_KEY: value password=hunter2\nnormal error";
  const redacted = redactLocalBackendStartupMessage(message);
  assert.doesNotMatch(
    redacted,
    /abc|local-capability|host-capability|secret|value|hunter2/u,
  );
  assert.match(redacted, /normal error/u);
  assert.match(redacted, /\[REDACTED\]/u);
});

test("renderer startup progress callbacks preserve payloads and cannot fail Local Backend startup", () => {
  const calls = [];
  const payload = { stage: "settings", sequence: 6, elapsedMs: 900 };
  emitStartupProgress((value) => calls.push(value), payload);
  assert.doesNotThrow(() =>
    emitStartupProgress(() => {
      throw new Error("renderer closed");
    }, payload),
  );
  assert.deepEqual(calls, [payload]);
});

test("startup failures carry the redacted Local Backend stderr into the renderer error", async () => {
  const localBackendProcess = await import("./local-backend-process.mjs");
  assert.equal(
    typeof localBackendProcess.createLocalBackendStartupFailure,
    "function",
  );
  const cause = new Error(
    "Cata Local Backend exited before bootstrap (code=3 signal=none).",
  );

  const failure = localBackendProcess.createLocalBackendStartupFailure(
    cause,
    "transfer station database operation failed token=secret-value",
  );

  assert.match(failure.message, /exited before bootstrap/u);
  assert.match(failure.message, /transfer station database operation failed/u);
  assert.doesNotMatch(failure.message, /secret-value/u);
  assert.equal(failure.cause, cause);
});

test(
  "keeps a redacted Local Backend stderr log a packaged build can be diagnosed from",
  {
    skip: !secureLogFileOperationsAvailable,
  },
  async (context) => {
    const appLocalDataDir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "catalyst-core-test-")),
    );
    context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));

    const log = openLocalBackendLog(appLocalDataDir);
    log.write("thread start blocked: ppt_pro_skill_unavailable");
    log.write("Authorization: Bearer sk-not-in-the-log");
    log.write("   ");
    await log.close();

    const written = await readFile(log.path, "utf8");
    // The reason a command was refused is the whole point of the file.
    assert.match(written, /thread start blocked: ppt_pro_skill_unavailable/u);
    // A log the user may be asked to send must not carry their credentials.
    assert.doesNotMatch(written, /sk-not-in-the-log/u);
    assert.match(written, /\[REDACTED\]/u);
    // Blank stderr flushes must not pad the file.
    assert.equal(written.trim().split("\n").length, 2);
    // Every line is timestamped; without it the log cannot be lined up with a report.
    assert.match(written, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /u);
  },
);

test(
  "refuses to append through a symlinked active Local Backend log",
  {
    skip: !secureLogFileOperationsAvailable || process.platform === "win32",
  },
  async (context) => {
    const appLocalDataDir = await realpath(
      await mkdtemp(
        path.join(os.tmpdir(), "catalyst-core-active-symlink-test-"),
      ),
    );
    context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
    const logDirectory = path.join(appLocalDataDir, "logs");
    const file = path.join(logDirectory, "catalyst-core.log");
    const target = path.join(appLocalDataDir, "must-not-be-appended.log");
    await mkdir(logDirectory, { recursive: true });
    await writeFile(target, "external active log");
    await symlink(target, file);

    const log = openLocalBackendLog(appLocalDataDir, (value) => value);
    log.write("must be dropped");
    await assert.doesNotReject(log.close());

    assert.equal((await lstat(file)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), "external active log");
  },
);

test(
  "refuses to append to a hardlinked active Local Backend log",
  {
    skip: !secureLogFileOperationsAvailable,
  },
  async (context) => {
    const appLocalDataDir = await realpath(
      await mkdtemp(
        path.join(os.tmpdir(), "catalyst-core-active-hardlink-test-"),
      ),
    );
    context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
    const logDirectory = path.join(appLocalDataDir, "logs");
    const file = path.join(logDirectory, "catalyst-core.log");
    const target = path.join(appLocalDataDir, "must-not-be-appended.log");
    await mkdir(logDirectory, { recursive: true });
    await writeFile(target, "external active log");
    await link(target, file);

    const log = openLocalBackendLog(appLocalDataDir, (value) => value);
    log.write("must be dropped");
    await assert.doesNotReject(log.close());

    assert.equal((await lstat(file)).nlink, 2);
    assert.equal(await readFile(target, "utf8"), "external active log");
  },
);

test(
  "stops Local Backend log writes at the byte capacity without rotating",
  {
    skip: !secureLogFileOperationsAvailable,
  },
  async (context) => {
    const appLocalDataDir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "catalyst-core-rotation-test-")),
    );
    context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
    const logDirectory = path.join(appLocalDataDir, "logs");
    const file = path.join(logDirectory, "catalyst-core.log");
    await mkdir(logDirectory, { recursive: true });
    await writeFile(file, Buffer.alloc(4 * 1024 * 1024 - 27, 0x78));
    await writeFile(`${file}.1`, "owned previous generation");

    const log = openLocalBackendLog(appLocalDataDir, (value) => value);
    log.write("é");
    await log.close();

    assert.equal(
      await readFile(`${file}.1`, "utf8"),
      "owned previous generation",
    );
    assert.equal((await lstat(file)).size, 4 * 1024 * 1024 - 27);
  },
);

test(
  "leaves a symlinked previous Local Backend log untouched and remains bounded",
  {
    skip: !secureLogFileOperationsAvailable || process.platform === "win32",
  },
  async (context) => {
    const appLocalDataDir = await realpath(
      await mkdtemp(
        path.join(os.tmpdir(), "catalyst-core-unsafe-rotation-test-"),
      ),
    );
    context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
    const logDirectory = path.join(appLocalDataDir, "logs");
    const file = path.join(logDirectory, "catalyst-core.log");
    const target = path.join(appLocalDataDir, "must-not-be-replaced.log");
    await mkdir(logDirectory, { recursive: true });
    await writeFile(file, Buffer.alloc(4 * 1024 * 1024, 0x78));
    await writeFile(target, "external generation");
    await symlink(target, `${file}.1`);

    const log = openLocalBackendLog(appLocalDataDir, (value) => value);
    for (let index = 0; index < 100; index += 1) log.write("must be dropped");
    await assert.doesNotReject(log.close());

    assert.equal((await lstat(`${file}.1`)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), "external generation");
    assert.equal((await lstat(file)).size, 4 * 1024 * 1024);
  },
);

test(
  "rejects a symlinked app-data ancestor without creating a log in its target",
  {
    skip: !secureLogFileOperationsAvailable || process.platform === "win32",
  },
  async (context) => {
    const root = await realpath(
      await mkdtemp(
        path.join(os.tmpdir(), "catalyst-core-parent-symlink-test-"),
      ),
    );
    context.after(() => rm(root, { force: true, recursive: true }));
    const target = path.join(root, "target");
    const alias = path.join(root, "app-data");
    await mkdir(target);
    await symlink(target, alias, "dir");

    const log = openLocalBackendLog(alias, (value) => value);
    log.write("must be dropped");
    await assert.doesNotReject(log.close());

    await assert.rejects(lstat(path.join(target, "logs")), { code: "ENOENT" });
  },
);

test(
  "drops an append when the bound app-data parent is retargeted",
  {
    skip: !secureLogFileOperationsAvailable || process.platform === "win32",
  },
  async (context) => {
    const root = await realpath(
      await mkdtemp(
        path.join(os.tmpdir(), "catalyst-core-parent-retarget-test-"),
      ),
    );
    context.after(() => rm(root, { force: true, recursive: true }));
    const appLocalDataDir = path.join(root, "app-data");
    const displaced = path.join(root, "original-app-data");
    const unrelated = path.join(root, "unrelated");
    await Promise.all([
      mkdir(appLocalDataDir),
      mkdir(path.join(unrelated, "logs"), { recursive: true }),
    ]);
    const unrelatedLog = path.join(unrelated, "logs", "catalyst-core.log");
    await writeFile(unrelatedLog, "unrelated log");

    const log = openLocalBackendLog(appLocalDataDir, (value) => value, {
      beforeAppend: async () => {
        await rename(appLocalDataDir, displaced);
        await symlink(unrelated, appLocalDataDir, "dir");
      },
    });
    log.write("must be dropped");
    await assert.doesNotReject(log.close());

    assert.equal(await readFile(unrelatedLog, "utf8"), "unrelated log");
    assert.equal(
      await readFile(path.join(displaced, "logs", "catalyst-core.log"), "utf8"),
      "",
    );
  },
);

test(
  "capacity handling never mutates an existing previous generation",
  {
    skip: !secureLogFileOperationsAvailable,
  },
  async (context) => {
    const appLocalDataDir = await realpath(
      await mkdtemp(
        path.join(os.tmpdir(), "catalyst-core-previous-race-test-"),
      ),
    );
    context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
    const logDirectory = path.join(appLocalDataDir, "logs");
    const file = path.join(logDirectory, "catalyst-core.log");
    const previous = `${file}.1`;
    await mkdir(logDirectory);
    await writeFile(file, Buffer.alloc(4 * 1024 * 1024, 0x78));
    await writeFile(previous, "owned previous generation");

    const log = openLocalBackendLog(appLocalDataDir, (value) => value);
    log.write("must be dropped");
    await assert.doesNotReject(log.close());

    assert.equal(await readFile(previous, "utf8"), "owned previous generation");
    assert.equal((await lstat(file)).size, 4 * 1024 * 1024);
  },
);

test(
  "capacity handling never renames the current generation",
  {
    skip: !secureLogFileOperationsAvailable,
  },
  async (context) => {
    const appLocalDataDir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "catalyst-core-current-race-test-")),
    );
    context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
    const logDirectory = path.join(appLocalDataDir, "logs");
    const file = path.join(logDirectory, "catalyst-core.log");
    await mkdir(logDirectory);
    await writeFile(file, Buffer.alloc(4 * 1024 * 1024, 0x78));

    const log = openLocalBackendLog(appLocalDataDir, (value) => value);
    log.write("must be dropped");
    await assert.doesNotReject(log.close());

    assert.equal((await lstat(file)).size, 4 * 1024 * 1024);
    await assert.rejects(lstat(`${file}.1`), { code: "ENOENT" });
  },
);

test(
  "drops an oversized Local Backend diagnostic instead of exceeding the log bound",
  {
    skip: !secureLogFileOperationsAvailable,
  },
  async (context) => {
    const appLocalDataDir = await realpath(
      await mkdtemp(
        path.join(os.tmpdir(), "catalyst-core-oversized-log-test-"),
      ),
    );
    context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));

    const log = openLocalBackendLog(appLocalDataDir, (value) => value);
    log.write("x".repeat(4 * 1024 * 1024));
    await log.close();

    assert.equal((await lstat(log.path)).size, 0);
  },
);

test("fails closed without secure platform log file operations", async (context) => {
  if (secureLogFileOperationsAvailable) return;
  const appLocalDataDir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "catalyst-core-platform-log-test-")),
  );
  context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));

  const log = openLocalBackendLog(appLocalDataDir, (value) => value);
  log.write("must be dropped");
  await assert.doesNotReject(log.close());

  await assert.rejects(lstat(log.path), { code: "ENOENT" });
});

test("a Local Backend diagnostic transformation failure cannot escape into lifecycle", async (context) => {
  const appLocalDataDir = await realpath(
    await mkdtemp(
      path.join(os.tmpdir(), "catalyst-core-redaction-failure-test-"),
    ),
  );
  context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const log = openLocalBackendLog(appLocalDataDir, () => {
    throw new Error("diagnostic transformation failed");
  });

  assert.doesNotThrow(() => log.write("backend remains owned"));
  await assert.doesNotReject(log.close());
});

test("Local Backend logging never takes the app down", () => {
  // A path that cannot be created must cost the diagnostics, not the session.
  const log = openLocalBackendLog(
    path.join(os.tmpdir(), "catalyst-core-test-file-not-a-dir", "\0invalid"),
  );
  assert.doesNotThrow(() => log.write("still fine"));
  assert.doesNotThrow(() => log.close());
});

test("keeps development CODEX_HOME stable across Runtime content identities", async (context) => {
  const appLocalDataDir = await realpath(await mkdtemp(
    path.join(os.tmpdir(), "catalyst-core-test-"),
  ));
  context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));
  const runtimeContentId = "a".repeat(64);

  const home = await isolatedCodexHome(appLocalDataDir, runtimeContentId, true);
  assert.equal(await isolatedCodexHome(appLocalDataDir, "b".repeat(64), true), home);
  const canonicalData = await realpath(appLocalDataDir);

  assert.match(
    home,
    new RegExp(
      `^${canonicalData.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`
        + `${path.sep.replace("\\", "\\\\")}codex-home`
        + `${path.sep.replace("\\", "\\\\")}development`
        + `${path.sep.replace("\\", "\\\\")}[0-9a-f]{16}`
        + `${path.sep.replace("\\", "\\\\")}agent-home$`,
    ),
  );
  await assert.rejects(
    isolatedCodexHome(appLocalDataDir, "invalid", true),
    /Runtime content ID is invalid/,
  );
});

test("keeps production CODEX_HOME stable across Runtime content identities", async (context) => {
  const appLocalDataDir = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-production-home-test-"),
  );
  context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));

  const first = await isolatedCodexHome(appLocalDataDir, "a".repeat(64), false);
  const upgradedRuntime = await isolatedCodexHome(
    appLocalDataDir,
    "b".repeat(64),
    false,
  );
  const canonicalData = await realpath(appLocalDataDir);

  assert.equal(first, path.join(canonicalData, "runtime", "agent-home"));
  assert.equal(upgradedRuntime, first);
});

test("passes the Electron browser capability without legacy Office runtime state", () => {
  const inheritedEnv = {
    PATH: "/system/bin",
    NO_PROXY: "corp.internal",
    no_proxy: "metadata.internal",
    OFFICECLI_SKIP_UPDATE: "0",
    OFFICECLI_NO_AUTO_RESIDENT: "0",
    OFFICECLI_MMDC: "/untrusted/global/mmdc",
    CATALYST_RELEASE_TOKEN: "must-not-leak",
    GH_TOKEN: "must-not-leak",
    GITHUB_TOKEN: "must-not-leak",
    CATALYST_FUNASR_BIN: "/runtime/funasr",
    CATALYST_FUNASR_CONFIG: "/runtime/config.json",
    CATALYST_PRODUCT_ACCOUNT_AUTHORITY: "mock",
    CATALYST_PRODUCT_SESSION_FILE: "/private/product-session.json",
    CATALYST_TEST_ACCOUNT_EMAIL: "account@example.test",
    CATALYST_TEST_ACCOUNT_PASSWORD: "secret-account-password",
    CATALYST_XLSX_RUNNER_PATH: "/untrusted/runner.cjs",
    CATALYST_XLSX_SIDECAR_PATH: "/untrusted/sidecar",
  };

  const env = buildLocalBackendEnvironment({
    inheritedEnv,
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    pythonBin: "/vendor/runtime/python",
    pythonPath: "/vendor/runtime/python/python.exe",
    fileTools: { xlsxRunner: "/verified/tools/xlsx-runner.cjs", xlsxSidecar: "/verified/native/xlsx-sidecar" },
    pandocBin: "/vendor/runtime/pandoc",
    pandocPath: "/vendor/runtime/pandoc/pandoc.exe",
    powershellBin: "/vendor/runtime/powershell/7",
    powershellProfile: "/verified/runtime/Catalyst.Profile.ps1",
    desktopExecutable: "/desktop/Cata",
    development: true,
  });

  assert.equal(env.CATALYST_BROWSER_TOOL_URL, "http://127.0.0.1:32100");
  assert.equal(env.CATALYST_BROWSER_TOOL_TOKEN, "secret");
  assert.match(env.CATALYST_BROWSER_MCP_PATH, /browser[\\/]browser-use-mcp\.mjs$/u);
  assert.equal(env.CATALYST_BROWSER_MCP_URL, "http://127.0.0.1:32100");
  assert.equal(env.CATALYST_BROWSER_MCP_TOKEN, "secret");
  assert.equal(env.CATALYST_OFFICE_PREVIEW_URL, undefined);
  assert.equal(env.CATALYST_OFFICE_PREVIEW_TOKEN, undefined);
  assert.equal(env.CATALYST_OFFICECLI_VENDOR_PATH, undefined);
  assert.equal(env.CATALYST_OFFICECLI_LAUNCHER_SCRIPT, undefined);
  assert.equal(env.CATALYST_DESKTOP_EXECUTABLE, "/desktop/Cata");
  assert.equal(env.CODEX_HOME, "/isolated/codex-home");
  assert.equal(env.CATALYST_FUNASR_BIN, "/runtime/funasr");
  assert.equal(env.CATALYST_FUNASR_CONFIG, "/runtime/config.json");
  assert.equal(
    env.PATH,
    [
      "/vendor/runtime/powershell/7",
      "/vendor/runtime/python",
      "/vendor/runtime/pandoc",
      "/system/bin",
    ].join(path.delimiter),
  );
  assert.equal(
    env.CATALYST_POWERSHELL_PATH,
    path.join("/vendor/runtime/powershell/7", "pwsh.exe"),
  );
  assert.equal(
    env.CATALYST_POWERSHELL_PROFILE,
    "/verified/runtime/Catalyst.Profile.ps1",
  );
  assert.equal(env.CATALYST_PYTHON_PATH, "/vendor/runtime/python/python.exe");
  assert.equal(env.CATALYST_XLSX_RUNNER_PATH, "/verified/tools/xlsx-runner.cjs");
  assert.equal(env.CATALYST_XLSX_SIDECAR_PATH, "/verified/native/xlsx-sidecar");
  assert.equal(env.CATALYST_PANDOC_PATH, "/vendor/runtime/pandoc/pandoc.exe");
  assert.equal(env.CATALYST_NODE_PATH, "/desktop/Cata");
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(env.PYTHONNOUSERSITE, "1");
  assert.equal(env.OFFICECLI_SKIP_UPDATE, undefined);
  assert.equal(env.OFFICECLI_NO_AUTO_RESIDENT, undefined);
  assert.equal(env.OFFICECLI_MMDC, undefined);
  assert.equal(
    env.NO_PROXY,
    "corp.internal,metadata.internal,127.0.0.1,localhost,[::1]",
  );
  assert.equal(
    env.no_proxy,
    "corp.internal,metadata.internal,127.0.0.1,localhost,[::1]",
  );
  assert.equal(env.CATALYST_RELEASE_TOKEN, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.CATALYST_PRODUCT_ACCOUNT_AUTHORITY, undefined);
  assert.equal(env.CATALYST_PRODUCT_SESSION_FILE, undefined);
  assert.equal(env.CATALYST_TEST_ACCOUNT_EMAIL, undefined);
  assert.equal(env.CATALYST_TEST_ACCOUNT_PASSWORD, undefined);
  assert.equal(inheritedEnv.CATALYST_BROWSER_TOOL_TOKEN, undefined);
  assert.equal(inheritedEnv.CATALYST_RELEASE_TOKEN, "must-not-leak");
  assert.equal(inheritedEnv.OFFICECLI_SKIP_UPDATE, "0");
  assert.equal(inheritedEnv.OFFICECLI_NO_AUTO_RESIDENT, "0");
});

test("validates every platform-specific Runtime path at one pre-spawn boundary", async () => {
  const processSupervisorExecutable = await realpath(
    new URL("./local-backend-process.test.mjs", import.meta.url),
  );
  const base = {
    platform: "darwin-arm64",
    runtimeContentId: "a".repeat(64),
    localBackendExecutable: "/runtime/core",
    agentRuntime: "/runtime/app-server",
    providerCatalog: "/runtime/provider-catalog.toml",
    privateSkillsRelease: "/runtime/skills",
    pythonExecutable: "/runtime/python",
    pandocExecutable: "/runtime/pandoc",
    funasrBinary: "/runtime/funasr",
    funasrConfig: "/runtime/funasr-config",
    powershellExecutable: null,
    powershellProfile: null,
    processSupervisorExecutable: null,
  };
  assert.equal(validateResolvedVendorForSpawn(base), base);
  for (const field of [
    "localBackendExecutable",
    "agentRuntime",
    "providerCatalog",
    "privateSkillsRelease",
    "pythonExecutable",
    "funasrBinary",
    "funasrConfig",
  ]) {
    assert.throws(
      () => validateResolvedVendorForSpawn({ ...base, [field]: null }),
      /vendor paths are required/u,
      field,
    );
  }
  assert.equal(
    validateResolvedVendorForSpawn({ ...base, pandocExecutable: null })
      .pandocExecutable,
    null,
  );
  const windows = {
    ...base,
    platform: "windows-x64",
    powershellExecutable: "C:\\runtime\\pwsh.exe",
    powershellProfile: "C:\\runtime\\Catalyst.Profile.ps1",
    processSupervisorExecutable,
  };
  if (process.platform === "win32")
    assert.equal(validateResolvedVendorForSpawn(windows), windows);
  assert.throws(
    () =>
      validateResolvedVendorForSpawn({ ...windows, powershellProfile: null }),
    /vendor paths are required/u,
  );
  const simulatedWindows = {
    ...base,
    processSupervisorExecutable,
  };
  assert.equal(
    validateResolvedVendorForSpawn(simulatedWindows, {
      desktopPlatform: "win32-x64",
    }),
    simulatedWindows,
  );
  assert.throws(
    () =>
      validateResolvedVendorForSpawn(base, { desktopPlatform: "win32-x64" }),
    /absolute resolved regular file/u,
  );
  assert.throws(
    () =>
      validateResolvedVendorForSpawn(
        {
          ...base,
          processSupervisorExecutable: path.dirname(
            processSupervisorExecutable,
          ),
        },
        { desktopPlatform: "windows-x64" },
      ),
    /absolute resolved regular file/u,
  );
});

test("development maps CATALYST_DEV_SKILLS_SOURCE to the app-server source override", () => {
  const inheritedEnv = {
    PATH: "/system/bin",
    CATALYST_DEV_SKILLS_SOURCE: "/repo/catalyst-codex-private/skills",
  };
  const env = buildLocalBackendEnvironment({
    inheritedEnv,
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    development: true,
    funasrBinary: "/runtime/funasr",
    funasrConfig: "/runtime/config.json",
  });

  assert.equal(
    env.CATALYST_PRIVATE_SKILLS_SOURCE,
    path.resolve("/repo/catalyst-codex-private/skills"),
  );
  assert.equal(env.CATALYST_POWERSHELL_PROFILE, undefined);
});

test("strips inherited legacy Office capabilities", () => {
  const env = buildLocalBackendEnvironment({
    inheritedEnv: {
      PATH: "/system/bin",
      CATALYST_OFFICE_PREVIEW_URL: "http://127.0.0.1:1",
      CATALYST_OFFICE_PREVIEW_TOKEN: "stale",
      CATALYST_OFFICECLI_VENDOR_PATH: "/stale/officecli",
      CATALYST_OFFICECLI_LAUNCHER_SCRIPT: "/stale/launcher",
      CATALYST_CATA_OFFICE_MCP_TOKEN: "stale",
      CATALYST_CATA_OFFICE_PLUGIN_ROOT: "/stale/cata-office-plugin",
      CATALYST_DESKTOP_EXECUTABLE: "/stale/desktop",
      CATALYST_XLSX_RUNNER_PATH: "/stale/xlsx-runner.cjs",
      CATALYST_XLSX_SIDECAR_PATH: "/stale/xlsx-sidecar",
    },
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    development: true,
    funasrBinary: "/runtime/funasr",
    funasrConfig: "/runtime/config.json",
  });
  assert.equal(env.CATALYST_OFFICE_PREVIEW_URL, undefined);
  assert.equal(env.CATALYST_OFFICE_PREVIEW_TOKEN, undefined);
  assert.equal(env.CATALYST_OFFICECLI_VENDOR_PATH, undefined);
  assert.equal(env.CATALYST_OFFICECLI_LAUNCHER_SCRIPT, undefined);
  assert.equal(env.CATALYST_CATA_OFFICE_MCP_TOKEN, undefined);
  assert.equal(env.CATALYST_CATA_OFFICE_PLUGIN_ROOT, undefined);
  assert.equal(env.CATALYST_DESKTOP_EXECUTABLE, undefined);
  assert.equal(env.CATALYST_XLSX_RUNNER_PATH, undefined);
  assert.equal(env.CATALYST_XLSX_SIDECAR_PATH, undefined);
});

test("production ignores and strips any private Skills source override", () => {
  const inheritedEnv = {
    PATH: "/system/bin",
    CATALYST_DEV_SKILLS_SOURCE: "/repo/catalyst-codex-private/skills",
    CATALYST_PRIVATE_SKILLS_SOURCE: "/untrusted/source/skills",
  };
  const env = buildLocalBackendEnvironment({
    inheritedEnv,
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    development: false,
    funasrBinary: "/packaged/funasr",
    funasrConfig: "/packaged/config.json",
  });

  assert.equal(env.CATALYST_PRIVATE_SKILLS_SOURCE, undefined);
});

test("production overwrites inherited FunASR paths with packaged paths", () => {
  const inheritedEnv = {
    PATH: "/system/bin",
    CATALYST_FUNASR_BIN: "/untrusted/source/funasr",
    CATALYST_FUNASR_CONFIG: "/untrusted/source/config.json",
  };
  const env = buildLocalBackendEnvironment({
    inheritedEnv,
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    development: false,
    funasrBinary: "/packaged/funasr/funasr",
    funasrConfig: "/packaged/funasr/config.json",
  });
  assert.equal(env.CATALYST_FUNASR_BIN, "/packaged/funasr/funasr");
  assert.equal(env.CATALYST_FUNASR_CONFIG, "/packaged/funasr/config.json");
  assert.equal(inheritedEnv.CATALYST_FUNASR_BIN, "/untrusted/source/funasr");
});

test("development falls back to packaged FunASR paths", () => {
  const env = buildLocalBackendEnvironment({
    inheritedEnv: { PATH: "/system/bin" },
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    development: true,
    funasrBinary: "/packaged/funasr/funasr",
    funasrConfig: "/packaged/funasr/config.json",
  });
  assert.equal(env.CATALYST_FUNASR_BIN, "/packaged/funasr/funasr");
  assert.equal(env.CATALYST_FUNASR_CONFIG, "/packaged/funasr/config.json");
});

test("uses a stable short conversation workspace root across development Runtimes", async (context) => {
  const appLocalDataDir = await realpath(await mkdtemp(
    path.join(os.tmpdir(), "catalyst-workspace-root-test-"),
  ));
  context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));

  const first = await conversationWorkspaceRoot(
    appLocalDataDir,
    "a".repeat(64),
    true,
  );
  const repeated = await conversationWorkspaceRoot(
    appLocalDataDir,
    "a".repeat(64),
    true,
  );
  const differentRuntime = await conversationWorkspaceRoot(
    appLocalDataDir,
    "b".repeat(64),
    true,
  );
  const production = await conversationWorkspaceRoot(
    appLocalDataDir,
    "a".repeat(64),
    false,
  );
  const canonicalData = await realpath(appLocalDataDir);

  assert.match(
    first,
    new RegExp(
      `^${canonicalData.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`
        + `${path.sep.replace("\\", "\\\\")}cw-d`
        + `${path.sep.replace("\\", "\\\\")}[0-9abcdefghjkmnpqrstvwxyz]{16}$`,
    ),
  );
  assert.equal(repeated, first);
  assert.equal(differentRuntime, first);
  assert.equal(production, path.join(canonicalData, "cw"));
  await assert.rejects(
    conversationWorkspaceRoot(appLocalDataDir, "invalid", true),
    /Runtime content ID is invalid/,
  );
});

test("uses production PPT Pro storage and keeps development storage stable", async (context) => {
  const appLocalDataDir = await realpath(await mkdtemp(
    path.join(os.tmpdir(), "catalyst-ppt-pro-root-test-"),
  ));
  context.after(() => rm(appLocalDataDir, { force: true, recursive: true }));

  const first = await pptProDataRoot(appLocalDataDir, "a".repeat(64), true);
  const repeated = await pptProDataRoot(appLocalDataDir, "a".repeat(64), true);
  const differentRuntime = await pptProDataRoot(
    appLocalDataDir,
    "b".repeat(64),
    true,
  );
  const production = await pptProDataRoot(
    appLocalDataDir,
    "a".repeat(64),
    false,
  );
  const canonicalData = await realpath(appLocalDataDir);

  assert.equal(repeated, first);
  assert.equal(differentRuntime, first);
  assert.equal(production, path.join(canonicalData, "ppt-pro-v1"));
  assert.match(
    first,
    new RegExp(
      `^${canonicalData.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`
        + `${path.sep.replace("\\", "\\\\")}ppt-pro-d`
        + `${path.sep.replace("\\", "\\\\")}[0-9abcdefghjkmnpqrstvwxyz]{16}$`,
    ),
  );
  await assert.rejects(
    pptProDataRoot(appLocalDataDir, "invalid", true),
    /Runtime content ID is invalid/,
  );
});

test("enables the pinned update root only for packaged Windows x64 Local Backend", () => {
  const common = {
    inheritedEnv: { PATH: "/system/bin" },
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    funasrBinary: "/packaged/funasr/funasr",
    funasrConfig: "/packaged/funasr/config.json",
  };
  assert.equal(
    buildLocalBackendEnvironment({
      ...common,
      development: false,
      desktopPlatform: "win32-x64",
    }).CATALYST_DESKTOP_UPDATE_PLATFORM,
    "win32-x64",
  );
  assert.equal(
    buildLocalBackendEnvironment({
      ...common,
      development: false,
      desktopPlatform: "darwin-arm64",
    }).CATALYST_DESKTOP_UPDATE_PLATFORM,
    undefined,
  );
  assert.equal(
    buildLocalBackendEnvironment({
      ...common,
      development: true,
      desktopPlatform: "win32-x64",
    }).CATALYST_DESKTOP_UPDATE_PLATFORM,
    undefined,
  );
});

test("production fails closed for incomplete packaged FunASR paths", () => {
  const common = {
    inheritedEnv: { PATH: "/system/bin" },
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    development: false,
  };
  assert.throws(() => buildLocalBackendEnvironment(common), /packaged FunASR/);
  assert.throws(
    () =>
      buildLocalBackendEnvironment({
        ...common,
        funasrBinary: "/packaged/funasr",
      }),
    /packaged FunASR/,
  );
});

test("development preserves explicit local FunASR paths", () => {
  const env = buildLocalBackendEnvironment({
    inheritedEnv: {
      PATH: "/system/bin",
      CATALYST_FUNASR_BIN: "/development/funasr",
      CATALYST_FUNASR_CONFIG: "/development/config.json",
    },
    browserTool: { url: "http://127.0.0.1:32100", token: "secret" },
    codexHome: "/isolated/codex-home",
    nodePath: "/desktop/Cata",
    development: true,
  });
  assert.equal(env.CATALYST_FUNASR_BIN, "/development/funasr");
  assert.equal(env.CATALYST_FUNASR_CONFIG, "/development/config.json");
});

test("fails closed without a complete browser capability", () => {
  assert.throws(
    () => buildLocalBackendEnvironment({ browserTool: null }),
    /capability is required/,
  );
  assert.throws(
    () =>
      buildLocalBackendEnvironment({
        browserTool: { url: "http://127.0.0.1:32100" },
      }),
    /capability is required/,
  );
});

test("passes isolated Selected Channel storage and server configuration to Local Backend", () => {
  assert.deepEqual(
    buildServeArguments({
      agentRuntime: "/vendor/catalyst-app-server",
      providerCatalog: "/vendor/provider-catalog.toml",
      privateSkills: "/vendor/skills",
      processSupervisorExecutable: "/vendor/catalyst-process-supervisor",
      rendererOrigin: "http://127.0.0.1:1420",
      selectedChannelDir: "/isolated/codex-home/selected-channel",
      conversationWorkspaceRoot: "/app-data/cw-d/0123456789abcdef",
      pptProDir: "/app-data/ppt-pro-d/0123456789abcdef",
      selectedChannelServerUrl: "https://server.example/",
      selectedChannelRssServerUrl: "https://rss.example/rss-hub/",
      researchRepositoryDir: "/app-data/research-repository",
      transferStationDir: "/isolated/codex-home/transfer-station-v1",
      settingsFile: "/app-data/settings-v1.json",
    }),
    [
      "serve",
      "--app-server",
      "/vendor/catalyst-app-server",
      "--provider-catalog",
      "/vendor/provider-catalog.toml",
      "--private-skills-release",
      "/vendor/skills",
      "--process-supervisor",
      "/vendor/catalyst-process-supervisor",
      "--settings-file",
      "/app-data/settings-v1.json",
      "--selected-channel-dir",
      "/isolated/codex-home/selected-channel",
      "--conversation-workspace-root",
      "/app-data/cw-d/0123456789abcdef",
      "--ppt-pro-dir",
      "/app-data/ppt-pro-d/0123456789abcdef",
      "--selected-channel-server-url",
      "https://server.example/",
      "--selected-channel-rss-server-url",
      "https://rss.example/rss-hub/",
      "--research-repository-dir",
      "/app-data/research-repository",
      "--transfer-station-dir",
      "/isolated/codex-home/transfer-station-v1",
      "--origin",
      "http://127.0.0.1:1420",
      "--shutdown-on-stdin-eof",
    ],
  );
});

test("keeps Transfer Station storage isolated in production and development", () => {
  assert.equal(
    transferStationDataRoot("/app-data", "/app-data/runtime/agent-home", false),
    path.join("/app-data", "transfer-station-v1"),
  );
  assert.equal(
    transferStationDataRoot(
      "/app-data",
      "/app-data/codex-home/development/worktree/runtime",
      true,
    ),
    path.join(
      "/app-data/codex-home/development/worktree/runtime",
      "transfer-station-v1",
    ),
  );
});

test("uses distinct HTTPS Selected Channel service boundaries", async () => {
  const localBackendProcess = await import("./local-backend-process.mjs");
  assert.equal(
    resolveSelectedChannelServerUrl(undefined),
    "https://hz.wisetokenai.com/wechat-hub",
  );
  assert.equal(
    typeof localBackendProcess.resolveSelectedChannelRssServerUrl,
    "function",
  );
  assert.equal(
    localBackendProcess.resolveSelectedChannelRssServerUrl(undefined),
    "https://hz.wisetokenai.com/rss-hub-v3",
  );
  assert.equal(
    resolveSelectedChannelServerUrl("https://server.example"),
    "https://server.example/",
  );
  assert.equal(
    resolveSelectedChannelServerUrl("https://server.example/wechat-v2"),
    "https://server.example/wechat-v2/",
  );
  assert.equal(
    localBackendProcess.resolveSelectedChannelRssServerUrl(
      "https://rss.example/rss-hub",
    ),
    "https://rss.example/rss-hub/",
  );
  for (const value of [
    "http://server.example",
    "https://user@server.example",
    "https://server.example/?query=1",
    "https://server.example/wechat-v2/#fragment",
    "https://server.example/wechat-v2/../admin",
    "https://server.example/wechat-v2/%2e%2e/admin",
  ]) {
    assert.throws(
      () => resolveSelectedChannelServerUrl(value),
      /server URL is invalid/,
    );
    assert.throws(
      () => localBackendProcess.resolveSelectedChannelRssServerUrl(value),
      /server URL is invalid/,
    );
  }
});
