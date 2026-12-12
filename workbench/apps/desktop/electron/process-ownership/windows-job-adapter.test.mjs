import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { mock } from "node:test";

import {
  PROCESS_SUPERVISOR_TOKEN_ENV,
  spawnWindowsOwnedProcess,
} from "./windows-job-adapter.mjs";

const SUPERVISOR = String.raw`C:\Program Files\Cata\Cata Process Supervisor.exe`;
const TARGET = String.raw`C:\Program Files\Cata\catalyst-core-service.exe`;
const PIPE = String.raw`\\.\pipe\catalyst-process-supervisor-402-10101010101010101010101010101010`;
const TOKEN = "20".repeat(32);
const ATTACHED_ACK = '{"schemaVersion":1,"status":"attached"}\n';
const TREE_EXITED_ACK = '{"schemaVersion":1,"status":"treeExited","activeProcesses":0}\n';

test("launches the frozen run argv then authenticates the same persistent parent channel", async () => {
  const child = runningChild(4101);
  const socket = controlSocket();
  const inheritedEnv = {
    PATH: String.raw`C:\Windows\System32`,
    [PROCESS_SUPERVISOR_TOKEN_ENV]: "untrusted-inherited-value",
  };
  const spawnProcess = mock.fn(() => child);
  const createConnectionImpl = mock.fn(() => socket);
  const owner = ownedProcess(child, { spawnProcess, createConnectionImpl, env: inheritedEnv });

  const [command, args, options] = spawnProcess.mock.calls[0].arguments;
  assert.equal(command, SUPERVISOR);
  assert.deepEqual(args, [
    "run", "--pipe", PIPE, "--parent-pid", "402", "--", TARGET,
  ]);
  assert.equal(options.env[PROCESS_SUPERVISOR_TOKEN_ENV], TOKEN);
  assert.equal(inheritedEnv[PROCESS_SUPERVISOR_TOKEN_ENV], "untrusted-inherited-value");
  assert.deepEqual(createConnectionImpl.mock.calls[0].arguments, [PIPE]);
  socket.emit("connect");
  assert.deepEqual(socket.writes, [
    `{"schemaVersion":1,"token":"${TOKEN}","command":"attach"}\n`,
  ]);
  socket.emit("data", ATTACHED_ACK);
  await owner.attachPromise;
  assert.equal(owner.tree.state, "owned");
  assert.equal(owner.pid, 4101);
  assert.equal(owner.stdin, child.stdin);
});

test("does not release a recognized run terminal until treeExited arrives on the attached channel", async () => {
  const child = runningChild(4102);
  const socket = controlSocket();
  const owner = ownedProcess(child, { createConnectionImpl: () => socket });
  attach(socket);
  await owner.attachPromise;

  let finished = false;
  const waiting = owner.wait().then((result) => {
    finished = true;
    return result;
  });
  child.exitCode = 0;
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  await Promise.resolve();
  assert.equal(finished, false);
  assert.equal(owner.tree.emptyConfirmed, false);

  socket.emit("data", TREE_EXITED_ACK);
  assert.deepEqual(await waiting, { exitCode: 0, signalCode: null, treeTerminal: true });
  assert.equal(owner.tree.terminal, true);
  assert.equal(owner.tree.emptyConfirmed, true);
  assert.equal(socket.ended, true);
});

test("coalesces force-stop on the attached channel and requires treeExited plus run close", async () => {
  const child = runningChild(4103);
  const socket = controlSocket();
  const spawnProcess = mock.fn(() => child);
  const owner = ownedProcess(child, { spawnProcess, createConnectionImpl: () => socket });
  attach(socket);
  await owner.attachPromise;

  const first = owner.stopTree();
  const second = owner.stopTree();
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(spawnProcess.mock.callCount(), 1);
  assert.deepEqual(socket.writes, [
    `{"schemaVersion":1,"token":"${TOKEN}","command":"attach"}\n`,
    `{"schemaVersion":1,"token":"${TOKEN}","command":"forceTree"}\n`,
  ]);

  socket.emit("data", TREE_EXITED_ACK);
  let finished = false;
  first.then(() => { finished = true; });
  await Promise.resolve();
  assert.equal(finished, false);
  child.exitCode = 64;
  child.emit("exit", 64, null);
  child.emit("close", 64, null);
  assert.deepEqual(await first, { exitCode: 64, signalCode: null, treeTerminal: true });
  assert.equal(owner.tree.forced, true);
  assert.equal(owner.tree.terminal, true);
});

