import assert from "node:assert/strict";
import test from "node:test";

import { createNativeOperationFailure } from "./native-operation-failure.mjs";

test("returns only allowlisted sanitized native diagnostics and writes the production record", () => {
  const records = [];
  const error = Object.assign(
    new Error("open failed password=hunter2 at C:\\internal\\private.docx"),
    { code: "EACCES", stack: "must-never-cross" },
  );

  const failure = createNativeOperationFailure({
    code: "artifact_open_failed",
    error,
    message: "The artifact could not be opened.",
    operation: "artifact.open",
    write: (record) => {
      records.push(record);
      return true;
    },
  });

  assert.deepEqual(
    Object.keys(failure).sort(),
    ["code", "diagnostic", "diagnosticRecorded", "message"],
  );
  assert.equal(failure.diagnosticRecorded, true);
  assert.equal(failure.code, "artifact_open_failed");
  assert.equal(failure.message, "The artifact could not be opened.");
  assert.deepEqual(failure.diagnostic, {
    source: "electron",
    rawCode: "EACCES",
    rawMessage: "open failed password=[REDACTED] at [PATH]",
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].operation, "artifact.open");
  assert.equal(records[0].code, "artifact_open_failed");
  assert.equal(records[0].diagnostic.rawMessage, failure.diagnostic.rawMessage);
  assert.doesNotMatch(JSON.stringify(records), /hunter2|must-never-cross/);
  assert.doesNotMatch(
    JSON.stringify({ failure, records }),
    /hunter2|must-never-cross|C:\\internal/u,
  );
});

test("preserves an explicitly authorized display path and never lets sink failure break the IPC result", () => {
  const authorized = "D:\\meeting\\minutes.docx";
  const failure = createNativeOperationFailure({
    authorizedPaths: [authorized],
    code: "file_read_failed",
    error: Object.assign(new Error(`could not read ${authorized}`), { code: "ENOENT" }),
    message: "The selected file could not be read.",
    operation: "file.read",
    write: () => { throw new Error("sink unavailable"); },
  });

  assert.equal(failure.diagnostic?.rawMessage, `could not read ${authorized}`);
  assert.equal(failure.diagnosticRecorded, undefined);
});

test("emits static fallback metadata when the durable sink declines the record", (context) => {
  const fallback = context.mock.method(console, "error", () => undefined);

  const failure = createNativeOperationFailure({
    code: "native_request_failed",
    error: new Error("private"),
    message: "The native request failed.",
    operation: "native.request",
    write: () => false,
  });

  assert.deepEqual(fallback.mock.calls[0]?.arguments, [
    "[catalyst-diagnostics] native.request:native_request_failed",
  ]);
  assert.equal(failure.diagnosticRecorded, undefined);
});

test("preserves the native result when console and stderr fallbacks both throw", (context) => {
  context.mock.method(console, "error", () => { throw new Error("console unavailable"); });
  context.mock.method(process.stderr, "write", () => { throw new Error("stderr unavailable"); });

  assert.doesNotThrow(() => createNativeOperationFailure({
    code: "native_request_failed",
    error: new Error("private"),
    message: "The native request failed.",
    operation: "native.request",
    write: () => false,
  }));
});

test("drops unsafe host codes, throwing accessors, and arbitrary object fields", () => {
  const error = Object.create(null, {
    code: { value: "../../unsafe" },
    message: { get() { throw new Error("getter must not escape"); } },
    request: { value: { token: "must-never-cross" }, enumerable: true },
  });
  const records = [];

  const failure = createNativeOperationFailure({
    code: "native_request_failed",
    error,
    message: "The native request failed.",
    operation: "native.request",
    write: (record) => records.push(record),
  });

  assert.deepEqual(failure, {
    code: "native_request_failed",
    message: "The native request failed.",
    diagnostic: {
      source: "electron",
      rawMessage: "Electron failure did not provide a specific reason.",
    },
  });
  assert.doesNotMatch(JSON.stringify({ failure, records }), /must-never-cross|get.*escape/);
});

test("sanitizes and bounds the product message before it crosses IPC", () => {
  const failure = createNativeOperationFailure({
    code: "native_request_failed",
    error: new Error("host failed"),
    message: `Could not open password=hunter2\u001b[31m${"x".repeat(5_000)}`,
    operation: "native.request",
    write: () => undefined,
  });

  assert.doesNotMatch(failure.message, /hunter2|\u001b/u);
  assert.ok(Array.from(failure.message).length <= 2_048);
});

test("writes UI-silent native failures at the requested warning level", () => {
  const records = [];
  createNativeOperationFailure({
    code: "attachment_thumbnail_failed",
    error: new Error("thumbnail cache unavailable"),
    level: "warn",
    message: "The attachment thumbnail could not be loaded.",
    operation: "attachment.thumbnail",
    write: (record) => records.push(record),
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].level, "warn");
});

