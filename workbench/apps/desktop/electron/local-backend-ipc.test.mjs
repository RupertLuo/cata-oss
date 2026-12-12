// Core regression: broker authorization, normalized byte transport, install/recovery admission
// and terminal startup readiness. Fixture owner: this file owns handlers, live state and promises;
// the real install gate/request policy run without Electron, processes or network.
// Trigger: Local Backend IPC assembly, admission or readiness changes.
// Minimum entry: node --test apps/desktop/electron/local-backend-ipc.test.mjs
// Does not prove Backend account authorization, native IPC transport or descriptor corner cases.
import assert from "node:assert/strict";
import test from "node:test";
import { registerLocalBackendIpc } from "./local-backend-ipc.mjs";
import { createDesktopInstallLifecycleGate } from "./desktop-update-install-lifecycle.mjs";

function fixture(overrides = {}) {
  const handlers = new Map();
  const calls = [];
  const gate = createDesktopInstallLifecycleGate();
  const response = { status: 200, headers: [], body: new Uint8Array([1, 2]) };
  let reportFailure;
  const failureReported = new Promise((resolve) => {
    reportFailure = resolve;
  });
  const state = {
    allowed: true,
    closing: false,
    hostAvailable: true,
    acceptsProof: true,
    prepared: false,
    complete: false,
    stepFailure: null,
  };
  let completion;
  registerLocalBackendIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    requireAuthorizedRenderer: () => {
      if (!state.allowed) throw new Error("unauthorized");
    },
    rendererIpcAuthorized: () => state.allowed,
    desktopInstallLifecycle: gate,
    requireDesktopOperationalWork: (operation) => {
      if (!state.hostAvailable) throw new Error("host unavailable");
      calls.push(["admit", operation]);
    },
    startLocalBackendForRenderer: async () => {
      calls.push(["start"]);
      return "bootstrap";
    },
    shutdownLocalBackendProcess: async () => {
      calls.push(["shutdown"]);
    },
    localBackendRendererRequest: async (request) => {
      calls.push(["request", request]);
      return response;
    },
    localBackendSubscribe: async (after) => {
      calls.push(["subscribe", after]);
      return after;
    },
    observability: {
      measureLocalApi: (request, forward) => {
        calls.push(["measure", request]);
        return forward("operation-1");
      },
    },
    nativeBestEffortFailure: (...args) =>
      calls.push(["policy-failure", ...args]),
    invalidateBrowserAuthority: () => calls.push(["invalidate"]),
    supportsExternalDesktopModels: true,
    ensureDesktopModelsRecoveryPrepared: async () => {
      calls.push(["prepare"]);
    },
    isDesktopModelPrepared: () => state.prepared,
    isClosing: () => state.closing,
    rendererBusinessReadiness: {
      accept: () => {
        calls.push(["proof"]);
        return state.acceptsProof;
      },
    },
    getStartupReadiness: () => ({
      businessReady: () => calls.push(["business-ready"]),
    }),
    startupPipeline: {
      completed: () => state.complete,
      runStep: (step) => {
        calls.push(["step", step]);
        completion = state.stepFailure
          ? Promise.reject(state.stepFailure)
          : Promise.resolve(step.run());
        return completion;
      },
    },
    publishStartupStage: async (...args) => {
      calls.push(["publish", ...args]);
    },
    handleStartupFailure: reportFailure,
    ...overrides,
  });
  return {
    handlers,
    calls,
    state,
    gate,
    response,
    failureReported,
    completion: () => completion,
    invoke: (name, argument) =>
      handlers.get(`local-backend:${name}`)({}, argument),
  };
}

test("authorizes every broker operation before touching backend work or readiness proof", () => {
  const f = fixture();
  assert.equal(f.handlers.size, 6);
  f.state.allowed = false;
  for (const name of ["start", "shutdown", "recover", "request", "subscribe"]) {
    assert.throws(() => f.invoke(name), /unauthorized/u);
  }
  assert.equal(f.invoke("business-ready", {}), false);
  assert.deepEqual(f.calls, []);
});

