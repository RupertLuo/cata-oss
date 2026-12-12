import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { mock } from "node:test";

import {
  classifyOwnedTree,
  createProcessTreeLauncher,
  isOwnedTreeTerminal,
  stopOwnedTree,
  waitForOwnedProcessReady,
  waitForOwnedTree,
} from "./process-tree-owner.mjs";

test("selects POSIX ownership and keeps graceful policy at the caller", async () => {
  const child = runningChild(5201);
  let groupAlive = true;
  const launcher = createProcessTreeLauncher({
    platform: "darwin",
    spawnProcess: () => child,
    killProcess: (pid, signal) => {
      if (signal === 0) {
        if (groupAlive) return;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      }
      assert.deepEqual([pid, signal], [-5201, "SIGKILL"]);
      groupAlive = false;
      child.signalCode = "SIGKILL";
      child.emit("exit", null, "SIGKILL");
    },
  });
  const owner = launcher.spawnOwnedProcess({ targetExecutable: "/opt/catalyst/worker" });
  const requestGraceful = mock.fn(() => {});

  assert.equal(launcher.platformKind, "posix-process-group");
  assert.deepEqual(await waitForOwnedProcessReady(owner), {
    status: "ready",
    classification: "processGroupOwned",
  });
  assert.deepEqual(classifyOwnedTree(owner), {
    status: "owned",
    classification: "unproven",
  });
  const firstStop = launcher.stopOwnedTree(owner, { requestGraceful, timeoutMs: 0 });
  const secondStop = launcher.stopOwnedTree(owner, { requestGraceful, timeoutMs: 0 });
  assert.equal(firstStop, secondStop);
  assert.equal(await firstStop, true);
  assert.equal(requestGraceful.mock.callCount(), 1);
  assert.equal(isOwnedTreeTerminal(owner), true);
  assert.equal(await waitForOwnedTree(owner, 0), true);
});

test("a naturally empty POSIX tree does not report force-stop", async () => {
  const child = runningChild(5202);
  const launcher = createProcessTreeLauncher({
    platform: "linux",
    spawnProcess: () => child,
    killProcess: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); },
  });
  const owner = launcher.spawnOwnedProcess({ targetExecutable: "/opt/catalyst/worker" });
  child.exitCode = 0;
  child.emit("exit", 0, null);

  assert.equal(await stopOwnedTree(owner, { timeoutMs: 0 }), false);
  assert.equal(isOwnedTreeTerminal(owner), true);
});

test("a rejected stop clears coalescing without replacing the owned-tree failure", async () => {
  const child = runningChild(5205);
  const forceFailure = Object.assign(new Error("force denied"), { code: "EACCES" });
  const launcher = createProcessTreeLauncher({
    platform: "darwin",
    spawnProcess: () => child,
    killProcess: (_pid, signal) => {
      if (signal === 0) return;
      throw forceFailure;
    },
  });
  const owner = launcher.spawnOwnedProcess({ targetExecutable: "/opt/catalyst/worker" });

  const first = launcher.stopOwnedTree(owner, { timeoutMs: 0 });
  await assert.rejects(first, (error) => error?.cause === forceFailure);
  const retry = launcher.stopOwnedTree(owner, { timeoutMs: 0 });

  assert.notEqual(retry, first);
  await assert.rejects(retry, (error) => error?.cause === forceFailure);
});

test("rejects owners from another launcher instead of guessing platform semantics", () => {
  const first = createProcessTreeLauncher({ platform: "darwin", spawnProcess: () => runningChild(5203) });
  const second = createProcessTreeLauncher({ platform: "darwin", spawnProcess: () => runningChild(5204) });
  const owner = first.spawnOwnedProcess({ targetExecutable: "/opt/catalyst/worker" });

  assert.throws(() => second.waitForOwnedTree(owner, 0), /different platform launcher/u);
});

function runningChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = { end: mock.fn() };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdio = [child.stdin, child.stdout, child.stderr];
  child.kill = mock.fn(() => true);
  return child;
}
