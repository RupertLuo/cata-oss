import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import callbackFileSystem from "node:fs";
import {
  access,
  link,
  lstat,
  mkdtemp,
  mkdir,
  open as openFile,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test, { mock } from "node:test";
import properLockfile from "proper-lockfile";
import { startLogChild } from "./fixtures/error-log-child-controller.mjs";
import * as errorLogModule from "./error-log.mjs";

import {
  ERROR_LOG_MAX_BYTES,
  ERROR_LOG_QUEUE_CAPACITY,
  installHostErrorCapture,
  installRendererConsoleCapture,
  openErrorLog,
} from "./error-log.mjs";
import {
  writeVerificationRecords,
} from "../../../scripts/diagnostics/verification/verify-error-log.mjs";

// Core regression: log redaction, persistence, rotation and data/resource invariants.
// Trigger: error-log writer or shared safe-error contract changes.
// Fixtures: this file owns temporary roots/children; local-api owns the shared safe-error corpus.
// Minimum entry: node --test apps/desktop/electron/error-log.test.mjs
// Does not prove Electron capture in a real app or native installation.
const unsafeRecord = {
  level: "error",
  source: "renderer",
  operation: "account.login",
  code: "invalid_credentials",
  message: "password=hunter2",
  action: "Authorization: Bearer secret-token",
};
const safeErrorContract = JSON.parse(callbackFileSystem.readFileSync(
  new URL("../../../crates/local-api/tests/fixtures/safe-error-contract.json", import.meta.url),
  "utf8",
));
const persistedSafeError = {
  timestamp: "2026-08-21T00:00:00.000Z",
  ...safeErrorContract.expectedRendererRecord,
};

async function temporaryRoot(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-error-log-test-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

async function readRecords(file) {
  const contents = await readFile(file, "utf8");
  assert.equal(contents.endsWith("\n"), true);
  return contents.trimEnd().split("\n").map((line) => JSON.parse(line));
}

async function enqueueRecords(writer, records, batchSize = 128) {
  let batched = 0;
  for (const record of records) {
    assert.equal(writer.write(record), true);
    batched += 1;
    if (batched === batchSize) {
      await writer.flush();
      batched = 0;
    }
  }
}

test("collection cut excludes and defers errors written during the snapshot", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write({ ...persistedSafeError, operation: "before.cut" }), true);
  const cut = writer.beginCollectionCut();
  assert.equal(writer.write({ ...persistedSafeError, operation: "after.cut" }), true);

  const snapshot = await cut.snapshotForExport();
  assert.deepEqual(snapshot.records.map(({ operation }) => operation), ["before.cut"]);
  assert.equal(snapshot.writer.accepted, 1);
  await cut.release();
  const next = await writer.snapshotForExport();
  assert.deepEqual(next.records.map(({ operation }) => operation), ["before.cut", "after.cut"]);
  assert.equal(next.writer.accepted, 2);
  await writer.close();
});

async function holdLogLock(root) {
  const logs = path.join(root, "logs");
  const file = path.join(logs, "catalyst-errors.ndjson");
  await mkdir(logs, { recursive: true });
  await writeFile(file, "");
  return properLockfile.lock(file, {
    lockfilePath: `${file}.lock`,
    realpath: false,
    retries: 0,
    stale: 10_000,
  });
}

async function createHardLinkOrSkip(context, source, destination) {
  try {
    await link(source, destination);
    return true;
  } catch (error) {
    if (["EACCES", "EPERM", "ENOTSUP"].includes(error?.code)) {
      context.skip(`hard links unavailable: ${error.code}`);
      return false;
    }
    throw error;
  }
}

test("writes the exact allowlisted NDJSON schema with a host timestamp", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  writer.write({
    ...unsafeRecord,
    timestamp: "1999-01-01T00:00:00.000Z",
  });
  await writer.close();

  const [record] = await readRecords(writer.path);
  assert.deepEqual(Object.keys(record), [
    "timestamp",
    "level",
    "source",
    "operation",
    "code",
    "message",
    "action",
  ]);
  assert.match(record.timestamp, /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
  assert.notEqual(record.timestamp, "1999-01-01T00:00:00.000Z");
  assert.deepEqual({ ...record, timestamp: "<host>" }, {
    timestamp: "<host>",
    level: "error",
    source: "renderer",
    operation: "account.login",
    code: "invalid_credentials",
    message: "password=[REDACTED]",
    action: "Authorization: [REDACTED]",
  });
});

test("durably preserves safe future codes that begin with underscore", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write({
    level: "error",
    source: "runtime",
    operation: "runtime.request",
    code: "_future",
    message: "A future failure occurred.",
    diagnostic: { rawCode: "_future" },
  }), true);
  await writer.close();

  const [record] = await readRecords(writer.path);
  assert.equal(record.code, "_future");
  assert.equal(record.diagnostic.rawCode, "_future");
});

test("persists bounded status and retryability while rescrubbing nested runtime locations", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write({
    level: "error",
    source: "runtime",
    operation: "local-api.post",
    status: 503,
    code: "runtime_unavailable",
    message: "Runtime unavailable.",
    retryable: true,
    diagnostic: {
      rawMessage: "open /Users/Synthetic/private.txt",
      rawAction: "review https://private.example/account",
    },
  }), true);
  await writer.close();

  const [record] = await readRecords(writer.path);
  assert.equal(record.status, 503);
  assert.equal(record.retryable, true);
  assert.equal(record.message, "Runtime unavailable.");
  assert.equal(record.diagnostic.rawMessage, "open [PATH]");
  assert.equal(record.diagnostic.rawAction, "review [REDACTED]");
  assert.doesNotMatch(JSON.stringify(record), /Users\/Synthetic|private\.example/u);
});

test("persists the shared safe-error fixture without product or nested location drift", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write({
    ...safeErrorContract.expectedRendererRecord,
    diagnostic: {
      rawCode: safeErrorContract.remoteDiagnostic.code,
      rawMessage: safeErrorContract.remoteDiagnostic.message,
      rawAction: safeErrorContract.remoteDiagnostic.action,
    },
  }), true);
  await writer.close();
  const [record] = await readRecords(writer.path);
  const { timestamp: _timestamp, ...persisted } = record;
  assert.deepEqual(persisted, safeErrorContract.expectedRendererRecord);
  assert.doesNotMatch(JSON.stringify(record), /private\.example|\/Users\/Synthetic|C:\\Users\\Synthetic|file:\/\//u);
});

test("bounds persisted location expansion after Unicode-safe redaction", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write({
    level: "error",
    source: "runtime",
    operation: "local-api.post",
    code: "runtime_unavailable",
    message: "Runtime unavailable.",
    diagnostic: { rawMessage: `${'"/"'.repeat(680)}😀😀` },
  }), true);
  await writer.close();
  const [record] = await readRecords(writer.path);
  assert.equal(Array.from(record.diagnostic.rawMessage).length, 2_048);
  assert.doesNotMatch(record.diagnostic.rawMessage, /\//u);
});

