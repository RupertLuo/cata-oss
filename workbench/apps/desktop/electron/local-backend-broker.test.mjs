// Core regression: authenticated stdio framing, replay acknowledgement and terminal operation budgets.
// Fixture owner: each case owns an EventEmitter child with independent in-memory PassThrough streams,
// bootstrap/frame values and broker. The virtual request-deadline case disposes streams/broker.
// Trigger: broker framing, host-proof injection, diagnostic export, timeout/backpressure or fixture changes.
// Minimum entry: node --test apps/desktop/electron/local-backend-broker.test.mjs
// Does not prove a real child process, Backend serializer/account authority or native pipe behavior.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  createLocalBackendBroker,
  DESKTOP_HOST_REQUEST_HEADER,
  DIAGNOSTIC_OPERATION_HEADER,
  LOCAL_BACKEND_REQUEST_TIMEOUT_MS,
  LOCAL_BACKEND_SUBSCRIPTION_TIMEOUT_MS,
  LOCAL_BACKEND_TRANSPORT_CODES,
  LocalBackendTransportError,
  MAX_LATE_LOCAL_BACKEND_TOMBSTONES,
  MAX_PENDING_LOCAL_BACKEND_OPERATIONS,
} from "./local-backend-broker.mjs";

const VALID_BOOTSTRAP = {
  t: "bootstrap",
  apiVersion: "v1",
  serviceInstanceId: "service-instance-0001",
  capabilityToken: "secret-token",
  desktopHostCapabilityToken: "host-secret-token",
  diagnosticExportVersion: 1,
};

function childProcess() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
  });
}

function writeFrame(stream, frame) {
  stream.write(`${JSON.stringify(frame)}\n`);
}

function writeBootstrap(stream, overrides = {}) {
  writeFrame(stream, { ...VALID_BOOTSTRAP, ...overrides });
}

function transportFailure(code) {
  return (error) => {
    assert.equal(error instanceof LocalBackendTransportError, true);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    return true;
  };
}

async function nextFrame(stream) {
  const [chunk] = await once(stream, "data");
  return JSON.parse(chunk.toString("utf8").trim());
}

test("broker correlates stdio frames and owns authentication", async () => {
  const child = childProcess();
  const events = [];
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "http://127.0.0.1:1420",
    onEvent: (event) => events.push(event),
  });

  const bootstrap = broker.bootstrapReady(1000);
  writeBootstrap(child.stdout);
  await bootstrap;

  const requestFrame = nextFrame(child.stdin);
  const response = broker.request({
    method: "POST",
    path: "/v1/settings",
    headers: [["accept", "application/json"]],
    body: "e30=",
  });
  const request = await requestFrame;

  assert.deepEqual(request, {
    t: "req",
    id: 1,
    method: "POST",
    path: "/v1/settings",
    headers: [
      ["accept", "application/json"],
      ["authorization", "Bearer secret-token"],
      ["origin", "http://127.0.0.1:1420"],
    ],
    body: "e30=",
  });

  writeFrame(child.stdout, {
    t: "res",
    id: request.id,
    status: 200,
    headers: [["content-type", "application/json"]],
    body: "e30=",
  });
  assert.deepEqual(await response, {
    status: 200,
    headers: [["content-type", "application/json"]],
    body: "e30=",
  });

  writeFrame(child.stdout, { t: "evt", event: { sequence: 42 } });
  writeFrame(child.stdout, { t: "evtResync", latest: 50 });
  assert.deepEqual(events, [
    { kind: "event", event: { sequence: 42 } },
    { kind: "resync", latest: 50 },
  ]);

  const pending = broker.request({ method: "GET", path: "/v1/settings" });
  broker.dispose();
  await assert.rejects(pending, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.closed));
  child.stdin.destroy();
  child.stdout.destroy();
});

