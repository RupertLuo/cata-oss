import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  configureElectronDiagnosticWriter,
  electronDiagnosticLossSnapshot,
  recordElectronBestEffortFailure,
} from "./best-effort-diagnostics.mjs";

afterEach(() => configureElectronDiagnosticWriter(null));

test("records a sanitized warning through the configured durable writer", () => {
  const records = [];
  configureElectronDiagnosticWriter((record) => records.push(record));

  const result = recordElectronBestEffortFailure(
    "browser.zoom.cleanup",
    new Error("password=hunter2 Authorization: Bearer secret-token"),
  );

  assert.equal(records.length, 1);
  assert.equal(records[0].level, "warn");
  assert.equal(records[0].operation, "browser.zoom.cleanup");
  assert.equal(records[0].code, "electron_best_effort_failed");
  assert.doesNotMatch(JSON.stringify(records[0]), /hunter2|secret-token/u);
  assert.match(JSON.stringify(records[0]), /\[REDACTED\]/u);
  assert.equal(result.diagnosticRecorded, true);
});

test("rejects dynamic operation labels before they can reach the log", () => {
  configureElectronDiagnosticWriter(() => {
    throw new Error("must not write");
  });

  assert.throws(
    () => recordElectronBestEffortFailure("browser.cleanup/user@example.com", new Error("x")),
    /operation/u,
  );
});

test("flushes bounded pre-configuration failures when the durable writer becomes available", () => {
  recordElectronBestEffortFailure("data-root.pointer.read", new Error("pointer malformed"));
  const records = [];

  configureElectronDiagnosticWriter((record) => records.push(record));

  assert.equal(records.length, 1);
  assert.equal(records[0].operation, "data-root.pointer.read");
  assert.equal(electronDiagnosticLossSnapshot().completeness, "exact");
});

test("reports pre-configuration loss as exact only after asynchronous forwards settle", async (context) => {
  context.mock.method(console, "error", () => undefined);
  recordElectronBestEffortFailure("preinit.pending", new Error("private"));
  let settle;
  configureElectronDiagnosticWriter(() => new Promise((resolve) => { settle = resolve; }));

  assert.equal(electronDiagnosticLossSnapshot().completeness, "lower_bound");
  settle(true);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(electronDiagnosticLossSnapshot(), {
    accepted: 1,
    forwarded: 1,
    persisted: null,
    dropped: 0,
    rejected: 0,
    completeness: "exact",
  });
});

test("keeps exactly the latest 64 pre-configuration failures", (context) => {
  context.mock.method(console, "error", () => undefined);
  for (let index = 0; index < 65; index += 1) {
    recordElectronBestEffortFailure(`preinit.failure.${index}`, new Error("private"));
  }
  const records = [];

  configureElectronDiagnosticWriter((record) => records.push(record));

  assert.equal(records.length, 64);
  assert.equal(records[0].operation, "preinit.failure.1");
  assert.equal(records.at(-1).operation, "preinit.failure.64");
  assert.deepEqual(electronDiagnosticLossSnapshot(), {
    accepted: 65,
    forwarded: 64,
    persisted: null,
    dropped: 1,
    rejected: 0,
    completeness: "exact",
  });
});

test("counts a declined pre-configuration forward without repeating static fallback", (context) => {
  const fallback = context.mock.method(console, "error", () => undefined);
  recordElectronBestEffortFailure("preinit.declined", new Error("private"));

  configureElectronDiagnosticWriter(() => false);

  assert.equal(fallback.mock.callCount(), 1);
  assert.deepEqual(fallback.mock.calls[0]?.arguments, [
    "[catalyst-diagnostics] preinit.declined:electron_best_effort_failed",
  ]);
  assert.deepEqual(electronDiagnosticLossSnapshot(), {
    accepted: 1,
    forwarded: 0,
    persisted: null,
    dropped: 1,
    rejected: 0,
    completeness: "exact",
  });
});

test("counts a rejected pre-configuration forward without repeating static fallback", async (context) => {
  const fallback = context.mock.method(console, "error", () => undefined);
  recordElectronBestEffortFailure("preinit.rejected", new Error("private"));

  configureElectronDiagnosticWriter(async () => { throw new Error("sink rejected"); });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fallback.mock.callCount(), 1);
  assert.deepEqual(fallback.mock.calls[0]?.arguments, [
    "[catalyst-diagnostics] preinit.rejected:electron_best_effort_failed",
  ]);
  assert.deepEqual(electronDiagnosticLossSnapshot(), {
    accepted: 1,
    forwarded: 0,
    persisted: null,
    dropped: 1,
    rejected: 0,
    completeness: "exact",
  });
});

test("forwards a pre-configuration failure exactly once after asynchronous acceptance", async () => {
  recordElectronBestEffortFailure("preinit.accepted", new Error("private"));

  configureElectronDiagnosticWriter(async () => true);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(electronDiagnosticLossSnapshot(), {
    accepted: 1,
    forwarded: 1,
    persisted: null,
    dropped: 0,
    rejected: 0,
    completeness: "exact",
  });
});

test("never throws when both the durable sink and static console fallback fail", (context) => {
  context.mock.method(console, "error", () => { throw new Error("console unavailable"); });
  configureElectronDiagnosticWriter(() => false);

  assert.doesNotThrow(() => {
    recordElectronBestEffortFailure("sink.self-failure", new Error("private"));
  });
});

test("uses static fallback metadata when the durable writer declines a record", (context) => {
  const fallback = context.mock.method(console, "error", () => undefined);
  configureElectronDiagnosticWriter(() => false);

  const result = recordElectronBestEffortFailure(
    "migration.staging.cleanup",
    new Error("private"),
  );

  assert.deepEqual(fallback.mock.calls[0]?.arguments, [
    "[catalyst-diagnostics] migration.staging.cleanup:electron_best_effort_failed",
  ]);
  assert.equal(result.diagnosticRecorded, undefined);
});

test("uses static fallback metadata when the durable writer rejects", async (context) => {
  const fallback = context.mock.method(console, "error", () => undefined);
  configureElectronDiagnosticWriter(async () => { throw new Error("sink rejected"); });

  const result = recordElectronBestEffortFailure(
    "migration.progress.send",
    new Error("private"),
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(fallback.mock.calls[0]?.arguments, [
    "[catalyst-diagnostics] migration.progress.send:electron_best_effort_failed",
  ]);
  assert.equal(result.diagnosticRecorded, undefined);
});