test("durably preserves bounded negative Electron net error codes", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write({
    level: "error",
    source: "electron",
    operation: "preview.webview.load",
    code: "webview_load_failed",
    message: "The embedded preview could not be loaded.",
    diagnostic: { rawCode: "-102", rawMessage: "ERR_CONNECTION_REFUSED" },
  }), true);
  await writer.close();

  const [record] = await readRecords(writer.path);
  assert.equal(record.diagnostic.rawCode, "-102");
});

test("rejects invalid records and forbidden transport fields before writing", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  const invalidRecords = [
    { ...unsafeRecord, level: "info" },
    { ...unsafeRecord, source: "browser" },
    { ...unsafeRecord, operation: "../account.login" },
    { ...unsafeRecord, operation: "x".repeat(65) },
    { ...unsafeRecord, code: "not-safe!" },
    { ...unsafeRecord, code: "x".repeat(65) },
    { ...unsafeRecord, message: 42 },
    { ...unsafeRecord, body: "must-never-cross" },
    { ...unsafeRecord, headers: { authorization: "must-never-cross" } },
    { ...unsafeRecord, stack: "must-never-cross" },
    { ...unsafeRecord, metadata: { arbitrary: true } },
    { ...unsafeRecord, diagnostic: { rawCode: "HTTP-401" } },
    { ...unsafeRecord, diagnostic: { rawMessage: "safe", arbitrary: true } },
    Object.assign(new Date(), unsafeRecord),
    { ...unsafeRecord, diagnostic: new Date() },
  ];

  for (const record of invalidRecords) {
    assert.throws(() => writer.write(record), /invalid diagnostic record/iu);
  }
  await writer.close();

  const contents = await readFile(writer.path, "utf8");
  assert.equal(contents, "");
});

test("redacts the Rust secret corpus after terminal controls and bounds Unicode by characters", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  writer.write({
    level: "warn",
    source: "local-core",
    operation: "runtime.request",
    code: "UPSTREAM_FAILURE",
    message: [
      "pass\u001b[31mword=hunter2",
      "passphrase: colon-secret",
      "api_key=query-secret&next=safe",
      "{\"access_token\": \"json-secret\"}",
      "Bearer bearer-secret",
      "already sanitized Bearer [REDACTED]",
      `值${"🙂".repeat(2_100)}`,
    ].join(" "),
    action: "Cookie: first=cookie-secret; second=another-secret\r\nretry",
    diagnostic: {
      rawCode: "AUTHORIZATION_DENIED",
      rawMessage: "Authorization: Basic basic-credential",
      rawAction: "Set-Cookie: session=session-secret; token=token-secret",
    },
  });
  await writer.close();

  const [record] = await readRecords(writer.path);
  const serialized = JSON.stringify(record);
  for (const secret of [
    "hunter2",
    "colon-secret",
    "query-secret",
    "json-secret",
    "bearer-secret",
    "cookie-secret",
    "another-secret",
    "basic-credential",
    "session-secret",
    "token-secret",
  ]) {
    assert.doesNotMatch(serialized, new RegExp(secret, "u"));
  }
  assert.doesNotMatch(serialized, /[\u0000-\u001f\u007f]/u);
  assert.doesNotMatch(serialized, /\[REDACTED\]\]/u);
  assert.match(serialized, /\[REDACTED\]/u);
  assert.ok(Array.from(record.message).length <= 2_048);
  assert.deepEqual(Object.keys(record.diagnostic), ["rawCode", "rawMessage", "rawAction"]);
});

test("redacts keys and bearer markers split by unsafe line controls", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  writer.write({
    level: "error",
    source: "electron",
    operation: "electron.controls",
    code: "unsafe_controls",
    message: "pass\nword=line-secret Be\rarer line-bearer",
    action: "Author\nization: Basic line-authorization",
    diagnostic: {
      rawMessage: "Co\r\nokie: first=line-cookie",
      rawAction: "to\nken=line-token",
    },
  });
  await writer.close();

  const written = await readFile(writer.path, "utf8");
  assert.doesNotMatch(
    written,
    /line-secret|line-bearer|line-authorization|line-cookie|line-token/u,
  );
  assert.doesNotMatch(written, /[\r\n].+[\r\n]/u);
  assert.match(written, /\[REDACTED\]/u);
});

test("redacts secrets across every ECMA-48 family and Unicode default-ignorables", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  const probes = [
    ["CSI-ESC", "pass\u001b[31mword=csi-esc-secret"],
    ["OSC-BEL", "to\u001b]0;hidden\u0007ken=osc-bel-secret"],
    ["OSC-ST", "sec\u001b]0;hidden\u001b\\ret=osc-st-secret"],
    ["DCS", "pass\u001bPignored\u001b\\phrase=dcs-secret"],
    ["SOS", "api\u001bXignored\u001b\\_key=sos-secret"],
    ["PM", "refresh\u001b^ignored\u001b\\_token=pm-secret"],
    ["APC", "access\u001b_ignored\u001b\\_token=apc-secret"],
    ["CSI-C1", "pass\u009b31mword=c1-csi-secret"],
    ["OSC-C1", "to\u009dignored\u009cken=c1-osc-secret"],
    ["DCS-C1", "sec\u0090ignored\u009cret=c1-dcs-secret"],
    ["C0", "pass\u0001word=c0-secret"],
    ["C1", "pass\u0085word=c1-secret"],
    ["ZWSP", "pass\u200bword=zwsp-secret"],
    ["ZWNJ", "api\u200c_key=zwnj-secret"],
    ["split Bearer", "Be\u200barer bearer-whole-secret with-a-tail"],
    ["split Cookie", "Co\u001b[1mokie: cookie-one=split-cookie-secret; cookie-two=duplicate-secret"],
    ["header control payload", "Authorization: hidden-head\u001b]title\npayload\u0007hidden-tail"],
    ["bearer control payload", "Bearer hidden-bearer\u001bPcontrol\npayload\u001b\\hidden-bearer-tail"],
    ["marker prefix", "password=[REDACTED]marker-prefix-secret"],
    ["Bearer tab", "Bearer\ttab-separated-secret"],
  ];

  for (const [label, message] of probes) {
    assert.equal(writer.write({
      level: "error",
      source: "electron",
      operation: "electron.redactionProbe",
      code: label.replaceAll(/[^A-Za-z0-9_]/gu, "_"),
      message,
    }), true);
  }
  await writer.close();

  const written = await readFile(writer.path, "utf8");
  for (const secret of [
    "csi-esc-secret", "osc-bel-secret", "osc-st-secret", "dcs-secret", "sos-secret",
    "pm-secret", "apc-secret", "c1-csi-secret", "c1-osc-secret", "c1-dcs-secret",
    "c0-secret", "c1-secret", "zwsp-secret", "zwnj-secret", "bearer-whole-secret",
    "with-a-tail", "split-cookie-secret", "duplicate-secret",
    "hidden-head", "hidden-tail", "hidden-bearer", "hidden-bearer-tail",
    "marker-prefix-secret", "tab-separated-secret",
  ]) {
    assert.doesNotMatch(written, new RegExp(secret, "u"));
  }
  assert.doesNotMatch(written, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200c]/u);
});

