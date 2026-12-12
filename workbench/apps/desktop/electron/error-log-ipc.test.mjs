import assert from "node:assert/strict";
import test, { mock } from "node:test";

import {
  createDiagnosticRecordHandler,
  isAuthorizedDiagnosticEvent,
} from "./error-log-ipc.mjs";

const devOrigin = "http://127.0.0.1:1420";
const packagedRoot = "file:///C:/Program%20Files/Cata/resources/app/dist/";

function fixture(url = `${devOrigin}/account`) {
  const mainFrame = { url };
  const webContents = {
    isDestroyed: () => false,
    mainFrame,
  };
  const mainWindow = {
    isDestroyed: () => false,
    webContents,
  };
  return {
    event: { sender: webContents, senderFrame: mainFrame },
    mainFrame,
    mainWindow,
    webContents,
  };
}

test("authorizes only the current main window main frame at the configured dev origin", () => {
  const current = fixture();
  const options = {
    mainWindow: current.mainWindow,
    development: true,
    devOrigin,
    packagedRoot,
  };
  assert.equal(isAuthorizedDiagnosticEvent(current.event, options), true);
  assert.equal(isAuthorizedDiagnosticEvent({ ...current.event, senderFrame: { url: `${devOrigin}/iframe` } }, options), false);
  assert.equal(isAuthorizedDiagnosticEvent({ ...current.event, sender: fixture().webContents }, options), false);
  assert.equal(isAuthorizedDiagnosticEvent({ ...current.event, senderFrame: { url: "https://attacker.invalid/" } }, options), false);
  assert.equal(isAuthorizedDiagnosticEvent({ ...current.event, senderFrame: { url: "http://localhost:1420/" } }, options), false);
});

test("accepts packaged files inside dist and rejects sibling or network locations", () => {
  const inside = fixture(`${packagedRoot}index.html#/account`);
  const options = {
    mainWindow: inside.mainWindow,
    development: false,
    devOrigin,
    packagedRoot,
  };
  assert.equal(isAuthorizedDiagnosticEvent(inside.event, options), true);
  inside.mainFrame.url = "file:///C:/Program%20Files/Cata/resources/app/other.html";
  assert.equal(isAuthorizedDiagnosticEvent(inside.event, options), false);
  inside.mainFrame.url = "https://attacker.invalid/";
  assert.equal(isAuthorizedDiagnosticEvent(inside.event, options), false);
});

test("rejects unauthorized IPC before touching the writer", () => {
  const current = fixture("https://attacker.invalid/");
  const write = mock.fn();
  const handler = createDiagnosticRecordHandler({
    writer: { write },
    mainWindow: () => current.mainWindow,
    development: true,
    devOrigin,
    packagedRoot,
  });
  assert.throws(() => handler(current.event, { message: "secret" }), /unauthorized diagnostics sender/iu);
  assert.equal(write.mock.callCount(), 0);

  current.mainFrame.url = `${devOrigin}/`;
  assert.doesNotThrow(() => handler(current.event, {
    level: "error",
    source: "renderer",
    operation: "renderer.ipcTest",
    code: "ipc_test",
    message: "safe",
  }));
  assert.equal(write.mock.callCount(), 1);
});

test("validates the diagnostic schema at the authorized IPC boundary", () => {
  const current = fixture(`${devOrigin}/`);
  const write = mock.fn(() => false);
  const handler = createDiagnosticRecordHandler({
    writer: { write },
    mainWindow: () => current.mainWindow,
    development: true,
    devOrigin,
    packagedRoot,
  });
  assert.throws(
    () => handler(current.event, { message: "missing allowlisted envelope" }),
    /invalid diagnostic record/iu,
  );
  assert.equal(write.mock.callCount(), 0);

  assert.throws(
    () => handler(current.event, {
      level: "error",
      source: "renderer",
      operation: "renderer.timestampSmuggle",
      code: "timestamp_smuggle",
      message: "safe",
      timestamp: { nested: "renderer-controlled" },
    }),
    /invalid diagnostic record/iu,
  );
  assert.equal(write.mock.callCount(), 0);

  assert.equal(handler(current.event, {
    level: "error",
    source: "runtime",
    operation: "local-api.post",
    status: 503,
    code: "runtime_unavailable",
    message: "Runtime unavailable.",
    retryable: true,
    diagnostic: { rawMessage: "open [PATH]" },
  }), false);
  assert.equal(write.mock.callCount(), 1);
});

test("adds only Main-owned correlation identity after validating Renderer input", () => {
  const current = fixture(`${devOrigin}/`);
  const write = mock.fn(() => true);
  const context = {
    diagnosticSessionId: "00000000-0000-4000-8000-000000000001",
    navigationGeneration: 1,
    navigationId: "00000000-0000-4000-8000-000000000002",
    processInstanceId: "electron-process-0001",
    serviceGeneration: 2,
    serviceInstanceId: "service-instance-0001",
    operationId: null,
  };
  const handler = createDiagnosticRecordHandler({
    writer: { write },
    mainWindow: () => current.mainWindow,
    development: true,
    devOrigin,
    packagedRoot,
    enrich: (record) => ({
      ...record,
      errorId: "00000000-0000-4000-8000-000000000003",
      context,
    }),
  });
  assert.equal(handler(current.event, {
    level: "error", source: "renderer", operation: "renderer.failure", code: "failed",
  }), true);
  assert.deepEqual(write.mock.calls[0].arguments[0], {
    level: "error",
    source: "renderer",
    operation: "renderer.failure",
    code: "failed",
    errorId: "00000000-0000-4000-8000-000000000003",
    context,
  });
});
