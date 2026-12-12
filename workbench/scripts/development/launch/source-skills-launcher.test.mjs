import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import { launchSourceSkillsDesktop } from "./source-skills-launcher.mjs";

function child() {
  const process = new EventEmitter();
  process.stdout = new PassThrough();
  process.stderr = new PassThrough();
  process.exitCode = null;
  process.signalCode = null;
  process.pid = 1234;
  process.kill = (signal) => {
    process.signalCode = signal;
  };
  return process;
}

test("starts Electron only after Vite reports the configured development origin", async () => {
  const vite = child();
  const electron = child();
  const calls = [];
  const terminated = [];
  const launch = launchSourceSkillsDesktop({
    cwd: "/repo",
    env: { CATALYST_DEV_ORIGIN: "http://127.0.0.1:1421" },
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    terminateImpl: async (process) => {
      if (process) terminated.push(process);
    },
    spawnImpl(command, args) {
      calls.push({ command, args });
      return calls.length === 1 ? vite : electron;
    },
  });

  assert.equal(calls.length, 1);
  vite.stdout.write("  VITE ready\n");
  assert.equal(calls.length, 1);
  vite.stdout.write("  Local:   http://127.0.0.1:1421/\n");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.slice(-6), ["vite", "--host", "127.0.0.1", "--port", "1421", "--strictPort"]);
  assert.deepEqual(calls[1].args.slice(-2), ["electron", "."]);

  electron.exitCode = 0;
  electron.emit("exit", 0, null);
  assert.equal(await launch, 0);
  assert.deepEqual(terminated, [electron, vite]);
});

test("does not start Electron when Vite fails before readiness", async () => {
  const vite = child();
  let spawnCount = 0;
  const launch = launchSourceSkillsDesktop({
    cwd: "/repo",
    env: {},
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    terminateImpl: async () => {},
    spawnImpl() {
      spawnCount += 1;
      return vite;
    },
  });

  vite.exitCode = 1;
  vite.emit("exit", 1, null);
  await assert.rejects(launch, /before readiness/u);
  assert.equal(spawnCount, 1);
});

test("uses the current pnpm CLI through Node on Windows", async () => {
  const vite = child();
  const calls = [];
  const launch = launchSourceSkillsDesktop({
    cwd: "C:\\repo",
    env: { npm_execpath: "C:\\pnpm\\pnpm.cjs" },
    platform: "win32",
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    terminateImpl: async () => {},
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return vite;
    },
  });

  assert.equal(calls[0].command, process.execPath);
  assert.equal(calls[0].args[0], "C:\\pnpm\\pnpm.cjs");
  assert.equal(calls[0].options.shell, false);
  vite.exitCode = 1;
  vite.emit("exit", 1, null);
  await assert.rejects(launch, /before readiness/u);
});

test("stops Vite when the standard origin never becomes ready", async () => {
  const vite = child();
  const terminated = [];
  const launch = launchSourceSkillsDesktop({
    cwd: "/repo",
    env: {},
    readinessTimeoutMs: 5,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    spawnImpl: () => vite,
    terminateImpl: async (process) => terminated.push(process),
  });

  await assert.rejects(launch, /readiness timeout/u);
  assert.deepEqual(terminated, [null, vite]);
});