test("redacts balanced, incomplete, parenthesized, header, and duplicate sensitive values", async (context) => {
  const root = await temporaryRoot(context);
  const first = openErrorLog(root);
  first.write({
    level: "error",
    source: "local-core",
    operation: "core.valueForms",
    code: "sensitive_value_forms",
    message: [
      '"password": "json-quoted-secret"',
      "token='single-quoted-secret'",
      "secret=(parenthesized-secret with spaces)",
      "session=('parenthesized-close)inside-secret' parenthesized-tail-secret)",
      "api_key:(unbalanced-parent-secret with suffix",
    ].join(" | "),
    action: "Authorization: Basic whole-authorization-secret with spaces",
    diagnostic: {
      rawMessage: 'refresh_token="unterminated-quoted-secret with suffix',
      rawAction: "Set-Cookie: session=set-cookie-secret; token=second-cookie-secret",
    },
  });
  await first.close();

  const [sanitized] = await readRecords(first.path);
  const second = openErrorLog(root);
  second.write({ ...sanitized, code: "duplicate_redaction" });
  await second.close();

  const records = await readRecords(first.path);
  const written = JSON.stringify(records);
  for (const secret of [
    "json-quoted-secret", "single-quoted-secret", "parenthesized-secret",
    "inside-secret", "parenthesized-tail-secret",
    "unbalanced-parent-secret", "whole-authorization-secret", "unterminated-quoted-secret",
    "set-cookie-secret", "second-cookie-secret",
  ]) {
    assert.doesNotMatch(written, new RegExp(secret, "u"));
  }
  assert.doesNotMatch(written, /\[REDACTED\]\]/u);
  assert.equal((written.match(/\[REDACTED\]/gu) ?? []).length > 0, true);
  assert.deepEqual(
    { message: records[1].message, action: records[1].action, diagnostic: records[1].diagnostic },
    { message: records[0].message, action: records[0].action, diagnostic: records[0].diagnostic },
  );
});

test("redacts an assigned Bearer prefix and credential as one scalar", async (context) => {
  const root = await temporaryRoot(context);
  const first = openErrorLog(root);
  first.write({
    level: "error",
    source: "renderer",
    operation: "renderer.assignedBearer",
    code: "assigned_bearer",
    message: [
      "token=Bearer visible-bearer-secret",
      "access_token:Bearer\ttab-bearer-secret",
      'token=Bearer "quoted-bearer-secret"',
      "access_token=Bearer\u200b(parenthesized-bearer-secret)",
      "authorization=Bearer\u200bignored-bearer-secret",
    ].join(", "),
  });
  await first.close();
  const [sanitized] = await readRecords(first.path);

  const second = openErrorLog(root);
  second.write({ ...sanitized, code: "assigned_bearer_duplicate" });
  await second.close();
  const records = await readRecords(first.path);
  const written = JSON.stringify(records);
  assert.doesNotMatch(
    written,
    /visible-bearer-secret|tab-bearer-secret|ignored-bearer-secret|quoted-bearer-secret|parenthesized-bearer-secret/u,
  );
  assert.deepEqual(records[1].message, records[0].message);
});

test("rotates at four MiB, retains exactly one prior generation, and redacts both", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  const largeUnsafeRecord = {
    ...unsafeRecord,
    message: `pass\u001bPignored\u001b\\word=rotated-control-secret, password=[REDACTED]rotated-marker-secret ${"m".repeat(2_048)}`,
    action: `Co\u200bokie: first=rotated-cookie-secret; second=duplicate-cookie-secret ${"a".repeat(2_048)}`,
    diagnostic: {
      rawMessage: "Bearer\trotated-tab-bearer-secret",
    },
  };
  await enqueueRecords(writer, Array.from({ length: 2_200 }, () => largeUnsafeRecord));
  await writer.close();

  const previousPath = `${writer.path}.1`;
  const [current, previous, names] = await Promise.all([
    readFile(writer.path),
    readFile(previousPath),
    readdir(path.dirname(writer.path)),
  ]);
  assert.ok(current.length > 0 && current.length <= ERROR_LOG_MAX_BYTES);
  assert.ok(previous.length > 0 && previous.length <= ERROR_LOG_MAX_BYTES);
  assert.deepEqual(
    names.filter((name) => name.startsWith("catalyst-errors.ndjson")).sort(),
    ["catalyst-errors.ndjson", "catalyst-errors.ndjson.1"],
  );
  for (const contents of [current.toString("utf8"), previous.toString("utf8")]) {
    assert.doesNotMatch(
      contents,
      /rotated-control-secret|rotated-marker-secret|rotated-cookie-secret|duplicate-cookie-secret|rotated-tab-bearer-secret/u,
    );
    assert.match(contents, /\[REDACTED\]/u);
    for (const line of contents.trimEnd().split("\n")) assert.doesNotThrow(() => JSON.parse(line));
  }
});

test("serializes accepted writes into complete NDJSON records", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  await enqueueRecords(writer, Array.from({ length: 500 }, (_, index) => ({
      level: index % 2 === 0 ? "error" : "warn",
      source: "native",
      operation: "native.concurrent",
      code: `write_${index}`,
      message: `record ${index}`,
    })));
  await writer.close();

  const records = await readRecords(writer.path);
  assert.equal(records.length, 500);
  assert.equal(new Set(records.map((record) => record.code)).size, 500);
});

test("flush and close report accepted, persisted, dropped, and rejected counts", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write(unsafeRecord), true);
  assert.deepEqual(await writer.flush(), {
    accepted: 1,
    persisted: 1,
    dropped: 0,
    rejected: 0,
  });
  assert.deepEqual(await writer.close(), {
    accepted: 1,
    persisted: 1,
    dropped: 0,
    rejected: 0,
  });
});

test("exports only revalidated records with current-process writer loss", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write(unsafeRecord), true);
  const first = await writer.snapshotForExport();
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.recordSchemaVersion, 2);
  assert.equal(first.records.length, 1);
  assert.doesNotMatch(JSON.stringify(first.records), /hunter2|secret-token/u);
  assert.deepEqual(first.writer, {
    accepted: 1,
    forwarded: null,
    persisted: 1,
    dropped: 0,
    rejected: 0,
    completeness: "exact",
  });

  await writeFile(writer.path, "not-json\n", { flag: "a" });
  const second = await writer.snapshotForExport();
  assert.equal(second.records.length, 1);
  assert.equal(second.corruptRecordCount, 1);
  assert.equal(second.truncated, true);
  await writer.close();
});

