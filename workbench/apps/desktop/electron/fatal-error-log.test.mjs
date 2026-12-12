import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";

async function temporaryRoot(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-fatal-log-test-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

async function waitForFatalRecords(file) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const contents = await readFile(file, "utf8");
      const records = contents.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const fatal = records.filter(({ operation }) => operation === "electron.uncaughtException");
      if (fatal.length > 0) {
        try {
          await access(`${file}.lock`);
        } catch (error) {
          if (error?.code === "ENOENT") return fatal;
          throw error;
        }
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for the detached fatal diagnostic.");
}

test("launches a detached hidden helper with only an approved sanitized record", async (context) => {
  const root = await temporaryRoot(context);
  const { persistFatalRecordDetached } = await import("./fatal-error-log.mjs");
  const child = new EventEmitter();
  child.unref = mock.fn();
  const spawnProcess = mock.fn(() => child);

  assert.equal(persistFatalRecordDetached(root, {
    level: "error",
    source: "electron",
    operation: "electron.uncaughtException",
    code: "uncaught_exception",
    message: "password=fatal-launch-secret",
  }, { execPath: "C:\\runtime\\node.exe", spawnProcess }), true);

  assert.equal(spawnProcess.mock.callCount(), 1);
  const [execPath, arguments_, options] = spawnProcess.mock.calls[0].arguments;
  assert.equal(execPath, "C:\\runtime\\node.exe");
  assert.deepEqual(options.stdio, "ignore");
  assert.equal(options.detached, true);
  assert.equal(options.windowsHide, true);
  const payload = JSON.parse(Buffer.from(arguments_[2], "base64url").toString("utf8"));
  assert.deepEqual(Object.keys(payload), [
    "timestamp", "level", "source", "operation", "code", "message",
  ]);
  assert.doesNotMatch(JSON.stringify(payload), /fatal-launch-secret/u);
  assert.equal(payload.message, "password=[REDACTED]");
  assert.equal(child.unref.mock.callCount(), 1);
});

test("persists a sanitized fatal record after a real default uncaught exit", async (context) => {
  const root = await temporaryRoot(context);
  const fixture = fileURLToPath(new URL("./fixtures/fatal-error-log-victim.mjs", import.meta.url));
  const victim = spawn(process.execPath, [fixture, root], {
    stdio: "ignore",
    windowsHide: true,
  });
  const exit = await new Promise((resolve, reject) => {
    victim.once("exit", (code, signal) => resolve({ code, signal }));
    victim.once("error", reject);
  });
  assert.notEqual(exit.code, 0);

  const file = path.join(root, "logs", "catalyst-errors.ndjson");
  const fatalRecords = await waitForFatalRecords(file);
  assert.equal(fatalRecords.length, 1);
  const [record] = fatalRecords;
  assert.deepEqual({
    level: record.level,
    source: record.source,
    operation: record.operation,
    code: record.code,
  }, {
    level: "error",
    source: "electron",
    operation: "electron.uncaughtException",
    code: "uncaught_exception",
  });
  assert.equal(record.message, "password=[REDACTED]");
  assert.doesNotMatch(JSON.stringify(record), /fatal-child-secret|stack-must-not-cross/u);
});

test("fatal helper failure emits only one static sink label", async (context) => {
  const root = await temporaryRoot(context);
  const helper = fileURLToPath(new URL("./fatal-error-log-helper.mjs", import.meta.url));
  const child = spawn(process.execPath, [helper, root, "not-valid-record-bytes"], {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });

  assert.equal(exit.code, 1);
  assert.equal(
    stderr.trim(),
    "[catalyst-diagnostics] fatal.helper:diagnostic_sink_failed",
  );
  assert.doesNotMatch(stderr, /not-valid-record-bytes|SyntaxError|fatal-error-log-helper/u);
});