test("normalizes before admission and preserves policy failures and byte responses", async () => {
  const f = fixture();
  f.state.hostAvailable = false;
  const invalid = f.invoke("request", {
    method: "GET",
    path: "/v1/snapshot",
    ownerId: "untrusted",
  });
  assert.deepEqual(invalid, {
    status: 400,
    headers: [],
    body: new Uint8Array(),
  });
  assert.deepEqual(
    f.calls.map(([name]) => name),
    ["policy-failure"],
  );
  f.state.hostAvailable = true;
  f.calls.length = 0;
  const response = await f.invoke("request", {
    method: "GET",
    path: "/v1/snapshot",
    headers: [
      ["authorization", "untrusted"],
      ["accept", "application/json"],
    ],
  });
  assert.equal(response, f.response);
  assert.deepEqual(
    f.calls.map(([name]) => name),
    ["admit", "measure", "request"],
  );
  assert.deepEqual(f.calls.at(-1)[1], {
    method: "GET",
    path: "/v1/snapshot",
    headers: [["accept", "application/json"]],
    body: null,
    diagnosticOperationId: "operation-1",
  });
});

test("freezes work during install and admits only recovery start, reads and replay until recovery finishes", async () => {
  const f = fixture();
  await f.gate.beginInstall();
  await assert.rejects(f.invoke("start"));
  await assert.rejects(f.invoke("subscribe", 7));
  f.gate.beginRecovery();
  assert.equal(await f.invoke("start"), "bootstrap");
  assert.equal(
    await f.invoke("request", { method: "GET", path: "/v1/snapshot" }),
    f.response,
  );
  assert.equal(await f.invoke("subscribe", 7), 7);
  await assert.rejects(
    f.invoke("request", { method: "POST", path: "/v1/threads" }),
  );
  f.gate.finishRecovery();
  assert.equal(
    await f.invoke("request", { method: "POST", path: "/v1/threads" }),
    f.response,
  );
  await f.invoke("shutdown");
  assert.deepEqual(
    f.calls.filter(([name]) =>
      ["start", "subscribe", "shutdown"].includes(name),
    ),
    [["start"], ["subscribe", 7], ["shutdown"]],
  );
});

test("invalidates browser authority before forwarding an account mutation", async () => {
  const f = fixture();
  await f.invoke("request", { method: "POST", path: "/v1/account/logout" });
  assert.deepEqual(
    f.calls.map(([name]) => name),
    ["admit", "measure", "invalidate", "request"],
  );
});

test("meeting preparation remains nonblocking and a prepared retry reaches the backend", async () => {
  const f = fixture();
  const request = {
    method: "POST",
    path: "/v1/meeting-transcription/resume",
    headers: [["x-catalyst-request-id", "meeting-1"]],
  };
  assert.equal((await f.invoke("request", request)).status, 503);
  assert.equal(f.calls.filter(([name]) => name === "prepare").length, 1);
  assert.equal(f.calls.filter(([name]) => name === "request").length, 0);
  f.state.prepared = true;
  assert.equal(await f.invoke("request", request), f.response);
});

test("readiness respects live terminal state and publishes through the existing startup dependency", async () => {
  const f = fixture();
  f.state.closing = true;
  assert.equal(f.invoke("business-ready", {}), false);
  assert.deepEqual(f.calls, []);
  f.state.closing = false;
  f.state.acceptsProof = false;
  assert.equal(f.invoke("business-ready", {}), false);
  f.state.acceptsProof = true;
  assert.equal(f.invoke("business-ready", {}), true);
  await f.completion();
  const step = f.calls.find(([name]) => name === "step")[1];
  assert.equal(step.id, "renderer-business-ready");
  assert.deepEqual(step.dependsOn, ["local-backend-ready"]);
  f.state.complete = true;
  assert.equal(f.invoke("business-ready", {}), true);
  assert.equal(f.calls.filter(([name]) => name === "step").length, 1);
  assert.equal(f.calls.filter(([name]) => name === "publish").length, 2);
});