test("broker assembles a fragmented response without retaining earlier frame chunks", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, { rendererOrigin: "null" });
  const requestFrame = nextFrame(child.stdin);
  const response = broker.request({ method: "GET", path: "/v1/threads/thread-large" });
  const request = await requestFrame;
  const line = `${JSON.stringify({
    t: "res",
    id: request.id,
    status: 200,
    headers: [["content-type", "application/json"]],
    body: Buffer.from("large-history").toString("base64"),
  })}\n`;

  for (let offset = 0; offset < line.length; offset += 3) {
    child.stdout.write(line.slice(offset, offset + 3));
  }

  assert.equal(Buffer.from((await response).body, "base64").toString("utf8"), "large-history");
  assert.equal(broker.state(), "active");
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("bootstrap rejects immediately when Local Backend exits before publishing its frame", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "http://127.0.0.1:1420",
  });

  const bootstrap = broker.bootstrapReady(20);
  child.emit("exit", 3, null);

  await assert.rejects(bootstrap, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.closed));
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("only desktop requests receive the host proof and Renderer headers are stripped", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "null",
  });
  const bootstrap = broker.bootstrapReady(1000);
  writeBootstrap(child.stdout);
  await bootstrap;

  let framePromise = nextFrame(child.stdin);
  const rendererResponse = broker.rendererRequest({
    method: "GET",
    path: "/v1/desktop/qcc-browser/authority",
    headers: [
      ["AUTHORIZATION", "Bearer forged"],
      ["Origin", "https://forged.invalid"],
      [DESKTOP_HOST_REQUEST_HEADER.toUpperCase(), "forged"],
      [DIAGNOSTIC_OPERATION_HEADER.toUpperCase(), "forged"],
    ],
  });
  const rendererFrame = await framePromise;
  assert.deepEqual(
    rendererFrame.headers.filter(([name]) => name.toLowerCase() === "authorization"),
    [["authorization", "Bearer secret-token"]],
  );
  assert.deepEqual(
    rendererFrame.headers.filter(([name]) => name.toLowerCase() === "origin"),
    [["origin", "null"]],
  );
  assert.equal(rendererFrame.headers.some(([name]) => (
    [DESKTOP_HOST_REQUEST_HEADER, DIAGNOSTIC_OPERATION_HEADER].includes(name.toLowerCase())
  )), false);
  writeFrame(child.stdout, {
    t: "res",
    id: rendererFrame.id,
    status: 403,
    body: Buffer.from("no").toString("base64"),
    headers: [],
  });
  const rendererBody = (await rendererResponse).body;
  assert.deepEqual(rendererBody, new TextEncoder().encode("no"));
  assert.equal(rendererBody.byteOffset, 0);
  assert.equal(rendererBody.buffer.byteLength, rendererBody.byteLength);

  framePromise = nextFrame(child.stdin);
  const desktopResponse = broker.desktopRequest({
    method: "GET",
    path: "/v1/desktop/qcc-browser/authority",
  });
  const desktopFrame = await framePromise;
  assert.deepEqual(
    desktopFrame.headers.find(([name]) => name === DESKTOP_HOST_REQUEST_HEADER),
    [DESKTOP_HOST_REQUEST_HEADER, "host-secret-token"],
  );
  writeFrame(child.stdout, { t: "res", id: desktopFrame.id, status: 200, body: "e30=", headers: [] });
  await desktopResponse;

  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("only Main injects diagnostic operation identity and typed frames stay host-side", async () => {
  const child = childProcess();
  const diagnostics = [];
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "null",
    onDiagnostic: (frame) => diagnostics.push(frame),
  });
  const bootstrap = broker.bootstrapReady(1_000);
  writeBootstrap(child.stdout);
  await bootstrap;

  const operationId = "01234567-89ab-4def-8123-456789abcdef";
  const framePromise = nextFrame(child.stdin);
  const response = broker.rendererRequest({
    method: "GET",
    path: "/v1/snapshot?customer=secret",
    headers: [[DIAGNOSTIC_OPERATION_HEADER, "forged"]],
    diagnosticOperationId: operationId,
  });
  const request = await framePromise;
  assert.deepEqual(
    request.headers.filter(([name]) => name === DIAGNOSTIC_OPERATION_HEADER),
    [[DIAGNOSTIC_OPERATION_HEADER, operationId]],
  );
  writeFrame(child.stdout, {
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "localBackend",
      operationId,
      operation: "localApiSnapshot",
      result: "ok",
      durationMs: 4,
    },
  });
  writeFrame(child.stdout, { t: "res", id: request.id, status: 200, body: "e30=", headers: [] });
  await response;
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].event.operationId, operationId);
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("diagnostic export resolves only after a strict generation-specific final frame", async () => {
  const child = childProcess();
  const diagnostics = [];
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "null",
    onDiagnostic: (frame) => diagnostics.push(frame),
  });
  writeBootstrap(child.stdout);
  await broker.bootstrapReady(1_000);
  const request = nextFrame(child.stdin);
  const barrier = broker.diagnosticExport();
  const cut = await request;
  const final = {
    t: "diagnosticExportFinal",
    schemaVersion: 1,
    serviceInstanceId: VALID_BOOTSTRAP.serviceInstanceId,
    exportId: cut.exportId,
    finalSequence: 0,
    lossSummary: {
      schemaVersion: 1,
      runtimeObserver: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
      runtimeRelay: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
      stdioDiagnostic: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
    },
  };
  writeFrame(child.stdout, final);
  assert.deepEqual(await barrier, final);
  assert.deepEqual(diagnostics, [final]);
  broker.dispose();
});