test("counts schema-invalid export records without truncating later valid evidence", async (context) => {
  const root = await temporaryRoot(context);
  const writer = openErrorLog(root);
  assert.equal(writer.write(unsafeRecord), true);
  await writer.flush();
  const [persisted] = await readRecords(writer.path);
  await writeFile(writer.path, [
    JSON.stringify({ ...persisted, privatePayload: "must-not-export" }),
    JSON.stringify({ ...persisted, code: "later_valid_failure" }),
    "",
  ].join("\n"), { flag: "a" });

  const snapshot = await writer.snapshotForExport();

  assert.equal(snapshot.records.length, 2);
  assert.equal(snapshot.records.at(-1).code, "later_valid_failure");
  assert.equal(snapshot.corruptRecordCount, 1);
  assert.equal(snapshot.truncated, false);
  assert.doesNotMatch(JSON.stringify(snapshot), /must-not-export/u);
  await writer.close();
});

test("reports current-session current and previous generation loss", async (context) => {
  for (const generation of ["current", "previous"]) {
    const root = await temporaryRoot(context);
    const logs = path.join(root, "logs");
    if (generation === "previous") {
      await mkdir(logs, { recursive: true });
      const line = `${JSON.stringify(persistedSafeError)}\n`;
      await writeFile(path.join(logs, "catalyst-errors.ndjson"), line);
      await writeFile(path.join(logs, "catalyst-errors.ndjson.1"), line);
    }
    const writer = openErrorLog(root);
    if (generation === "current") {
      assert.equal(writer.write(safeErrorContract.expectedRendererRecord), true);
      await writer.flush();
      await unlink(writer.path);
    } else {
      await writer.flush();
      await unlink(`${writer.path}.1`);
    }
    const snapshot = await writer.snapshotForExport();
    assert.deepEqual(snapshot.missingGenerations, [generation]);
    await writer.close();
  }
});

test("retains previous-generation loss after rotation durability failure", async (context) => {
  const root = await temporaryRoot(context);
  const file = path.join(root, "logs", "catalyst-errors.ndjson");
  const previous = `${file}.1`;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.alloc(ERROR_LOG_MAX_BYTES - 64, 0x63));
  let armed = false;
  const fileSystem = {
    lstat,
    mkdir,
    async open(...arguments_) {
      const handle = await openFile(...arguments_);
      if (!armed) return handle;
      return {
        close: (...inner) => handle.close(...inner),
        datasync: async () => { throw new Error("injected datasync failure"); },
        readFile: (...inner) => handle.readFile(...inner),
        stat: (...inner) => handle.stat(...inner),
        truncate: (...inner) => handle.truncate(...inner),
        write: (...inner) => handle.write(...inner),
      };
    },
    realpath,
    rename,
    stat,
    unlink,
  };
  const writer = openErrorLog(root, { fileSystem });
  await writer.flush();
  armed = true;
  assert.equal(writer.write(unsafeRecord), true);
  assert.deepEqual(await writer.close(), {
    accepted: 1,
    persisted: 0,
    dropped: 1,
    rejected: 0,
  });
  armed = false;
  await unlink(previous);
  const snapshot = await writer.snapshotForExport();
  assert.deepEqual(snapshot.missingGenerations, ["previous"]);
});

test("coordinates two writers through rotation without mutating or losing a generation", async (context) => {
  const root = await temporaryRoot(context);
  const first = openErrorLog(root);
  const second = openErrorLog(root);
  const writes = 2_200;
  for (let index = 0; index < writes; index += 1) {
    const writer = index % 2 === 0 ? first : second;
    assert.equal(writer.write({
      level: "error",
      source: "renderer",
      operation: "renderer.concurrent",
      code: `write_${index}`,
      message: `password=hunter2 ${"x".repeat(2_048)}`,
    }), true);
    if (index % 128 === 127) await Promise.all([first.flush(), second.flush()]);
  }
  await Promise.all([first.close(), second.close()]);

  const files = await Promise.all([readFile(first.path, "utf8"), readFile(`${first.path}.1`, "utf8")]);
  const records = files.flatMap((contents) => contents.trimEnd().split("\n").map((line) => JSON.parse(line)));
  assert.equal(records.length, writes);
  assert.equal(new Set(records.map((record) => record.code)).size, writes);
  assert.doesNotMatch(files.join(""), /hunter2/u);
  assert.ok((await stat(first.path)).size <= ERROR_LOG_MAX_BYTES);
  assert.ok((await stat(`${first.path}.1`)).size <= ERROR_LOG_MAX_BYTES);
});

test("coordinates two genuine child processes through one rotation", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-error-log-test-"));
  const perChild = 1_050;
  const first = startLogChild(context, ["write", root, "first", String(perChild)]);
  const second = startLogChild(context, ["write", root, "second", String(perChild)]);
  // Node runs after hooks in registration order: reap children before deleting their root.
  context.after(() => rm(root, { force: true, recursive: true }));
  assert.deepEqual(await first.firstMessage, { status: "ready" });
  assert.deepEqual(await second.firstMessage, { status: "ready" });
  first.child.send({ start: true });
  second.child.send({ start: true });

  const exits = await Promise.all([first.exited, second.exited]);
  assert.deepEqual(exits.map(({ code }) => code), [0, 0], JSON.stringify(exits));
  const file = path.join(root, "logs", "catalyst-errors.ndjson");
  const files = await Promise.all([readFile(file, "utf8"), readFile(`${file}.1`, "utf8")]);
  const records = files.flatMap((contents) => contents.trimEnd().split("\n").map((line) => JSON.parse(line)));
  assert.equal(records.length, perChild * 2);
  assert.equal(new Set(records.map(({ code }) => code)).size, perChild * 2);
  assert.doesNotMatch(files.join(""), /first-child-secret|second-child-secret/u);
  assert.ok((await stat(file)).size <= ERROR_LOG_MAX_BYTES);
  assert.ok((await stat(`${file}.1`)).size <= ERROR_LOG_MAX_BYTES);
});

test("reclaims a stale lock left by a terminated child process", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-error-log-test-"));
  const child = startLogChild(context, ["stale-lock", root]);
  context.after(() => rm(root, { force: true, recursive: true }));
  assert.deepEqual(await child.firstMessage, { status: "lock-acquired" });
  const lock = path.join(root, "logs", "catalyst-errors.ndjson.lock");
  const [ownerMarker] = await readdir(lock);
  assert.equal(ownerMarker.startsWith(".catalyst-owner-"), true);
  assert.equal(child.child.kill("SIGKILL"), true);
  const exit = await child.exited;
  assert.notEqual(exit.code, 0, exit.stderr);
  const stale = new Date(Date.now() - 30_000);
  await utimes(lock, stale, stale);
  await utimes(path.join(lock, ownerMarker), stale, stale);

  const writer = openErrorLog(root);
  assert.equal(writer.write(unsafeRecord), true);
  await writer.close();
  assert.equal((await readRecords(writer.path)).length, 1);
  await assert.rejects(access(`${writer.path}.lock`));
});

