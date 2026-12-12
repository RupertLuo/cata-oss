import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  launchLocalBackendProcess,
  shutdownLocalBackendProcess,
  onLocalBackendLifecycle,
} from "./local-backend-process.mjs";
import { createLocalBackendRecovery } from "./local-backend-recovery.mjs";

// Synthetic processes only. Main ownership/recovery and their default timers are production code.
const runtimeSource = `
const fs = require('node:fs');
const [journal, mode, release] = process.argv.slice(1);
const record = event => fs.appendFileSync(journal, JSON.stringify({event, at:Date.now(), pid:process.pid})+'\\n');
record('runtime-start');
const guard = setTimeout(() => {record('safety-timeout'); process.exit(90)}, 40000);
process.stdin.resume();
process.stdin.on('end', () => {
  record('runtime-eof');
  const exit = () => {record('runtime-exit-request'); process.exit(0)};
  if (mode === 'held') setInterval(() => {if(fs.existsSync(release)) exit()}, 10);
  else setTimeout(exit, mode === 'delay' ? 1800 : 0);
});
`;
const backendSource = `
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const [source, journal, mode, release, hostGroup] = process.argv.slice(1);
const runtime = spawn(process.execPath, ['-e', source, journal, mode, release], {detached:hostGroup !== 'true', stdio:['pipe','pipe','pipe'], env:{PATH:'/usr/bin:/bin'}});
runtime.stdout.resume(); runtime.stderr.resume();
const ready = setInterval(() => {
  if(!fs.existsSync(journal)) return;
  clearInterval(ready);
  process.stdout.write(JSON.stringify({t:'bootstrap',apiVersion:'v1',serviceInstanceId:'s2-'+process.pid,capabilityToken:'fixture-only',desktopHostCapabilityToken:'fixture-only',diagnosticExportVersion:1})+'\\n');
}, 5);
process.stdin.resume();
process.stdin.on('end', () => runtime.stdin.end());
runtime.on('exit', () => { if(process.stdin.readableEnded) process.exit(0); });
setTimeout(() => process.exit(91), 40000);
`;
function exists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= end) throw new Error("fixture condition timed out");
    await sleep(10);
  }
}
async function journal(file) {
  try {
    return (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

for (const mode of ["fast", "delay", "held"]) {
  test(
    `POSIX replacement waits for ${mode} Runtime containment`,
    { timeout: 35000, skip: process.platform === "win32" },
    async () => {
      const root = await realpath(
        await mkdtemp(path.join(os.tmpdir(), "catalyst-containment-")),
      );
      const children = [];
      const events = [];
      let recoveryPromise;
      let runtimePid;
      const record = (event, facts = {}) =>
        events.push({ event, at: Date.now(), ...facts });
      const absolute = (name) => path.join(root, name);
      const options = {
        appLocalDataDir: root,
        browserTool: { url: "http://127.0.0.1:1", token: "fixture-only" },
        development: false,
        desktopVersion: "s2-fixture",
        desktopPlatform: "darwin-arm64",
        vendor: {
          platform: "darwin-arm64",
          runtimeContentId: "a".repeat(64),
          ...Object.fromEntries(
            [
              "localBackendExecutable",
              "agentRuntime",
              "providerCatalog",
              "privateSkillsRelease",
              "pythonExecutable",
              "funasrBinary",
              "funasrConfig",
            ].map((key) => [key, absolute(key)]),
          ),
        },
        spawnProcess: (_executable, _args, spawnOptions) => {
          const generation = children.length + 1;
          const child = spawn(
            process.execPath,
            [
              "-e",
              backendSource,
              runtimeSource,
              absolute("runtime-" + generation + ".jsonl"),
              generation === 1 ? mode : "fast",
              absolute("release"),
              String(_args.includes("--runtime-in-host-process-group")),
            ],
            { ...spawnOptions, env: { PATH: "/usr/bin:/bin" } },
          );
          children.push(child);
          record("backend-spawn", {
            generation,
            pid: child.pid,
            oldRuntimeAlive: runtimePid ? exists(runtimePid) : null,
          });
          return child;
        },
      };
      const recovery = createLocalBackendRecovery({
        start: async () => {
          record("replacement-start", { oldRuntimeAlive: exists(runtimePid) });
          await launchLocalBackendProcess(options);
        },
        reload: async () =>
          record("reload", { oldRuntimeAlive: exists(runtimePid) }),
      });
      const unsubscribe = onLocalBackendLifecycle((event) => {
        record(event.kind, {
          oldRuntimeAlive: runtimePid ? exists(runtimePid) : null,
        });
        if (event.kind === "unexpectedExitReaped")
          recoveryPromise = recovery.recoverAfterCrash();
      });
      let failure;
      try {
        await launchLocalBackendProcess(options);
        runtimePid = (await journal(absolute("runtime-1.jsonl")))[0].pid;
        const topology = execFileSync(
          "/bin/ps",
          [
            "-o",
            "pid=,ppid=,pgid=,stat=",
            "-p",
            children[0].pid + "," + runtimePid,
          ],
          { encoding: "utf8" },
        ).trim();
        record("topology", { rows: topology });
        const rows = topology
          .split("\n")
          .map((row) => row.trim().split(/\s+/).map(Number));
        assert.ok(
          rows.some(
            ([pid, ppid, pgid]) =>
              pid === runtimePid &&
              ppid === children[0].pid &&
              pgid === children[0].pid,
          ),
        );
        assert.ok(
          rows.some(([pid, , pgid]) => pid === children[0].pid && pgid === pid),
        );
        record("backend-sigkill");
        process.kill(children[0].pid, "SIGKILL");
        await until(() => recoveryPromise !== undefined, 28000);
        assert.equal((await recoveryPromise).status, "recovered");
        assert.equal(children.length, 2);
        assert.equal(exists(-children[0].pid), false);
        const oldEvents = await journal(absolute("runtime-1.jsonl"));
        assert.ok(oldEvents.some((event) => event.event === "runtime-eof"));
        const replacement = events.find(
          (event) => event.event === "replacement-start",
        );
        assert.equal(replacement.oldRuntimeAlive, false);
        assert.equal(
          events.find((event) => event.event === "unexpectedExitReaped")
            .oldRuntimeAlive,
          false,
        );
        assert.equal(
          events.find((event) => event.event === "reload").oldRuntimeAlive,
          false,
        );
        if (mode === "delay")
          assert.ok(
            oldEvents.some((event) => event.event === "runtime-exit-request"),
          );
        if (mode === "held") {
          assert.equal(
            oldEvents.some((event) => event.event === "runtime-exit-request"),
            false,
          );
          assert.ok(events.some((event) => event.event === "forceStopped"));
        }
        await until(() => !exists(runtimePid));
        record("old-runtime-absent");
      } catch (error) {
        failure = error;
      } finally {
        recovery.dispose();
        unsubscribe();
        // Capture every Runtime PID from our unique journals, even if startup failed.
        const runtimePids = [];
        for (let index = 1; index <= children.length; index++) {
          const first = (
            await journal(absolute("runtime-" + index + ".jsonl"))
          )[0];
          if (first) runtimePids.push(first.pid);
        }
        for (const pid of runtimePids)
          if (exists(pid)) process.kill(pid, "SIGKILL");
        await shutdownLocalBackendProcess({ timeoutMs: 1500 }).catch(
          (error) => {
            failure ??= error;
          },
        );
        for (const child of children)
          if (exists(-child.pid)) process.kill(-child.pid, "SIGKILL");
        const pids = [...children.map((child) => child.pid), ...runtimePids];
        await until(() => pids.every((pid) => !exists(pid) && !exists(-pid)));
        await rm(root, { recursive: true });
        record("cleanup", {
          pids,
          allPidsAndGroupsAbsent: true,
          temporaryRoot: root,
          temporaryRootRemoved: true,
          listenersCreated: 0,
        });
        assert.ok(
          pids.every((pid) => !exists(pid) && !exists(-pid)),
          "fixture processes and groups are gone",
        );
      }
      if (failure) throw failure;
    },
  );
}