test("does not send a diagnostic control frame to a legacy Local Backend", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, { rendererOrigin: "null" });
  writeBootstrap(child.stdout, { diagnosticExportVersion: undefined });
  await broker.bootstrapReady(1_000);
  await assert.rejects(
    broker.diagnosticExport(),
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.diagnosticExportUnsupported),
  );
  assert.equal(child.stdin.readableLength, 0);
  assert.equal(broker.state(), "active");
  broker.dispose();
});

test("accepts a future diagnostic capability without faulting or sending an unsupported frame", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, { rendererOrigin: "null" });
  writeBootstrap(child.stdout, { diagnosticExportVersion: 2 });
  assert.equal((await broker.bootstrapReady(1_000)).diagnosticExportVersion, 2);
  await assert.rejects(
    broker.diagnosticExport(),
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.diagnosticExportUnsupported),
  );
  assert.equal(child.stdin.readableLength, 0);
  assert.equal(broker.state(), "active");

  const requestFrame = nextFrame(child.stdin);
  const response = broker.request({ method: "GET", path: "/v1/snapshot" });
  const request = await requestFrame;
  writeFrame(child.stdout, { t: "res", id: request.id, status: 200, headers: [], body: "e30=" });
  assert.equal((await response).status, 200);
  broker.dispose();
});

test("diagnostic export timeout ignores one valid late final without accepting a new generation", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "null",
    diagnosticExportTimeoutMs: 5,
  });
  writeBootstrap(child.stdout);
  await broker.bootstrapReady(1_000);
  const request = nextFrame(child.stdin);
  const barrier = broker.diagnosticExport();
  const cut = await request;
  await assert.rejects(barrier, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.requestTimeout));
  writeFrame(child.stdout, {
    t: "diagnosticExportFinal",
    schemaVersion: 1,
    serviceInstanceId: VALID_BOOTSTRAP.serviceInstanceId,
    exportId: cut.exportId,
    finalSequence: 1,
    lossSummary: {
      schemaVersion: 1,
      runtimeObserver: { accepted: 1, forwarded: 1, dropped: 0, rejected: 0 },
      runtimeRelay: { accepted: 1, forwarded: 1, dropped: 0, rejected: 0 },
      stdioDiagnostic: { accepted: 1, forwarded: 1, dropped: 0, rejected: 0 },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(broker.state(), "active");
  broker.dispose();
});

test("an invalid diagnostic export final faults the stdio protocol without claiming a cut", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, { rendererOrigin: "null" });
  writeBootstrap(child.stdout);
  await broker.bootstrapReady(1_000);
  const request = nextFrame(child.stdin);
  const barrier = broker.diagnosticExport();
  const cut = await request;
  writeFrame(child.stdout, {
    t: "diagnosticExportFinal",
    schemaVersion: 1,
    serviceInstanceId: "different-generation",
    exportId: cut.exportId,
    finalSequence: 0,
    lossSummary: {
      schemaVersion: 1,
      runtimeObserver: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
      runtimeRelay: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
      stdioDiagnostic: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
    },
  });
  await assert.rejects(barrier, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.protocol));
  assert.equal(broker.state(), "faulted");
  broker.dispose();
});