test("discards a pre-existing oversized generation instead of preserving it as dot-one", async (context) => {
  const root = await temporaryRoot(context);
  const logs = path.join(root, "logs");
  const file = path.join(logs, "catalyst-errors.ndjson");
  await mkdir(logs, { recursive: true });
  await writeFile(file, Buffer.alloc(ERROR_LOG_MAX_BYTES + 1_024, 0x78));

  const writer = openErrorLog(root);
  await writer.close();

  assert.ok((await stat(file)).size <= ERROR_LOG_MAX_BYTES);
  await access(`${file}.1`).then(
    async () => assert.ok((await stat(`${file}.1`)).size <= ERROR_LOG_MAX_BYTES),
    () => undefined,
  );
});

test("fails closed on a hardlinked current generation at the startup cap", async (context) => {
  const root = await temporaryRoot(context);
  const outside = await temporaryRoot(context);
  const logs = path.join(root, "logs");
  const file = path.join(logs, "catalyst-errors.ndjson");
  const external = path.join(outside, "external-current.ndjson");
  await mkdir(logs, { recursive: true });
  await writeFile(external, Buffer.alloc(ERROR_LOG_MAX_BYTES, 0x68));
  if (!await createHardLinkOrSkip(context, external, file)) return;

  const writer = openErrorLog(root);
  const result = await writer.close();
  const [externalInfo, currentInfo] = await Promise.all([lstat(external), lstat(file)]);
  assert.equal(currentInfo.ino, externalInfo.ino);
  assert.equal((await stat(external)).size, ERROR_LOG_MAX_BYTES);
  assert.equal(result.persisted, 0);
  await assert.rejects(access(`${file}.1`));
});

test("fails closed before rotating over a hardlinked prior generation", async (context) => {
  const root = await temporaryRoot(context);
  const outside = await temporaryRoot(context);
  const logs = path.join(root, "logs");
  const file = path.join(logs, "catalyst-errors.ndjson");
  const previous = `${file}.1`;
  const external = path.join(outside, "external-previous.ndjson");
  await mkdir(logs, { recursive: true });
  await writeFile(file, Buffer.alloc(ERROR_LOG_MAX_BYTES - 64, 0x63));
  await writeFile(external, "external-generation");
  if (!await createHardLinkOrSkip(context, external, previous)) return;

  const writer = openErrorLog(root);
  assert.equal(writer.write(unsafeRecord), true);
  const result = await writer.close();
  const [externalInfo, previousInfo] = await Promise.all([lstat(external), lstat(previous)]);
  assert.equal(previousInfo.ino, externalInfo.ino);
  assert.equal(await readFile(external, "utf8"), "external-generation");
  assert.equal((await stat(file)).size, ERROR_LOG_MAX_BYTES - 64);
  assert.deepEqual(result, { accepted: 1, persisted: 0, dropped: 1, rejected: 0 });
});

test("a compromised old owner cannot unlink or rename either generation", async (context) => {
  const root = await temporaryRoot(context);
  const logs = path.join(root, "logs");
  const file = path.join(logs, "catalyst-errors.ndjson");
  const previous = `${file}.1`;
  await mkdir(logs, { recursive: true });
  await writeFile(file, Buffer.alloc(ERROR_LOG_MAX_BYTES - 64, 0x63));
  await writeFile(previous, "prior-generation");
  const canonicalLogs = await realpath(logs);
  const canonicalFile = path.join(canonicalLogs, path.basename(file));

  let armCompromise = false;
  let compromise = () => undefined;
  const destructive = [];
  const fileSystem = {
    lstat,
    mkdir,
    open: openFile,
    readFile,
    realpath,
    async rename(...arguments_) {
      destructive.push("rename");
      return rename(...arguments_);
    },
    async stat(candidate) {
      const result = await stat(candidate);
      if (armCompromise && candidate === canonicalFile) {
        armCompromise = false;
        compromise(new Error("injected ownership loss"));
      }
      return result;
    },
    async unlink(...arguments_) {
      destructive.push("unlink");
      return unlink(...arguments_);
    },
  };
  const lockfile = {
    async lock(_file, options) {
      compromise = options.onCompromised;
      return async () => undefined;
    },
  };
  const writer = openErrorLog(root, { fileSystem, lockfile });
  await writer.flush();
  armCompromise = true;
  assert.equal(writer.write(unsafeRecord), true);
  const result = await writer.close();

  assert.deepEqual(destructive, []);
  assert.equal((await stat(file)).size, ERROR_LOG_MAX_BYTES - 64);
  assert.equal(await readFile(previous, "utf8"), "prior-generation");
  assert.deepEqual(result, { accepted: 1, persisted: 0, dropped: 1, rejected: 0 });
});

test("binds the lock and mutations to the pre-lock canonical directory identity", async (context) => {
  const root = await temporaryRoot(context);
  const firstCanonical = await temporaryRoot(context);
  const secondCanonical = await temporaryRoot(context);
  const logicalLogs = path.join(root, "logs");
  await Promise.all([
    mkdir(path.join(firstCanonical, "logs"), { recursive: true }),
    mkdir(path.join(secondCanonical, "logs"), { recursive: true }),
  ]);
  let useSecond = false;
  let lockHeld = false;
  let mkdirWhileLocked = 0;
  const opened = [];
  const lockTargets = [];
  const fileSystem = {
    lstat,
    async mkdir(...arguments_) {
      if (lockHeld) mkdirWhileLocked += 1;
      return mkdir(...arguments_);
    },
    async open(...arguments_) {
      opened.push(arguments_[0]);
      return openFile(...arguments_);
    },
    async realpath(candidate) {
      if (candidate === root) return useSecond ? secondCanonical : firstCanonical;
      if (candidate === logicalLogs) {
        return path.join(useSecond ? secondCanonical : firstCanonical, "logs");
      }
      return realpath(candidate);
    },
    rename,
    stat,
    unlink,
  };
  const lockfile = {
    async lock(candidate) {
      lockTargets.push(candidate);
      useSecond = !useSecond;
      lockHeld = true;
      return async () => { lockHeld = false; };
    },
  };
  const writer = openErrorLog(root, { fileSystem, lockfile });
  assert.equal(writer.write(unsafeRecord), true);
  assert.deepEqual(await writer.close(), {
    accepted: 1,
    persisted: 0,
    dropped: 1,
    rejected: 0,
  });
  assert.deepEqual(opened, []);
  assert.equal(mkdirWhileLocked, 0);
  assert.equal(lockTargets.length, 2);
  assert.equal(lockTargets[0].startsWith(
    `${path.join(firstCanonical, "logs", "catalyst-errors.ndjson")}::`,
  ), true);
  assert.equal(lockTargets[1].startsWith(
    `${path.join(secondCanonical, "logs", "catalyst-errors.ndjson")}::`,
  ), true);
});

