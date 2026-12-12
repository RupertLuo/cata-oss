import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  createStartupDiagnosticError,
  installEarlyFailureGuards,
  isBlockingChildProcessLoss,
} from "./startup-failure-reporter.mjs";

test("structured startup errors preserve only the typed fact allowlist", () => {
  const error = createStartupDiagnosticError("child failed", {
    supportCode: "CAT-POWERSHELL-MISSING",
    reason: "launch-failed",
    exitCode: 17,
    signal: "SIGABRT",
    secret: "must-not-copy",
  });
  assert.equal(error.reason, "launch-failed");
  assert.equal(error.supportCode, "CAT-POWERSHELL-MISSING");
  assert.equal(error.exitCode, 17);
  assert.equal(error.signal, "SIGABRT");
  assert.equal(error.secret, undefined);
});

test("only confirmed child launch and integrity failures block startup", () => {
  assert.equal(
    isBlockingChildProcessLoss({ type: "GPU", reason: "crashed" }),
    false,
  );
  assert.equal(
    isBlockingChildProcessLoss({ type: "Utility", reason: "clean-exit" }),
    false,
  );
  assert.equal(
    isBlockingChildProcessLoss({ type: "Utility", reason: "launch-failed" }),
    true,
  );
  assert.equal(
    isBlockingChildProcessLoss({
      type: "Utility",
      reason: "integrity-failure",
    }),
    true,
  );
});

test("bootstrap rejection records once before the native failure notice", async () => {
  const calls = [];
  const guards = installEarlyFailureGuards({
    process: new EventEmitter(),
    report: async () => {
      calls.push("report");
      return true;
    },
    notifyFailure: async ({ persisted }) => calls.push(`notice:${persisted}`),
  });
  await Promise.all([
    guards.handle(new Error("boom"), "electronBootstrap"),
    guards.handle(new Error("duplicate"), "unhandledRejection"),
  ]);
  assert.deepEqual(calls, ["report", "notice:true"]);
});

test("pre-root failures explicitly report unavailable persistence", async () => {
  const calls = [];
  const guards = installEarlyFailureGuards({
    process: new EventEmitter(),
    notifyFailure: async ({ persisted }) => calls.push(persisted),
  });
  await guards.handle(new Error("boom"), "electronBootstrap");
  assert.deepEqual(calls, [false]);
});

test("fatal exceptions record and notify before the bounded hard exit", async () => {
  const fakeProcess = new EventEmitter();
  const calls = [];
  const guards = installEarlyFailureGuards({
    process: fakeProcess,
    report: async () => {
      calls.push("report");
      return true;
    },
    notifyFailure: async () => {
      calls.push("notice");
    },
    terminate: (code) => calls.push(`exit:${code}`),
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  fakeProcess.emit("uncaughtException", new Error("fatal"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["report", "notice", "exit:1"]);
  guards.dispose();
  assert.equal(fakeProcess.listenerCount("uncaughtException"), 0);
  assert.equal(fakeProcess.listenerCount("unhandledRejection"), 0);
});

test("structured fact validation rejects secret-shaped and oversized values", () => {
  const error = createStartupDiagnosticError("child failed", {
    supportCode: "CAT-secret",
    reason: "Bearer abcdefghijklmnopqrstuvwxyz",
    code: "A".repeat(256),
    signal: "密".repeat(100),
    exitCode: "123-secret",
  });
  assert.equal(error.reason, undefined);
  assert.equal(error.supportCode, undefined);
  assert.equal(error.code, undefined);
  assert.equal(error.signal, undefined);
  assert.equal(error.exitCode, undefined);
});