test("broker forwards validated startup progress frames before bootstrap", () => {
  const child = childProcess();
  const progress = [];
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "http://127.0.0.1:1420",
    onStartup: (frame) => progress.push(frame),
  });

  writeFrame(child.stdout, {
    t: "startup",
    stage: "agentRuntimeHandshake",
    sequence: 3,
    elapsedMs: 428,
  });
  writeFrame(child.stdout, { t: "startup", stage: null, sequence: 4, elapsedMs: 500 });

  assert.deepEqual(progress, [{
    stage: "agentRuntimeHandshake",
    sequence: 3,
    elapsedMs: 428,
  }]);
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("mock Product Account control uses a transport-only frame", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, { rendererOrigin: "null" });
  const framePromise = nextFrame(child.stdin);
  const controlled = broker.mockProductAccountControl("activeA");
  const frame = await framePromise;
  assert.deepEqual(frame, { t: "mockAccountControl", id: 1, state: "activeA" });
  writeFrame(child.stdout, { t: "mockAccountResult", id: frame.id, ok: true });
  await controlled;

  const rejectedFramePromise = nextFrame(child.stdin);
  const rejected = broker.mockProductAccountControl("revoked");
  const rejectedFrame = await rejectedFramePromise;
  writeFrame(child.stdout, {
    t: "mockAccountResult",
    id: rejectedFrame.id,
    ok: false,
    code: "mock_product_account_control_failed",
  });
  await assert.rejects(rejected, /mock_product_account_control_failed/u);
  await assert.rejects(
    broker.mockProductAccountControl({ accountId: "forged" }),
    /mock_product_account_control_failed/u,
  );
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("event subscription resolves only after replay is acknowledged by the same service", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "http://127.0.0.1:1420",
  });
  const bootstrap = broker.bootstrapReady(1000);
  writeBootstrap(child.stdout, { serviceInstanceId: "service-1" });
  await bootstrap;

  const frame = nextFrame(child.stdin);
  const subscribed = broker.subscribe(41);
  const request = await frame;
  assert.deepEqual(request, { t: "sub", id: 1, after: 41 });
  writeFrame(child.stdout, {
    t: "evtSubscribed",
    id: request.id,
    serviceInstanceId: "service-1",
    latest: 47,
  });

  assert.deepEqual(await subscribed, { serviceInstanceId: "service-1", latest: 47 });
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("freezes request, subscription, pending and late-result budgets", () => {
  assert.equal(LOCAL_BACKEND_REQUEST_TIMEOUT_MS, 120_000);
  assert.equal(LOCAL_BACKEND_SUBSCRIPTION_TIMEOUT_MS, 15_000);
  assert.equal(MAX_PENDING_LOCAL_BACKEND_OPERATIONS, 128);
  assert.equal(MAX_LATE_LOCAL_BACKEND_TOMBSTONES, 256);
});

test("request timeout reaches a terminal state, ignores one late result, and clears success timers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = childProcess();
  const terminals = [];
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "null",
    requestTimeoutMs: 15,
    onLifecycleTerminal: (terminal) => terminals.push(terminal),
  });
  t.after(() => {
    broker.dispose();
    child.stdin.destroy();
    child.stdout.destroy();
  });

  let framePromise = nextFrame(child.stdin);
  const timedOut = broker.request({ method: "GET", path: "/v1/snapshot" });
  const timedOutFrame = await framePromise;
  const timeoutAssertion = assert.rejects(
    timedOut,
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.requestTimeout),
  );
  t.mock.timers.tick(15);
  await timeoutAssertion;
  writeFrame(child.stdout, {
    t: "res",
    id: timedOutFrame.id,
    status: 200,
    headers: [],
    body: "e30=",
  });
  assert.equal(broker.state(), "active");
  assert.deepEqual(terminals, ["lateResultDiscarded"]);

  framePromise = nextFrame(child.stdin);
  const completed = broker.request({ method: "GET", path: "/v1/snapshot" });
  const completedFrame = await framePromise;
  writeFrame(child.stdout, {
    t: "res",
    id: completedFrame.id,
    status: 200,
    headers: [],
    body: "e30=",
  });
  await completed;
  t.mock.timers.tick(15);
  assert.equal(broker.state(), "active");
});