test("an old real lock owner cannot remove a replacement directory owner's lock", async (context) => {
  const root = await temporaryRoot(context);
  const logs = path.join(root, "logs");
  const displacedLogs = `${logs}.displaced`;
  const file = path.join(logs, "catalyst-errors.ndjson");
  const replacementLock = `${file}.lock`;
  let replaced = false;
  const lockfile = {
    async lock(candidate, options) {
      const release = await properLockfile.lock(candidate, options);
      if (!replaced) {
        replaced = true;
        await rename(logs, displacedLogs);
        await mkdir(logs);
        await mkdir(replacementLock);
      }
      return release;
    },
  };

  const writer = openErrorLog(root, { lockfile });
  await writer.flush();
  await assert.doesNotReject(access(replacementLock));
  await writer.close();
});

test("a successor lock survives ancestor replacement inside old-owner rmdir", async (context) => {
  const root = await temporaryRoot(context);
  const logs = path.join(root, "logs");
  const displacedLogs = `${logs}.displaced`;
  const file = path.join(logs, "catalyst-errors.ndjson");
  const replacementLock = `${file}.lock`;
  const successorMarker = path.join(replacementLock, ".catalyst-owner-successor");
  await mkdir(logs, { recursive: true });
  const canonicalLogs = await realpath(logs);
  const canonicalReplacementLock = `${path.join(canonicalLogs, path.basename(file))}.lock`;
  const originalRmdir = callbackFileSystem.rmdir.bind(callbackFileSystem);
  let swapped = false;
  mock.method(callbackFileSystem, "rmdir", (candidate, callback) => {
    if (swapped || path.resolve(candidate) !== path.resolve(canonicalReplacementLock)) {
      return originalRmdir(candidate, callback);
    }
    swapped = true;
    void (async () => {
      await rename(logs, displacedLogs);
      await mkdir(logs);
      await mkdir(replacementLock);
      await writeFile(successorMarker, "successor");
      originalRmdir(candidate, callback);
    })().catch(callback);
  });

  const writer = openErrorLog(root);
  await writer.flush();
  assert.equal(swapped, true);
  await assert.doesNotReject(access(successorMarker));
  await writer.close();
});

test("lock acquisition rejects a replacement directory that receives the first owner's marker", async (context) => {
  const root = await temporaryRoot(context);
  const logs = path.join(root, "logs");
  const displacedLogs = `${logs}.displaced`;
  const file = path.join(logs, "catalyst-errors.ndjson");
  const lock = `${file}.lock`;
  await mkdir(logs, { recursive: true });
  const canonicalLogs = await realpath(logs);
  const canonicalLock = `${path.join(canonicalLogs, path.basename(file))}.lock`;
  const originalWriteFile = callbackFileSystem.writeFile.bind(callbackFileSystem);
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  let signalSecondHeld;
  const secondHeld = new Promise((resolve) => { signalSecondHeld = resolve; });
  let secondWriter = null;
  let successorMarker = null;
  let swapped = false;
  let firstAcquired = false;
  mock.method(callbackFileSystem, "writeFile", (candidate, data, options, callback) => {
    if (swapped || path.dirname(candidate) !== canonicalLock) {
      return originalWriteFile(candidate, data, options, callback);
    }
    swapped = true;
    void (async () => {
      await rename(logs, displacedLogs);
      await mkdir(logs);
      const secondFileSystem = {
        lstat,
        mkdir,
        async open(...arguments_) {
          signalSecondHeld();
          await secondGate;
          return openFile(...arguments_);
        },
        realpath,
        rename,
        stat,
        unlink,
      };
      secondWriter = openErrorLog(root, { fileSystem: secondFileSystem });
      await secondHeld;
      const [successorName] = await readdir(lock);
      successorMarker = path.join(lock, successorName);
      originalWriteFile(candidate, data, options, callback);
    })().catch(callback);
  });
  const lockfile = {
    async lock(candidate, options) {
      const release = await properLockfile.lock(candidate, options);
      firstAcquired = true;
      return release;
    },
  };

  const writer = openErrorLog(root, { lockfile });
  await writer.flush();
  assert.equal(swapped, true);
  assert.equal(firstAcquired, false);
  assert.notEqual(successorMarker, null);
  assert.deepEqual(await readdir(lock), [path.basename(successorMarker)]);
  await assert.rejects(access(file));
  releaseSecond();
  await Promise.all([writer.close(), secondWriter.close()]);
});

test("rejects a different valid generation installed after rotation rename", async (context) => {
  const root = await temporaryRoot(context);
  const logs = path.join(root, "logs");
  const file = path.join(logs, "catalyst-errors.ndjson");
  const previous = `${file}.1`;
  const displaced = `${previous}.displaced`;
  await mkdir(logs, { recursive: true });
  await writeFile(file, Buffer.alloc(ERROR_LOG_MAX_BYTES - 64, 0x63));
  const canonicalLogs = await realpath(logs);
  const canonicalFile = path.join(canonicalLogs, path.basename(file));
  const canonicalPrevious = `${canonicalFile}.1`;
  const intendedIdentity = await stat(file);
  let armed = false;
  const fileSystem = {
    lstat,
    mkdir,
    open: openFile,
    realpath,
    async rename(source, destination) {
      await rename(source, destination);
      if (armed && source === canonicalFile && destination === canonicalPrevious) {
        armed = false;
        await rename(previous, displaced);
        await writeFile(previous, "replacement-generation");
      }
    },
    stat,
    unlink,
  };
  const writer = openErrorLog(root, { fileSystem });
  await writer.flush();
  armed = true;
  assert.equal(writer.write(unsafeRecord), true);
  assert.deepEqual(await writer.close(), {
    accepted: 1,
    persisted: 0,
    dropped: 1,
    rejected: 0,
  });
  const displacedIdentity = await stat(displaced);
  assert.equal(displacedIdentity.dev, intendedIdentity.dev);
  assert.equal(displacedIdentity.ino, intendedIdentity.ino);
  assert.equal(await readFile(previous, "utf8"), "replacement-generation");
});

test("does not report persistence when datasync or descriptor close fails", async (context) => {
  for (const failure of ["datasync", "close"]) {
    const root = await temporaryRoot(context);
    let armed = false;
    const fileSystem = {
      lstat,
      mkdir,
      async open(...arguments_) {
        const handle = await openFile(...arguments_);
        if (!armed) return handle;
        return {
          close: async () => {
            await handle.close();
            if (failure === "close") throw new Error("injected close failure");
          },
          datasync: async () => {
            if (failure === "datasync") throw new Error("injected datasync failure");
            await handle.datasync();
          },
          stat: (...inner) => handle.stat(...inner),
          truncate: (...inner) => handle.truncate(...inner),
          write: (...inner) => handle.write(...inner),
        };
      },
      realpath,
      rename,
      stat,
      unlink,
    };
    const writer = openErrorLog(root, { fileSystem });
    await writer.flush();
    armed = true;
    assert.equal(writer.write({ ...unsafeRecord, code: `${failure}_failure` }), true);
    assert.deepEqual(await writer.close(), {
      accepted: 1,
      persisted: 0,
      dropped: 1,
      rejected: 0,
    });
  }
});

