import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { mock } from "node:test";

const HASH = "a".repeat(64);

export async function createFixture(t, { unicode = false } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), unicode ? "桌面 runtime " : "desktop-runtime-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, unicode ? "用户 home" : "home");
  const vendorRoot = path.join(root, unicode ? "vendor 空间" : "vendor");
  const core = path.join(vendorRoot, "bin", "core.exe");
  const lock = path.join(vendorRoot, "desktop-runtime.lock.json");
  const userDataRoot = path.join(root, "data root");
  const runtimeRoot = path.join(home, "AppData", "Local", "Catalyst", "runtime-components", "windows-x64");
  const leasePath = path.join(runtimeRoot, "leases", "lease.json");
  const resolutionPath = path.join(runtimeRoot, "resolution.json");
  await Promise.all([
    mkdir(path.dirname(core), { recursive: true }),
    mkdir(path.dirname(leasePath), { recursive: true }),
    mkdir(userDataRoot, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(core, "core"),
    writeFile(lock, "{}"),
    writeFile(leasePath, "{}"),
  ]);
  await writeFile(path.join(vendorRoot, "active.json"), JSON.stringify({
    schemaVersion: 4,
    platform: "windows-x64",
    bundled: { paths: { core: "bin/core.exe" } },
    external: { lockRelativePath: "desktop-runtime.lock.json" },
  }));
  const components = { funasr: path.join(runtimeRoot, "components", "funasr", HASH) };
  const resolution = {
    schemaVersion: 2,
    platform: "windows-x64",
    lockDigest: "b".repeat(64),
    componentSetId: HASH,
    components,
    resolutionPath,
    leasePath,
  };
  await writeFile(resolutionPath, JSON.stringify(resolution));
  return {
    core,
    lock,
    runtimeRoot,
    resolution,
    options: {
      app: { isPackaged: true, getPath: (name) => name === "home" ? home : userDataRoot },
      createProcessTreeLauncherImpl: createTestProcessTreeLauncher,
      installerShutdownTimeoutMs: 1,
      processSupervisorExecutable: "C:\\Cata\\catalyst-process-supervisor.exe",
      vendorRoot,
      userDataRoot,
      platform: "windows-x64",
    },
  };
}

export function completedChild(fixture) {
  return scriptedChild([
    event({ type: "plan", components: ["funasr"], totalBytes: 1 }),
    event({ type: "componentStarted", component: "funasr" }),
    event({ type: "componentReady", component: "funasr", path: fixture.resolution.components.funasr }),
    event({ type: "completed", resolution: fixture.resolution }),
  ], 0);
}

export function event(value) {
  return `${JSON.stringify(value)}\n`;
}

export function scriptedChild(chunks, exitCode) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  queueMicrotask(() => {
    for (const chunk of chunks) child.stdout.write(chunk);
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit("close", exitCode, null));
  });
  return child;
}

export function hangingChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit("close", null, "SIGTERM"));
    return true;
  };
  return child;
}

export function runningInstallerChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = mock.fn(() => true);
  return child;
}

function createTestProcessTreeLauncher({ spawnProcess }) {
  return createTestLauncher({
    spawnOwnedProcess: ({ targetExecutable, targetArgs, env, stdio, windowsHide }) => (
      spawnProcess(targetExecutable, targetArgs, {
        env,
        shell: false,
        detached: false,
        windowsHide,
        stdio,
      })
    ),
  });
}

export function createTestLauncher({
  owner: fixedOwner = null,
  spawnOwnedProcess = null,
  ready = async () => ({ status: "ready", classification: "testReady" }),
  classify = () => ({ status: "terminal", classification: "testTerminal" }),
  stop = null,
} = {}) {
  const closed = new WeakSet();
  const stops = new WeakMap();
  return {
    spawnOwnedProcess: mock.fn((options) => {
      const owner = fixedOwner ?? spawnOwnedProcess(options);
      owner.once("close", () => closed.add(owner));
      return owner;
    }),
    waitForOwnedProcessReady: mock.fn((owner) => ready(owner)),
    classifyOwnedTree: mock.fn((owner) => classify(owner)),
    stopOwnedTree: mock.fn((owner, options) => {
      const existing = stops.get(owner);
      if (existing) return existing;
      const operation = (async () => {
        if (stop) return await stop(owner, options);
        if (closed.has(owner)) return false;
        await options.requestGraceful?.(owner);
        return true;
      })();
      stops.set(owner, operation);
      return operation;
    }),
  };
}