test("subscription timeout and supersession both reject and ignore their late acknowledgements", async () => {
  const child = childProcess();
  const terminals = [];
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "null",
    subscriptionTimeoutMs: 15,
    onLifecycleTerminal: (terminal) => terminals.push(terminal),
  });
  const bootstrap = broker.bootstrapReady(1_000);
  writeBootstrap(child.stdout);
  await bootstrap;

  let framePromise = nextFrame(child.stdin);
  const first = broker.subscribe(0);
  const firstFrame = await framePromise;
  framePromise = nextFrame(child.stdin);
  const second = broker.subscribe(1);
  const secondFrame = await framePromise;
  await assert.rejects(
    first,
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.subscriptionSuperseded),
  );
  writeFrame(child.stdout, {
    t: "evtSubscribed",
    id: firstFrame.id,
    serviceInstanceId: VALID_BOOTSTRAP.serviceInstanceId,
    latest: 1,
  });
  assert.equal(broker.state(), "active");
  assert.deepEqual(terminals, ["lateResultDiscarded"]);
  await assert.rejects(
    second,
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.subscriptionTimeout),
  );
  writeFrame(child.stdout, {
    t: "evtSubscribed",
    id: secondFrame.id,
    serviceInstanceId: VALID_BOOTSTRAP.serviceInstanceId,
    latest: 1,
  });
  assert.equal(broker.state(), "active");
  assert.deepEqual(terminals, ["lateResultDiscarded", "lateResultDiscarded"]);
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("rejects new operations at the shared pending cap without writing another frame", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "null",
    maxPendingOperations: 2,
  });
  let framePromise = nextFrame(child.stdin);
  const first = broker.request({ method: "GET", path: "/v1/snapshot" });
  await framePromise;
  framePromise = nextFrame(child.stdin);
  const second = broker.request({ method: "GET", path: "/v1/settings" });
  await framePromise;

  await assert.rejects(
    broker.request({ method: "GET", path: "/v1/threads" }),
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.overloaded),
  );
  const firstClosed = assert.rejects(first, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.closed));
  const secondClosed = assert.rejects(second, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.closed));
  broker.dispose();
  await Promise.all([firstClosed, secondClosed]);
  child.stdin.destroy();
  child.stdout.destroy();
});

test("pauses new operations while stdin is backpressured and resumes after drain", async () => {
  let writes = 0;
  const stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    writableEnded: false,
    destroy() { this.destroyed = true; },
    write() {
      writes += 1;
      return writes !== 1;
    },
  });
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
  });
  const broker = createLocalBackendBroker(child, { rendererOrigin: "null" });

  const first = broker.request({ method: "GET", path: "/v1/snapshot" });
  await assert.rejects(
    broker.request({ method: "GET", path: "/v1/settings" }),
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.overloaded),
  );
  assert.equal(writes, 1);

  stdin.emit("drain");
  const second = broker.request({ method: "GET", path: "/v1/settings" });
  assert.equal(writes, 2);
  const firstClosed = assert.rejects(first, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.closed));
  const secondClosed = assert.rejects(second, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.closed));
  broker.dispose();
  await Promise.all([firstClosed, secondClosed]);
  child.stdout.destroy();
});

test("bounds late tombstones and faults an evicted unmatched response", async () => {
  const child = childProcess();
  const broker = createLocalBackendBroker(child, {
    rendererOrigin: "null",
    requestTimeoutMs: 10,
    maxLateTombstones: 1,
  });

  let framePromise = nextFrame(child.stdin);
  const first = broker.request({ method: "GET", path: "/v1/snapshot" });
  const firstFrame = await framePromise;
  await assert.rejects(first, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.requestTimeout));
  framePromise = nextFrame(child.stdin);
  const second = broker.request({ method: "GET", path: "/v1/settings" });
  const secondFrame = await framePromise;
  await assert.rejects(second, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.requestTimeout));

  writeFrame(child.stdout, { t: "res", id: secondFrame.id, status: 200, headers: [], body: "" });
  assert.equal(broker.state(), "active");
  writeFrame(child.stdout, { t: "res", id: firstFrame.id, status: 200, headers: [], body: "" });
  assert.equal(broker.state(), "faulted");
  await assert.rejects(
    broker.request({ method: "GET", path: "/v1/snapshot" }),
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.protocol),
  );
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("matching malformed responses and unknown response IDs fault the transport", async () => {
  for (const response of [
    { status: "200", headers: [], body: "" },
    { status: 200, headers: [["bad header", "value"]], body: "" },
    { status: 200, headers: [], body: "not-base64" },
  ]) {
    const child = childProcess();
    const broker = createLocalBackendBroker(child, { rendererOrigin: "null" });
    const framePromise = nextFrame(child.stdin);
    const pending = broker.request({ method: "GET", path: "/v1/snapshot" });
    const frame = await framePromise;
    writeFrame(child.stdout, { t: "res", id: frame.id, ...response });
    await assert.rejects(pending, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.protocol));
    assert.equal(broker.state(), "faulted");
    broker.dispose();
    child.stdin.destroy();
    child.stdout.destroy();
  }

  const child = childProcess();
  const broker = createLocalBackendBroker(child, { rendererOrigin: "null" });
  writeFrame(child.stdout, { t: "res", id: 99, status: 200, headers: [], body: "" });
  assert.equal(broker.state(), "faulted");
  broker.dispose();
  child.stdin.destroy();
  child.stdout.destroy();
});