test("does not sync or count a replacement inode after the append descriptor closes", async (context) => {
  const root = await temporaryRoot(context);
  const file = path.join(root, "logs", "catalyst-errors.ndjson");
  const displaced = `${file}.displaced`;
  let armed = false;
  let replaced = false;
  const fileSystem = {
    lstat,
    mkdir,
    async open(...arguments_) {
      const handle = await openFile(...arguments_);
      if (!armed) return handle;
      return {
        async close() {
          await handle.close();
          if (!replaced) {
            replaced = true;
            await rename(file, displaced);
            await writeFile(file, '{"replacement":true}\n');
          }
        },
        datasync: (...inner) => handle.datasync(...inner),
        stat: (...inner) => handle.stat(...inner),
        truncate: (...inner) => handle.truncate(...inner),
        write: (...inner) => handle.write(...inner),
      };
    },
    realpath,
    rename,
    stat,
    unlink,
  };
  const writer = openErrorLog(root, { fileSystem });
  await writer.flush();
  armed = true;
  assert.equal(writer.write({ ...unsafeRecord, code: "replaced_after_append" }), true);
  assert.deepEqual(await writer.close(), {
    accepted: 1,
    persisted: 0,
    dropped: 1,
    rejected: 0,
  });
  assert.doesNotMatch(await readFile(file, "utf8"), /replaced_after_append/u);
  assert.match(await readFile(displaced, "utf8"), /replaced_after_append/u);
});

test("write only enqueues while persistence is waiting on a live lock", async (context) => {
  const root = await temporaryRoot(context);
  const release = await holdLogLock(root);
  const writer = openErrorLog(root);

  const started = performance.now();
  assert.equal(writer.write(unsafeRecord), true);
  assert.ok(performance.now() - started < 50);

  let closed = false;
  const closePromise = writer.close().then(() => { closed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  await release();
  await closePromise;
  assert.equal((await readRecords(writer.path)).length, 1);
});

test("bounds the queue, drops excess records, and close drains every accepted record", async (context) => {
  const root = await temporaryRoot(context);
  const release = await holdLogLock(root);
  const writer = openErrorLog(root);
  assert.equal(writer.hasCapacity(), true);
  const results = Array.from({ length: ERROR_LOG_QUEUE_CAPACITY + 3 }, (_, index) => writer.write({
    ...unsafeRecord,
    code: `queue_${index}`,
  }));
  assert.deepEqual(results.slice(0, ERROR_LOG_QUEUE_CAPACITY), Array(ERROR_LOG_QUEUE_CAPACITY).fill(true));
  assert.deepEqual(results.slice(ERROR_LOG_QUEUE_CAPACITY), [false, false, false]);
  assert.equal(writer.hasCapacity(), false);
  let expensiveReads = 0;
  assert.equal(writer.write({
    level: "error",
    source: "renderer",
    operation: "renderer.queueFull",
    code: "queue_full",
    get message() {
      expensiveReads += 1;
      throw new Error("queue-full normalization should not run");
    },
  }), false);
  assert.equal(expensiveReads, 0);

  const closePromise = writer.close();
  await release();
  await closePromise;
  const records = await readRecords(writer.path);
  assert.equal(records.length, ERROR_LOG_QUEUE_CAPACITY);
  assert.equal(new Set(records.map(({ code }) => code)).size, ERROR_LOG_QUEUE_CAPACITY);
});

test("persistent lock contention costs at most one bounded drain retry window", async (context) => {
  const root = await temporaryRoot(context);
  const release = await holdLogLock(root);
  const writer = openErrorLog(root);
  assert.equal(writer.write(unsafeRecord), true);

  let timeout;
  const result = await Promise.race([
    writer.close(),
    new Promise((resolve) => { timeout = setTimeout(() => resolve("timeout"), 4_000); }),
  ]);
  clearTimeout(timeout);
  assert.deepEqual(result, {
    accepted: 1,
    persisted: 0,
    dropped: 1,
    rejected: 0,
  });
  await release();
});

test("tolerates directory and append failures without recursive error reporting", async (context) => {
  const root = await temporaryRoot(context);
  const fileInsteadOfRoot = path.join(root, "not-a-directory");
  await writeFile(fileInsteadOfRoot, "occupied");
  const writer = openErrorLog(fileInsteadOfRoot);

  assert.doesNotThrow(() => writer.write(unsafeRecord));
  await assert.doesNotReject(writer.close());
  await assert.doesNotReject(writer.close());
  assert.doesNotThrow(() => writer.write(unsafeRecord));
});

test("refuses relative roots and never follows a logs junction outside the data root", async (context) => {
  assert.throws(() => openErrorLog("relative-data-root"), /absolute/iu);

  const root = await temporaryRoot(context);
  const outside = await temporaryRoot(context);
  await symlink(outside, path.join(root, "logs"), process.platform === "win32" ? "junction" : "dir");
  const writer = openErrorLog(root);
  assert.doesNotThrow(() => writer.write(unsafeRecord));
  await writer.close();
  await assert.rejects(access(path.join(outside, "catalyst-errors.ndjson")));
});

test("mirrors sanitized records in development without exposing the original secret", async (context) => {
  const root = await temporaryRoot(context);
  const consoleError = mock.method(console, "error", () => undefined);
  const writer = openErrorLog(root, { development: true });
  writer.write(unsafeRecord);
  await writer.close();

  assert.equal(consoleError.mock.callCount(), 1);
  const mirrored = consoleError.mock.calls[0].arguments.join(" ");
  assert.doesNotMatch(mirrored, /hunter2|secret-token/u);
  assert.match(mirrored, /\[REDACTED\]/u);
});

test("keeps Electron alive when detached process output pipes emit EPIPE", () => {
  assert.equal(typeof errorLogModule.installProcessOutputErrorGuards, "function");
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const processTarget = { stdout, stderr };
  const dispose = errorLogModule.installProcessOutputErrorGuards(processTarget);
  const brokenPipe = Object.assign(new Error("broken pipe"), { code: "EPIPE" });

  assert.doesNotThrow(() => stdout.emit("error", brokenPipe));
  assert.doesNotThrow(() => stderr.emit("error", brokenPipe));
  dispose();
  assert.equal(stdout.listenerCount("error"), 0);
  assert.equal(stderr.listenerCount("error"), 0);
});

test("drops sink failure output while blocked and resumes after drain", async (context) => {
  const chunks = [];
  let release;
  const stderr = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      release = callback;
    },
  });
  context.after(() => stderr.destroy());
  context.mock.getter(process, "stderr", () => stderr);
  const consoleError = context.mock.method(console, "error", () => undefined);
  errorLogModule.reportDiagnosticSinkFailure("first");
  for (let index = 0; index < 100; index += 1) {
    errorLogModule.reportDiagnosticSinkFailure("blocked");
  }
  assert.equal(stderr.writableLength, Buffer.byteLength(chunks[0]));
  assert.equal(stderr.listenerCount("drain"), 0);
  const drained = new Promise((resolve) => stderr.once("drain", resolve));
  release();
  await drained;
  errorLogModule.reportDiagnosticSinkFailure("recovered");
  assert.deepEqual(chunks, [
    "[catalyst-diagnostics] first:diagnostic_sink_failed\n",
    "[catalyst-diagnostics] recovered:diagnostic_sink_failed\n",
  ]);
  stderr.destroy();
  errorLogModule.reportDiagnosticSinkFailure("destroyed");
  assert.equal(chunks.length, 2);
  assert.equal(consoleError.mock.callCount(), 0);
});

