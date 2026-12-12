import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { mock } from "node:test";

import {
  forceStopPosixOwnedTree,
  inspectPosixProcessGroup,
  spawnPosixOwnedProcess,
  waitForPosixOwnedTree,
} from "./posix-process-group-adapter.mjs";

test("spawns a detached process-group leader without changing its stdio contract", () => {
  const child = runningChild(5101);
  const spawnProcess = mock.fn(() => child);
  const owner = spawnPosixOwnedProcess({
    targetExecutable: "/opt/catalyst/worker",
    targetArgs: ["serve"],
    cwd: "/tmp/catalyst",
    env: { SAFE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
    spawnProcess,
  });

  assert.deepEqual(spawnProcess.mock.calls[0].arguments, [
    "/opt/catalyst/worker",
    ["serve"],
    {
      cwd: "/tmp/catalyst",
      env: { SAFE: "1" },
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
    },
  ]);
  assert.equal(owner.processGroupId, 5101);
  assert.equal(owner.stdout, child.stdout);
});

test("natural exit is terminal only after the owned process group is empty", async () => {
  const child = runningChild(5102);
  let groupAlive = true;
  const owner = spawnPosixOwnedProcess({
    targetExecutable: "/opt/catalyst/worker",
    spawnProcess: () => child,
    killProcess: () => {
      if (groupAlive) return;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    },
    pollIntervalMs: 0,
  });
  child.exitCode = 0;
  child.emit("exit", 0, null);

  assert.equal(await waitForPosixOwnedTree(owner, 0), false);
  assert.equal(owner.tree.emptyConfirmed, false);
  groupAlive = false;
  assert.equal(await waitForPosixOwnedTree(owner, 0), true);
  assert.equal(owner.tree.classification, "processGroupEmpty");
});

test("force-stop targets only the negative owned PGID and proves terminal state", async () => {
  const child = runningChild(5103);
  let groupAlive = true;
  const killProcess = mock.fn((pid, signal) => {
    if (signal === 0) {
      if (groupAlive) return;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    }
    assert.equal(pid, -5103);
    assert.equal(signal, "SIGKILL");
    groupAlive = false;
    child.signalCode = "SIGKILL";
    child.emit("exit", null, "SIGKILL");
  });
  const owner = spawnPosixOwnedProcess({
    targetExecutable: "/opt/catalyst/worker",
    spawnProcess: () => child,
    killProcess,
  });

  assert.equal(await forceStopPosixOwnedTree(owner, 20), true);
  assert.equal(owner.tree.forced, true);
  assert.equal(owner.tree.terminal, true);
  assert.deepEqual(killProcess.mock.calls[1].arguments, [-5103, "SIGKILL"]);
});

test("EPERM proves the group exists and unexpected inspection errors retain the cause", () => {
  assert.equal(inspectPosixProcessGroup(5104, () => {
    throw Object.assign(new Error("not permitted"), { code: "EPERM" });
  }), true);
  const failure = new Error("kernel query failed");
  assert.throws(
    () => inspectPosixProcessGroup(5104, () => { throw failure; }),
    (error) => error?.cause === failure,
  );
});

test("an asynchronous spawn failure proves that no process group was created", async () => {
  const child = runningChild(undefined);
  const owner = spawnPosixOwnedProcess({
    targetExecutable: "/opt/catalyst/missing-worker",
    spawnProcess: () => child,
  });
  child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));

  assert.equal(await waitForPosixOwnedTree(owner, 0), true);
  assert.equal(owner.primary.state, "spawnFailed");
  assert.equal(owner.tree.classification, "spawnFailedNoOwner");
  assert.equal(owner.tree.emptyConfirmed, true);
});

function runningChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = { name: `stdin-${pid}` };
  child.stdout = { name: `stdout-${pid}` };
  child.stderr = { name: `stderr-${pid}` };
  child.stdio = [child.stdin, child.stdout, child.stderr];
  child.kill = mock.fn(() => true);
  return child;
}