test("malformed and oversized stdout frames are transport-fatal", () => {
  const malformedChild = childProcess();
  const malformed = createLocalBackendBroker(malformedChild, { rendererOrigin: "null" });
  malformedChild.stdout.write("{malformed\n");
  assert.equal(malformed.state(), "faulted");
  assert.equal(malformedChild.stdin.destroyed, true);
  malformed.dispose();
  malformedChild.stdin.destroy();
  malformedChild.stdout.destroy();

  const oversizedChild = childProcess();
  const oversized = createLocalBackendBroker(oversizedChild, { rendererOrigin: "null" });
  writeFrame(oversizedChild.stdout, {
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: { component: "localBackend", extra: "x".repeat(9 * 1024) },
  });
  assert.equal(oversized.state(), "faulted");
  assert.equal(oversizedChild.stdin.destroyed, true);
  oversized.dispose();
  oversizedChild.stdin.destroy();
  oversizedChild.stdout.destroy();
});

test("unwritable, child error, close, and post-dispose calls all have fixed terminal failures", async () => {
  const unwritableChild = childProcess();
  const unwritable = createLocalBackendBroker(unwritableChild, { rendererOrigin: "null" });
  unwritableChild.stdin.end();
  await assert.rejects(
    unwritable.request({ method: "GET", path: "/v1/snapshot" }),
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.unwritable),
  );
  assert.equal(unwritable.state(), "faulted");
  unwritable.dispose();
  unwritableChild.stdin.destroy();
  unwritableChild.stdout.destroy();

  const throwingStdin = Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
    writableEnded: false,
    write() {
      throw new Error("must-not-cross");
    },
  });
  const throwingChild = Object.assign(new EventEmitter(), {
    stdin: throwingStdin,
    stdout: new PassThrough(),
  });
  const throwing = createLocalBackendBroker(throwingChild, { rendererOrigin: "null" });
  await assert.rejects(
    throwing.request({ method: "GET", path: "/v1/snapshot" }),
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.unwritable),
  );
  assert.equal(throwing.state(), "faulted");
  throwing.dispose();
  throwingChild.stdout.destroy();

  const errorChild = childProcess();
  const errored = createLocalBackendBroker(errorChild, { rendererOrigin: "null" });
  const errorPending = errored.request({ method: "GET", path: "/v1/snapshot" });
  errorChild.emit("error", new Error("must-not-cross"));
  await assert.rejects(errorPending, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.faulted));
  assert.equal(errored.state(), "faulted");
  errored.dispose();
  errorChild.stdin.destroy();
  errorChild.stdout.destroy();

  const closedChild = childProcess();
  const closed = createLocalBackendBroker(closedChild, { rendererOrigin: "null" });
  const closePending = closed.subscribe(0);
  closedChild.emit("close", 0, null);
  await assert.rejects(closePending, transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.closed));
  assert.equal(closed.state(), "closed");
  closed.dispose();
  await assert.rejects(
    closed.request({ method: "GET", path: "/v1/snapshot" }),
    transportFailure(LOCAL_BACKEND_TRANSPORT_CODES.closed),
  );
  closedChild.stdin.destroy();
  closedChild.stdout.destroy();
});