test("monitors host errors without replacing Node's fatal uncaught-exception behavior", () => {
  const processTarget = new EventEmitter();
  const records = [];
  const dispose = installHostErrorCapture(processTarget, (record) => records.push(record));
  const error = new Error("password=hunter2");
  error.stack = "must-never-cross-stack";

  processTarget.emit("uncaughtExceptionMonitor", error);
  processTarget.emit("unhandledRejection", "Bearer secret-token");
  assert.deepEqual(records.map((record) => ({
    level: record.level,
    source: record.source,
    operation: record.operation,
    code: record.code,
  })), [
    {
      level: "error",
      source: "electron",
      operation: "electron.uncaughtException",
      code: "uncaught_exception",
    },
    {
      level: "error",
      source: "electron",
      operation: "electron.unhandledRejection",
      code: "unhandled_rejection",
    },
  ]);
  assert.equal(Object.hasOwn(records[0], "stack"), false);
  assert.equal(processTarget.listenerCount("uncaughtException"), 0);
  assert.equal(processTarget.listenerCount("uncaughtExceptionMonitor"), 1);
  dispose();
  assert.equal(processTarget.listenerCount("uncaughtExceptionMonitor"), 0);
  assert.equal(processTarget.listenerCount("unhandledRejection"), 0);
  processTarget.emit("uncaughtExceptionMonitor", new Error("after cleanup"));
  assert.equal(records.length, 2);

  const throwingTarget = new EventEmitter();
  installHostErrorCapture(throwingTarget, () => { throw new Error("sink failed"); });
  assert.doesNotThrow(() => throwingTarget.emit("uncaughtExceptionMonitor", error));
});

test("does not propagate a diagnostic sink failure when stderr and console both throw", (context) => {
  context.mock.method(process.stderr, "write", () => { throw new Error("stderr unavailable"); });
  context.mock.method(console, "error", () => { throw new Error("console unavailable"); });
  const processTarget = new EventEmitter();
  installHostErrorCapture(processTarget, () => { throw new Error("sink unavailable"); });

  assert.doesNotThrow(() => {
    processTarget.emit("uncaughtExceptionMonitor", new Error("original host failure"));
  });
});

test("captures only Renderer warning/error console events and preserves listener cleanup", () => {
  const webContents = new EventEmitter();
  const records = [];
  const dispose = installRendererConsoleCapture(webContents, (record) => records.push(record));
  const [listener] = webContents.listeners("console-message");
  assert.equal(listener.length, 1);

  webContents.emit("console-message", { level: "info", message: "ordinary info", lineNumber: 2, sourceId: "app.js", frame: {} });
  webContents.emit("console-message", { level: "warning", message: "password=hunter2", lineNumber: 7, sourceId: "renderer.js", frame: {} });
  webContents.emit("console-message", { level: "error", message: "Bearer secret-token", lineNumber: 11, sourceId: "legacy.js", frame: {} });
  assert.deepEqual(records.map(({ level, source, operation, code }) => ({ level, source, operation, code })), [
    { level: "warn", source: "renderer", operation: "renderer.console", code: "console_warning" },
    { level: "error", source: "renderer", operation: "renderer.console", code: "console_error" },
  ]);
  assert.match(records[0].message, /renderer\.js:7/u);
  assert.equal(records[1].message, "Bearer [REDACTED]");
  dispose();
  assert.equal(webContents.listenerCount("console-message"), 0);
  webContents.emit("console-message", { level: "error", message: "after cleanup", lineNumber: 12, sourceId: "legacy.js", frame: {} });
  assert.equal(records.length, 2);

  const throwingContents = new EventEmitter();
  installRendererConsoleCapture(throwingContents, () => { throw new Error("sink failed"); });
  assert.doesNotThrow(() => throwingContents.emit("console-message", {
    level: "error",
    message: "failure",
    lineNumber: 1,
    sourceId: "app.js",
    frame: {},
  }));
});

test("skips Renderer console construction when the diagnostic queue has no capacity", () => {
  const webContents = new EventEmitter();
  const write = mock.fn();
  const hasCapacity = mock.fn(() => false);
  let messageReads = 0;
  installRendererConsoleCapture(webContents, write, { hasCapacity });

  assert.doesNotThrow(() => webContents.emit("console-message", {
    level: "error",
    get message() {
      messageReads += 1;
      throw new Error("full-queue message must not be read");
    },
  }));
  assert.equal(hasCapacity.mock.callCount(), 1);
  assert.equal(messageReads, 0);
  assert.equal(write.mock.callCount(), 0);
});

test("verification harness writes the three controlled records through the production sink", async (context) => {
  const root = await temporaryRoot(context);
  const logPath = await writeVerificationRecords(root);
  const records = await readRecords(logPath);

  assert.deepEqual(records.map(({ level, source, operation, code }) => ({ level, source, operation, code })), [
    { level: "error", source: "runtime", operation: "account.login", code: "INVALID_CREDENTIALS" },
    { level: "error", source: "local-core", operation: "artifact.open", code: "artifact_not_found" },
    { level: "warn", source: "renderer", operation: "preferences.persist", code: "preference_write_failed" },
  ]);
  const written = JSON.stringify(records);
  assert.doesNotMatch(written, /hunter2|secret-token|must-never-cross/u);
  assert.match(written, /\[REDACTED\]/u);
});

test("verification harness fails when accepted records cannot be persisted", async (context) => {
  const root = await temporaryRoot(context);
  const release = await holdLogLock(root);
  try {
    await assert.rejects(
      writeVerificationRecords(root),
      /controlled diagnostic verification did not persist all records/iu,
    );
  } finally {
    await release();
  }
});