test("redacts POSIX, UNC, and file URL paths that were not authorized for display", () => {
  const failure = createNativeOperationFailure({
    code: "native_request_failed",
    error: new Error(
      "failed at /home/private/report.docx, \\\\server\\share\\private.pptx and file:///Users/private/deck.pptx",
    ),
    message: "The native request failed.",
    operation: "native.request",
    write: () => undefined,
  });

  assert.match(failure.diagnostic.rawMessage, /\[PATH\]/u);
  assert.doesNotMatch(
    failure.diagnostic.rawMessage,
    /\/home\/private|server\\share|file:\/\/\/Users\/private/u,
  );
});

test("redacts complete quoted Windows and POSIX paths containing spaces", () => {
  const failure = createNativeOperationFailure({
    code: "native_request_failed",
    error: new Error(
      "open 'C:\\Users\\Jane Doe\\secret deck.pptx' and '/Users/Jane Doe/private notes.docx' failed",
    ),
    message: "The native request failed.",
    operation: "native.request",
    write: () => undefined,
  });

  assert.equal(
    failure.diagnostic.rawMessage,
    "open '[PATH]' and '[PATH]' failed",
  );
  assert.doesNotMatch(failure.diagnostic.rawMessage, /Jane Doe|secret deck|private notes/u);
});

test("conservatively redacts an unquoted path with spaces through the remaining context", () => {
  const failure = createNativeOperationFailure({
    code: "native_request_failed",
    error: new Error("open C:\\Users\\Jane Doe\\secret deck.pptx failed"),
    message: "The native request failed.",
    operation: "native.request",
    write: () => undefined,
  });

  assert.equal(failure.diagnostic.rawMessage, "open [PATH]");
  assert.doesNotMatch(failure.diagnostic.rawMessage, /Jane Doe|secret deck|Doe\\/u);
});

test("does not let an authorized root or prefix reveal an adjacent unauthorized path suffix", () => {
  const failure = createNativeOperationFailure({
    authorizedPaths: ["C:\\", "/safe"],
    code: "native_request_failed",
    error: new Error(
      "open 'C:\\Users\\Jane Doe\\secret.docx' and '/safehouse/private report.docx' failed",
    ),
    message: "The native request failed.",
    operation: "native.request",
    write: () => undefined,
  });

  assert.equal(
    failure.diagnostic.rawMessage,
    "open '[PATH]' and '[PATH]' failed",
  );
  assert.doesNotMatch(failure.diagnostic.rawMessage, /Users|Jane Doe|safehouse|private report/u);
});

test("does not expose a canonical junction target that the renderer did not authorize", () => {
  const requested = "D:\\workspace\\report.docx";
  const canonical = "E:\\private-volume\\customer-secret\\report.docx";
  const records = [];
  const failure = createNativeOperationFailure({
    authorizedPaths: [requested],
    code: "workspace_file_read_failed",
    error: new Error(`resolved ${requested} through junction to '${canonical}'`),
    message: "The workspace file could not be read.",
    operation: "workspaceFile.read",
    write: (record) => records.push(record),
  });

  assert.match(failure.diagnostic.rawMessage, /\[PATH\]/u);
  assert.doesNotMatch(failure.diagnostic.rawMessage, /private-volume|customer-secret/u);
  assert.equal(records[0].diagnostic.rawMessage, failure.diagnostic.rawMessage);
  assert.doesNotMatch(records[0].diagnostic.rawMessage, /private-volume|customer-secret/u);
});

test("redacts URL credentials and resource details identically from IPC and disk", () => {
  const records = [];
  const failure = createNativeOperationFailure({
    code: "native_request_failed",
    error: new Error(
      "request https://alice:password@private.example/internal/account?token=secret#session failed",
    ),
    message: "The native request failed.",
    operation: "native.request",
    write: (record) => records.push(record),
  });

  assert.equal(failure.diagnostic.rawMessage, "request [REDACTED] failed");
  assert.equal(records[0].diagnostic.rawMessage, failure.diagnostic.rawMessage);
  assert.doesNotMatch(
    JSON.stringify({ failure, records }),
    /alice|password|private\.example|internal|secret|session/u,
  );
});

test("retains only an explicitly authorized URL host while redacting the resource", () => {
  const records = [];
  const failure = createNativeOperationFailure({
    authorizedUrlHosts: ["api.example.com"],
    code: "native_request_failed",
    error: new Error("request https://user:pass@api.example.com/private/path?q=secret#session failed"),
    message: "The native request failed.",
    operation: "native.request",
    write: (record) => records.push(record),
  });

  assert.equal(
    failure.diagnostic.rawMessage,
    "request https://api.example.com/[REDACTED] failed",
  );
  assert.equal(records[0].diagnostic.rawMessage, "request [REDACTED] failed");
  assert.doesNotMatch(
    JSON.stringify({ failure, records }),
    /user|pass|private\/path|secret|session/u,
  );
});