test("startup step rejection reaches the existing failure owner", async () => {
  const f = fixture();
  const failure = new Error("startup stage failed");
  f.state.stepFailure = failure;
  assert.equal(f.invoke("business-ready", {}), true);
  assert.equal(await f.failureReported, failure);
});


test("manual recovery coalesces callers, fences requests and waits for shutdown before a single start", async () => {
  let release;
  const stopping = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const f = fixture({
    shutdownLocalBackendProcess: async () => { calls.push("shutdown"); await stopping; },
    startLocalBackend: async () => { calls.push("start"); return "replacement"; },
  });
  const first = f.invoke("recover");
  assert.equal(f.invoke("recover"), first);
  assert.throws(() => f.invoke("request", { method: "GET", path: "/v1/snapshot" }), /being recovered/u);
  assert.throws(() => f.invoke("subscribe", 0), /being recovered/u);
  await Promise.resolve();
  assert.deepEqual(calls, ["shutdown"]);
  release();
  assert.equal(await first, "replacement");
  assert.deepEqual(calls, ["shutdown", "start"]);
  assert.equal(f.calls.filter(([name]) => name === "invalidate").length, 1);
  assert.equal(f.calls.some(([name]) => name === "start"), false);
});

test("manual recovery does not start after failed cleanup and permits an explicit retry", async () => {
  let fail = true;
  let starts = 0;
  const f = fixture({
    shutdownLocalBackendProcess: async () => { if (fail) throw new Error("cleanup incomplete"); },
    startLocalBackend: async () => { starts += 1; return "replacement"; },
  });
  await assert.rejects(f.invoke("recover"), /cleanup incomplete/u);
  assert.equal(starts, 0);
  fail = false;
  assert.equal(await f.invoke("recover"), "replacement");
  assert.equal(starts, 1);
});

test("manual recovery obeys closing and update admission before touching the backend", async () => {
  const f = fixture();
  f.state.closing = true;
  assert.throws(() => f.invoke("recover"), /closing/u);
  f.state.closing = false;
  await f.gate.beginInstall();
  await assert.rejects(f.invoke("recover"), /update installation/u);
  assert.equal(f.calls.some(([name]) => name === "shutdown" || name === "start" || name === "invalidate"), false);
});


test("manual recovery rechecks installation after shutdown before restarting", async () => {
  let releaseShutdown;
  let observeShutdown;
  const entered = new Promise((resolve) => { observeShutdown = resolve; });
  const pending = new Promise((resolve) => { releaseShutdown = resolve; });
  let starts = 0;
  const f = fixture({
    shutdownLocalBackendProcess: async () => { observeShutdown(); await pending; },
    startLocalBackend: async () => { starts += 1; },
  });
  const operation = f.invoke("recover");
  await entered;
  const installing = f.gate.beginInstall();
  const rejected = assert.rejects(operation, /update installation/u);
  releaseShutdown();
  await rejected;
  await installing;
  assert.equal(starts, 0);
});

test("manual recovery takes automatic recovery ownership before entering the lifecycle queue", async () => {
  let releaseOwner;
  const pending = new Promise((resolve) => { releaseOwner = resolve; });
  const calls = [];
  const f = fixture({
    runManualRecovery: async (task) => {
      calls.push("takeover");
      await pending;
      try { return await task(); } finally { calls.push("release"); }
    },
    shutdownLocalBackendProcess: async () => { calls.push("shutdown"); },
    startLocalBackend: async () => { calls.push("start"); return "replacement"; },
  });
  const operation = f.invoke("recover");
  assert.deepEqual(calls, ["takeover"]);
  assert.equal(f.invoke("recover"), operation);
  releaseOwner();
  assert.equal(await operation, "replacement");
  assert.deepEqual(calls, ["takeover", "shutdown", "start", "release"]);
});