test("force-stop becomes one stable fatal failure when treeExited never arrives", async () => {
  const child = runningChild(4107);
  const socket = controlSocket();
  const owner = ownedProcess(child, {
    createConnectionImpl: () => socket,
    treeExitTimeoutMs: 1,
  });
  attach(socket);
  await owner.attachPromise;

  const first = owner.stopTree();
  const second = owner.stopTree();
  assert.equal(first, second);
  await assert.rejects(first, /tree-exit acknowledgement timed out/u);
  await assert.rejects(owner.stopTree(), /tree-exit acknowledgement timed out/u);
  assert.equal(owner.tree.state, "fatalQuarantine");
  assert.equal(owner.tree.classification, "fatalQuarantine");
  assert.equal(owner.tree.terminal, false);
  assert.equal(owner.tree.emptyConfirmed, false);
  assert.equal(socket.destroyed, true);
});

test("an invalid attach acknowledgement is a stable fatal generation and stop does not retry", async () => {
  const child = runningChild(4104);
  const socket = controlSocket();
  const createConnectionImpl = mock.fn(() => socket);
  const owner = ownedProcess(child, { createConnectionImpl });
  socket.emit("connect");
  socket.emit("data", '{"schemaVersion":1,"status":"nope"}\n');

  await assert.rejects(owner.attachPromise, /invalid control acknowledgement/u);
  await assert.rejects(owner.stopTree(), /invalid control acknowledgement/u);
  await assert.rejects(owner.stopTree(), /invalid control acknowledgement/u);
  assert.equal(createConnectionImpl.mock.callCount(), 1);
  assert.equal(owner.tree.state, "fatalQuarantine");
  assert.equal(owner.tree.terminal, false);
  assert.equal(owner.tree.emptyConfirmed, false);
});

test("terminal 125 remains fatal even when the channel had reported treeExited", async () => {
  const child = runningChild(4105);
  const socket = controlSocket();
  const owner = ownedProcess(child, { createConnectionImpl: () => socket });
  attach(socket);
  await owner.attachPromise;
  socket.emit("data", TREE_EXITED_ACK);
  child.exitCode = 125;
  child.emit("exit", 125, null);
  child.emit("close", 125, null);

  await assert.rejects(owner.wait(), /fatal quarantine/u);
  assert.equal(owner.tree.state, "fatalQuarantine");
  assert.equal(owner.tree.terminal, false);
  assert.equal(owner.tree.emptyConfirmed, false);
});

test("attach rejection plus trusted handled-failure 65 releases the empty setup owner", async () => {
  const child = runningChild(4108);
  const socket = controlSocket();
  const owner = ownedProcess(child, { createConnectionImpl: () => socket });
  socket.emit("connect");
  socket.emit("data", '{"schemaVersion":1,"status":"nope"}\n');
  child.exitCode = 65;
  child.emit("exit", 65, null);
  child.emit("close", 65, null);

  await assert.rejects(owner.attachPromise, /invalid control acknowledgement/u);
  assert.deepEqual(await owner.wait(), {
    exitCode: 65,
    signalCode: null,
    treeTerminal: true,
  });
  assert.equal(owner.tree.classification, "handledFailureEmpty");
  assert.equal(owner.tree.terminal, true);
  assert.equal(owner.tree.emptyConfirmed, true);
  assert.equal(owner.tree.terminalError, null);
});

test("ambiguous attach EOF plus trusted handled-failure 65 releases the empty setup owner", async () => {
  const child = runningChild(4109);
  const socket = controlSocket();
  const owner = ownedProcess(child, { createConnectionImpl: () => socket });
  socket.emit("connect");
  socket.emit("close");
  child.exitCode = 65;
  child.emit("close", 65, null);

  await assert.rejects(owner.attachPromise, /closed before tree exit/u);
  await owner.wait();
  assert.equal(owner.tree.terminal, true);
  assert.equal(owner.tree.emptyConfirmed, true);
});

test("pre-attach terminal 125 remains a fatal owner without an empty-tree proof", async () => {
  const child = runningChild(4110);
  const socket = controlSocket();
  const owner = ownedProcess(child, { createConnectionImpl: () => socket });
  socket.emit("connect");
  socket.emit("close");
  child.exitCode = 125;
  child.emit("close", 125, null);

  await assert.rejects(owner.wait(), /fatal quarantine/u);
  assert.equal(owner.tree.classification, "fatalQuarantine");
  assert.equal(owner.tree.terminal, false);
  assert.equal(owner.tree.emptyConfirmed, false);
});

test("a control EOF before treeExited is fatal and cannot be disguised by run code 0", async () => {
  const child = runningChild(4106);
  const socket = controlSocket();
  const owner = ownedProcess(child, { createConnectionImpl: () => socket });
  attach(socket);
  await owner.attachPromise;
  socket.emit("close");
  child.exitCode = 0;
  child.emit("close", 0, null);

  await assert.rejects(owner.wait(), /closed before tree exit/u);
  assert.equal(owner.tree.state, "fatalQuarantine");
  assert.equal(owner.tree.terminal, false);
});

test("an asynchronous wrapper spawn failure proves there was no target owner", async () => {
  const child = runningChild(undefined);
  const socket = controlSocket();
  const owner = ownedProcess(child, { createConnectionImpl: () => socket });
  const failure = Object.assign(new Error("executable missing"), { code: "ENOENT" });
  child.emit("error", failure);

  await assert.rejects(owner.wait(), (error) => error?.cause === failure);
  assert.equal(owner.primary.state, "spawnFailed");
  assert.equal(owner.tree.terminal, true);
  assert.equal(owner.tree.emptyConfirmed, true);
});

test("reports a synchronous wrapper spawn failure without exposing an owner", () => {
  const failure = new Error("spawn refused");
  assert.throws(() => spawnWindowsOwnedProcess({
    supervisorExecutable: SUPERVISOR,
    targetExecutable: TARGET,
    spawnProcess: () => { throw failure; },
    randomBytesImpl: deterministicRandomBytes,
  }), (error) => error?.message === "Windows process supervisor could not start."
    && error.cause === failure);
});

function ownedProcess(child, overrides = {}) {
  return spawnWindowsOwnedProcess({
    supervisorExecutable: SUPERVISOR,
    targetExecutable: TARGET,
    parentPid: 402,
    env: { PATH: String.raw`C:\Windows\System32` },
    spawnProcess: () => child,
    createConnectionImpl: () => controlSocket(),
    randomBytesImpl: deterministicRandomBytes,
    ...overrides,
  });
}

function attach(socket) {
  socket.emit("connect");
  socket.emit("data", ATTACHED_ACK);
}

function deterministicRandomBytes(length) {
  return Buffer.alloc(length, length);
}

function runningChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = { name: `stdin-${pid}` };
  child.stdout = { name: `stdout-${pid}` };
  child.stderr = { name: `stderr-${pid}` };
  child.stdio = [child.stdin, child.stdout, child.stderr];
  return child;
}

function controlSocket() {
  const socket = new EventEmitter();
  socket.writes = [];
  socket.ended = false;
  socket.destroyed = false;
  socket.write = (value) => {
    socket.writes.push(String(value));
    return true;
  };
  socket.end = () => { socket.ended = true; };
  socket.destroy = () => { socket.destroyed = true; };
  return socket;
}
