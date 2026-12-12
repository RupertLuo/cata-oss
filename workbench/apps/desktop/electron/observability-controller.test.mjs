import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  classifyLocalBackendTransportFailure,
  classifyLocalApiOperation,
  createObservabilityController,
} from "./observability-controller.mjs";
import { validateObservabilityEventInput } from "./observability-store.mjs";

const DIAGNOSTIC_CONTRACT = JSON.parse(readFileSync(
  new URL("../../../crates/local-api/tests/fixtures/diagnostic-contract-v1.json", import.meta.url),
  "utf8",
));

function fixture() {
  const records = [];
  let id = 0;
  let mono = 10;
  const controller = createObservabilityController({
    writer: { write: (record) => {
      assert.equal(validateObservabilityEventInput(record), true);
      records.push(record);
      return true;
    } },
    nowWall: () => 1_700_000_000_000,
    nowMono: () => mono,
    processId: 42,
    randomId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
  });
  return { controller, records, tick: (value) => { mono += value; } };
}

test("injects Main-owned identities and rejects Renderer text or extra keys", () => {
  const { controller, records } = fixture();
  const navigationId = controller.navigationStarted();
  controller.serviceStarted("service-instance-0001");

  assert.equal(controller.recordRendererEventForNavigation(navigationId, {
    schemaVersion: 1,
    name: "snapshotHydrate",
    outcome: "succeeded",
    durationMs: 12,
    count: null,
  }), true);
  assert.equal(controller.recordRendererEventForNavigation(navigationId, {
    schemaVersion: 1,
    name: "snapshotHydrate",
    outcome: "failed",
    durationMs: 12,
    count: null,
    path: "/private/customer.txt",
  }), false);
  const record = records.at(-1);
  assert.equal(record.navigationId, navigationId);
  assert.equal(record.serviceInstanceId, "service-instance-0001");
  assert.equal(JSON.stringify(records).includes("customer"), false);
});

test("records only fixed update phases, bounded counts, and enum codes", () => {
  const { controller, records } = fixture();
  assert.equal(controller.recordUpdate("updateReadiness", "succeeded", {
    code: "automation_run",
    count: 2,
    releaseNotes: "private notes",
    path: "/private/customer.txt",
  }), true);
  assert.equal(controller.recordUpdate("arbitraryPhase", "succeeded", { count: 1 }), false);
  assert.equal(controller.recordUpdate("updateDrain", "failed", {
    code: "customer/task/123",
    count: 2_000_000,
  }), true);
  assert.deepEqual(records.map(({ name, code, count }) => ({ name, code, count })), [
    { name: "updateReadiness", code: "automation_run", count: 2 },
    { name: "updateDrain", code: null, count: null },
  ]);
  assert.equal(JSON.stringify(records).includes("private"), false);
  assert.equal(JSON.stringify(records).includes("customer"), false);
});

test("rejects a late Renderer event from the previous navigation", () => {
  const { controller, records } = fixture();
  const oldNavigationId = controller.navigationStarted();
  const newNavigationId = controller.navigationStarted();
  const event = {
    schemaVersion: 1,
    name: "eventReplay",
    outcome: "succeeded",
    durationMs: 7,
    count: 1,
  };

  assert.equal(controller.recordRendererEventForNavigation(oldNavigationId, event), false);
  assert.equal(controller.recordRendererEventForNavigation(newNavigationId, event), true);
  assert.deepEqual(
    records.filter(({ name }) => name === "publicationSuppressed")
      .map(({ outcome, code }) => ({ outcome, code })),
    [{ outcome: "succeeded", code: "publication_suppressed" }],
  );
  assert.equal(records.filter(({ name }) => name === "eventReplay").length, 1);
  assert.equal(records.at(-1).navigationId, newNavigationId);
});

test("assigns process roles and keeps a failed service attempt generation distinct from retry", () => {
  const { controller, records } = fixture();
  const navigationId = controller.navigationStarted(314);
  controller.recordRendererEventForNavigation(navigationId, {
    schemaVersion: 1,
    name: "rendererBootstrap",
    outcome: "started",
    durationMs: 0,
    count: 1,
  });
  controller.serviceStarting();
  controller.recordLocalBackendStage({ stage: "agentRuntimeHandshake", elapsedMs: 4 });
  controller.serviceStopped("failed", "spawn_failed");
  controller.serviceStarting();
  controller.serviceStarted("service-instance-0002");

  const renderer = records.find(({ name }) => name === "rendererBootstrap");
  const handshake = records.find(({ name }) => name === "agentRuntimeHandshake");
  assert.equal(renderer.processRole, "renderer");
  assert.match(renderer.processInstanceId, /^renderer-314-/u);
  assert.equal(handshake.processRole, "agent-runtime-adapter");
  assert.equal(handshake.serviceGeneration, 1);
  assert.equal(records.at(-1).serviceGeneration, 2);
  assert.equal(records.at(-1).processRole, "local-backend");
  controller.serviceStopped("succeeded");
  controller.navigationStarted(315);
  assert.equal(records.at(-1).name, "rendererNavigation");
  assert.equal(records.at(-1).serviceGeneration, null);
});

test("attributes Backend elapsed deltas to the stage that just completed", () => {
  const { controller, records } = fixture();
  controller.serviceStarting();
  controller.recordLocalBackendStage({ stage: "preparingData", elapsedMs: 3 });
  controller.recordLocalBackendStage({ stage: "agentRuntimeStarting", elapsedMs: 11 });
  controller.recordLocalBackendStage({ stage: "agentRuntimeHandshake", elapsedMs: 29 });

  const preparing = records.filter(({ name }) => name === "preparingData");
  const process = records.filter(({ name }) => name === "agentRuntimeProcess");
  assert.deepEqual(preparing.map(({ outcome, durationMs }) => [outcome, durationMs]), [
    ["started", null],
    ["succeeded", 8],
  ]);
  assert.deepEqual(process.map(({ outcome, durationMs }) => [outcome, durationMs]), [
    ["started", null],
    ["succeeded", 18],
  ]);
});

test("computes Electron milestone durations from a monotonic clock", () => {
  const { controller, records, tick } = fixture();
  tick(5);
  controller.recordStartupStage("electronReady");
  tick(7);
  controller.recordStartupStage("vendorCheckComplete");
  controller.recordStartupStage("coreSpawnRequested");
  tick(11);
  controller.recordStartupStage("coreProcessStarted");
  tick(23);
  controller.recordStartupStage("coreTransportReady");
  controller.recordStartupStage("rendererLoadStarted");
  tick(31);
  controller.recordStartupStage("rendererReady");

  assert.equal(records.find(({ name }) => name === "electronReady").durationMs, 5);
  assert.equal(records.find(({ name }) => name === "vendorCheck").durationMs, 7);
  assert.deepEqual(
    records.filter(({ name }) => name === "localBackendSpawn").map(({ outcome, durationMs }) => [outcome, durationMs]),
    [["started", null], ["succeeded", 11]],
  );
  assert.equal(
    records.find(({ name, outcome }) => name === "localBackendProcess" && outcome === "succeeded").durationMs,
    23,
  );
  assert.equal(
    records.find(({ name, outcome }) => name === "rendererLoad" && outcome === "succeeded").durationMs,
    31,
  );
});

test("closes the precise Electron service-start phase on failure", () => {
  const first = fixture();
  first.controller.serviceStarting();
  first.controller.recordStartupStage("coreSpawnRequested");
  first.tick(9);
  first.controller.serviceStartFailed("spawn_failed");
  assert.deepEqual(
    first.records.filter(({ name }) => name === "localBackendSpawn").map(({ outcome, durationMs, code }) => [outcome, durationMs, code]),
    [["started", null, null], ["failed", 9, "spawn_failed"]],
  );

  const second = fixture();
  second.controller.serviceStarting();
  second.controller.recordStartupStage("coreSpawnRequested");
  second.tick(4);
  second.controller.recordStartupStage("coreProcessStarted");
  second.tick(13);
  second.controller.serviceStartFailed("handshake_failed");
  assert.deepEqual(
    second.records.filter(({ name, kind }) => name === "localBackendProcess" && kind === "stage").map(({ outcome, durationMs, code }) => [outcome, durationMs, code]),
    [["started", null, null], ["failed", 13, "handshake_failed"]],
  );
});

test("records mock authority transitions without account or owner identity", () => {
  const { controller, records } = fixture();
  controller.serviceStarting();
  controller.serviceStarted("service-instance-0001");
  const secretFields = {
    accountId: "customer-account-a",
    ownerNamespaceId: "owner-private-a",
    user: { email: "customer@example.test" },
  };
  controller.recordAccountState({ ...secretFields, access: "signedOut", accountEpoch: 1, authoritySource: "live" });
  controller.recordAccountState({ ...secretFields, access: "active", accountEpoch: 2, authoritySource: "live" });
  controller.recordAccountState({ ...secretFields, access: "active", accountEpoch: 3, authoritySource: "lastKnownGood" });
  controller.recordAccountState({ ...secretFields, access: "active", accountEpoch: 4, authoritySource: "live" });
  controller.recordRuntimeState({ state: "starting" });
  controller.recordRuntimeState({ state: "ready" });
  controller.recordRuntimeState({ state: "degraded" });
  controller.recordRuntimeState({ state: "ready" });

  const authority = records.filter(({ kind }) => kind === "state");
  assert.deepEqual(
    authority.filter(({ name }) => name === "authorityActive").map(({ outcome, count }) => [outcome, count]),
    [["succeeded", 2], ["degraded", 3], ["recovered", 4]],
  );
  assert.deepEqual(
    authority.filter(({ name }) => name === "runtimeReady").map(({ outcome }) => outcome),
    ["succeeded", "recovered"],
  );
  const serialized = JSON.stringify(authority);
  assert.doesNotMatch(serialized, /customer-account|owner-private|example\.test/u);
});

test("records only bounded current-service resync evidence", () => {
  const { controller, records } = fixture();
  controller.serviceStarting();
  controller.serviceStarted("service-instance-0001");
  assert.equal(controller.recordResync(42), true);
  assert.equal(controller.recordResync(Number.MAX_SAFE_INTEGER), false);
  const resync = records.at(-1);
  assert.deepEqual(
    { name: resync.name, outcome: resync.outcome, count: resync.count, code: resync.code },
    { name: "resync", outcome: "resync", count: 42, code: "resync_required" },
  );
});

test("accepts only bounded fixed performance metrics", () => {
  const { controller, records } = fixture();
  const navigationId = controller.navigationStarted(314);
  assert.equal(controller.recordRendererEventForNavigation(navigationId, {
    schemaVersion: 1,
    name: "rendererLongTask",
    outcome: "succeeded",
    durationMs: 87,
    count: 3,
  }), true);
  assert.equal(controller.recordHostMetric("electronEventLoopLag", {
    durationMs: 24,
    count: 1,
  }), true);
  assert.equal(controller.recordHostMetric("electronRssMiB", { count: 412 }), true);
  assert.equal(controller.recordHostMetric("rendererLongTask", { count: 1 }), false);

  const metrics = records.filter(({ kind }) => kind === "metric");
  assert.deepEqual(metrics.map(({ processRole, name, durationMs, count }) => ({
    processRole, name, durationMs, count,
  })), [
    { processRole: "renderer", name: "rendererLongTask", durationMs: 87, count: 3 },
    { processRole: "electron", name: "electronEventLoopLag", durationMs: 24, count: 1 },
    { processRole: "electron", name: "electronRssMiB", durationMs: null, count: 412 },
  ]);
});

test("classifies routes without retaining query or resource identifiers", () => {
  assert.equal(classifyLocalApiOperation({ method: "GET", path: "/v1/threads/customer-thread?token=secret" }), "localApiConversationRead");
  assert.equal(classifyLocalApiOperation({ method: "POST", path: "/v1/account/login" }), "localApiAccountMutation");
  assert.equal(classifyLocalApiOperation({ method: "GET", path: "not a local uri" }), "localApiOther");
  for (const [method, path, expected] of [
    ["GET", "/v1/interactions/private-id", "localApiConversationRead"],
    ["GET", "/v1/artifacts/private-id", "localApiConversationRead"],
    ["POST", "/v1/tasks/private-id", "localApiWorkspaceMutation"],
    ["GET", "/v1/file-roots/private-id", "localApiWorkspaceRead"],
    ["DELETE", "/v1/credentials/private-id", "localApiProviderMutation"],
    ["GET", "/v1/automation-runs", "localApiAutomationRead"],
    ["POST", "/v1/meeting-transcription/start", "localApiMeetingMutation"],
    ["GET", "/v1/ppt-pro/templates", "localApiWorkspaceRead"],
    ["GET", "/v1/research-repository/reports", "localApiResearchRead"],
    ["GET", "/v1/capabilities?account=secret", "localApiRuntimeRead"],
    ["GET", "/v1/desktop/qcc-browser/authority", "localApiOther"],
  ]) {
    assert.equal(classifyLocalApiOperation({ method, path }), expected);
  }
});

test("measures IPC without changing the response and maps stable results", async () => {
  const { controller, records, tick } = fixture();
  controller.navigationStarted();
  controller.serviceStarted("service-instance-0001");
  const response = {
    status: 409,
    headers: [],
    body: new TextEncoder().encode(JSON.stringify({ code: "account_changed" })),
  };
  const result = await controller.measureLocalApi(
    { method: "POST", path: "/v1/threads/private-id/turns", body: "secret" },
    async (operationId) => {
      assert.match(operationId, /^[0-9a-f-]{36}$/u);
      tick(27);
      return response;
    },
  );

  assert.equal(result, response);
  assert.equal(records.at(-1).outcome, "account_changed");
  assert.equal(records.at(-1).durationMs, 27);
  assert.equal(JSON.stringify(records).includes("private-id"), false);
  assert.equal(JSON.stringify(records).includes("secret"), false);
});

test("maps only fixed Local Backend transport failures into bounded diagnostics", async () => {
  assert.deepEqual(
    classifyLocalBackendTransportFailure({ code: "local_backend_request_timeout", message: "secret" }),
    { outcome: "timeout", code: "timeout" },
  );
  assert.deepEqual(
    classifyLocalBackendTransportFailure({ code: "local_backend_transport_protocol_error" }),
    { outcome: "failed", code: "protocol_invalid" },
  );
  assert.deepEqual(
    classifyLocalBackendTransportFailure({ code: "local_backend_transport_overloaded" }),
    { outcome: "failed", code: "overloaded" },
  );

  const { controller, records } = fixture();
  await assert.rejects(
    controller.measureLocalApi({ method: "GET", path: "/v1/snapshot" }, async () => {
      throw Object.assign(new Error("must-not-cross"), {
        code: "local_backend_transport_unwritable",
      });
    }),
    /must-not-cross/u,
  );
  assert.equal(records.at(-1).code, "transport_unwritable");
  assert.equal(JSON.stringify(records).includes("must-not-cross"), false);
});

test("records timeout as wait detachment without claiming operation cancellation", async () => {
  const { controller, records } = fixture();
  controller.navigationStarted();
  controller.serviceStarted("service-instance-0001");
  await assert.rejects(
    controller.measureLocalApi({ method: "GET", path: "/v1/snapshot" }, async () => {
      throw Object.assign(new Error("late work may continue"), {
        code: "local_backend_request_timeout",
      });
    }),
    /late work may continue/u,
  );
  const operation = records.find(({ outcome }) => outcome === "timeout");
  const detached = records.find(({ name }) => name === "waitDetached");
  assert.equal(detached.operationId, operation.operationId);
  assert.equal(detached.outcome, "succeeded");
  assert.equal(detached.code, "wait_detached");
  assert.equal(records.some(({ outcome }) => outcome === "cancelled"), false);
});

test("writer failure is a no-op and never replaces the business outcome", async () => {
  const controller = createObservabilityController({
    writer: { write: () => { throw new Error("disk full"); } },
  });
  const expected = { status: 200, headers: [], body: "" };
  assert.equal(await controller.measureLocalApi(
    { method: "GET", path: "/v1/snapshot" },
    async () => expected,
  ), expected);
});

test("identity or clock failure disables diagnostics without changing the request", async () => {
  const expected = { status: 204, headers: [], body: "" };
  const controller = createObservabilityController({
    randomId: () => { throw new Error("random unavailable"); },
  });
  assert.equal(await controller.measureLocalApi(
    { method: "GET", path: "/v1/snapshot" },
    async (operationId) => {
      assert.equal(operationId, null);
      return expected;
    },
  ), expected);
  assert.doesNotThrow(() => controller.navigationStarted());
  assert.doesNotThrow(() => controller.serviceStarting());
  assert.equal(controller.recordLifecycleTerminal("processTreeForceStopped"), false);
  assert.deepEqual(Object.keys(controller.lossSnapshot()).sort(), [
    "electron.operationContexts",
    "localBackend.runtimeObserver",
    "localBackend.runtimeRelay",
    "localBackend.runtimeSequence",
    "localBackend.stdioDiagnostic",
  ].sort());
  assert.equal(Object.values(controller.lossSnapshot()).every(
    ({ completeness }) => completeness === "unavailable",
  ), true);

  let calls = 0;
  const laterFailure = createObservabilityController({
    randomId: () => {
      calls += 1;
      if (calls <= 2) return `00000000-0000-4000-8000-${String(calls).padStart(12, "0")}`;
      throw new Error("random unavailable later");
    },
    nowMono: () => 1,
  });
  assert.equal(await laterFailure.measureLocalApi({}, async (operationId) => {
    assert.equal(operationId, null);
    return expected;
  }), expected);
});

test("accepts a split-chunk Backend completion after the Electron response", async () => {
  const { controller, records } = fixture();
  controller.serviceStarting();
  controller.serviceStarted("service-instance-0001");
  let operationId;
  await controller.measureLocalApi({ method: "GET", path: "/v1/threads" }, async (captured) => {
    operationId = captured;
    return { status: 200, body: "", headers: [] };
  });
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "localBackend",
      operationId,
      operation: "localApiThreadRead",
      result: "ok",
      durationMs: 19,
    },
  }), true);
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-old",
    event: {
      component: "agentRuntime",
      phase: "terminal",
      sequence: 2,
      runtimeRequestId: 9,
      parentOperationId: null,
      operation: "agentRuntimeTurnStart",
      result: "remote",
      durationMs: 31,
    },
  }), false);
  assert.equal(records.some(({ name }) => name === "localApiConversationRead"), true);
  assert.deepEqual(
    records.filter(({ name }) => name === "staleGenerationDiscarded")
      .map(({ outcome, code }) => ({ outcome, code })),
    [{ outcome: "stale", code: "stale_generation_discarded" }],
  );
  assert.equal(JSON.stringify(records).includes("ThreadRead"), false);
});

test("keeps cancel intent distinct from a proven cancelled operation", async () => {
  for (const [stableCode, terminal, outcome] of [
    ["request_cancelled", "cancelRequested", "succeeded"],
    ["operation_cancelled", "operationCancelled", "cancelled"],
  ]) {
    const { controller, records } = fixture();
    controller.serviceStarted("service-instance-0001");
    await controller.measureLocalApi(
      { method: "POST", path: "/v1/threads/thread/turns/turn/interrupt" },
      async () => ({
        status: 409,
        headers: [],
        body: Buffer.from(JSON.stringify({ code: stableCode })).toString("base64"),
      }),
    );
    const lifecycle = records.find(({ name }) => name === terminal);
    assert.equal(lifecycle.outcome, outcome);
    assert.equal(lifecycle.operationId === null, false);
  }
});

test("pairs Runtime started and terminal evidence with generation-local identity", () => {
  const { controller, records } = fixture();
  controller.serviceStarted("service-instance-0001");
  const frame = structuredClone(DIAGNOSTIC_CONTRACT.frame);
  frame.serviceInstanceId = "service-instance-0001";

  const started = structuredClone(frame);
  started.event = {
    component: "agentRuntime",
    phase: "started",
    sequence: 2,
    runtimeRequestId: frame.event.runtimeRequestId,
    parentOperationId: frame.event.parentOperationId,
    operation: frame.event.operation,
  };
  assert.equal(controller.recordBackendDiagnostic(started), true);
  assert.equal(controller.recordBackendDiagnostic(frame), true);
  assert.equal(controller.recordBackendDiagnostic(frame), false);
  const runtimeRecords = records.filter(({ name }) => name === "agentRuntimeConversationRead");
  assert.deepEqual(runtimeRecords.map(({ outcome }) => outcome), ["started", "timeout"]);
  const record = runtimeRecords.at(-1);
  assert.equal(record.operationId, null);
  assert.equal(record.runtimeRequestId, 17);
  const loss = controller.lossSnapshot();
  assert.deepEqual(loss["localBackend.runtimeObserver"], {
    accepted: 4,
    forwarded: 3,
    persisted: null,
    dropped: 1,
    rejected: 0,
    completeness: "lower_bound",
  });
  assert.equal(loss["localBackend.stdioDiagnostic"].dropped, 1);
  assert.deepEqual(loss["localBackend.runtimeSequence"], {
    accepted: 2,
    forwarded: 2,
    persisted: null,
    dropped: 1,
    rejected: 1,
    completeness: "lower_bound",
  });

  controller.serviceStopped();
  controller.serviceStarted("service-instance-0002");
  frame.serviceInstanceId = "service-instance-0002";
  started.serviceInstanceId = "service-instance-0002";
  started.event.sequence = 1;
  frame.event.sequence = 2;
  assert.equal(controller.recordBackendDiagnostic(started), true);
  assert.equal(controller.recordBackendDiagnostic(frame), true);
  assert.equal(
    controller.lossSnapshot()["localBackend.runtimeObserver"].accepted,
    8,
  );
});

test("freezes exact Runtime queue and sequence evidence at a diagnostic export cut", () => {
  const { controller, records } = fixture();
  controller.serviceStarted("service-instance-0001");
  const exportId = "00000000-0000-4000-8000-000000000099";
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnosticExportFinal",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    exportId,
    finalSequence: 0,
    lossSummary: {
      schemaVersion: 1,
      runtimeObserver: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
      runtimeRelay: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
      stdioDiagnostic: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
    },
  }), true);
  const afterCut = {
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "agentRuntime",
      phase: "started",
      sequence: 1,
      runtimeRequestId: 41,
      parentOperationId: null,
      operation: "agentRuntimeThreadRead",
    },
    lossSummary: {
      schemaVersion: 1,
      runtimeObserver: { accepted: 1, forwarded: 1, dropped: 0, rejected: 0 },
      runtimeRelay: { accepted: 1, forwarded: 1, dropped: 0, rejected: 0 },
      stdioDiagnostic: { accepted: 1, forwarded: 1, dropped: 0, rejected: 0 },
    },
  };
  assert.equal(controller.recordBackendDiagnostic(afterCut), true);
  const frozen = controller.lossSnapshot(exportId);
  for (const queueId of [
    "localBackend.runtimeObserver", "localBackend.runtimeRelay",
    "localBackend.stdioDiagnostic", "localBackend.runtimeSequence",
  ]) {
    assert.equal(frozen[queueId].completeness, "exact");
    assert.equal(frozen[queueId].dropped, 0);
    assert.equal(frozen[queueId].rejected, 0);
  }
  assert.equal(records.some(({ runtimeRequestId }) => runtimeRequestId === 41), false);
  assert.equal(controller.releaseDiagnosticExport(exportId), true);
  assert.equal(records.some(({ runtimeRequestId }) => runtimeRequestId === 41), true);
});

test("a final watermark exposes Runtime tail loss instead of claiming zero loss", () => {
  const { controller } = fixture();
  controller.serviceStarted("service-instance-0001");
  const exportId = "00000000-0000-4000-8000-000000000098";
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnosticExportFinal",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    exportId,
    finalSequence: 1,
    lossSummary: {
      schemaVersion: 1,
      runtimeObserver: { accepted: 1, forwarded: 0, dropped: 1, rejected: 0 },
      runtimeRelay: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
      stdioDiagnostic: { accepted: 0, forwarded: 0, dropped: 0, rejected: 0 },
    },
  }), true);
  const frozen = controller.lossSnapshot(exportId);
  assert.equal(frozen["localBackend.runtimeObserver"].dropped, 1);
  assert.equal(frozen["localBackend.runtimeSequence"].dropped, 1);
  assert.equal(frozen["localBackend.runtimeSequence"].completeness, "exact");
  controller.releaseDiagnosticExport(exportId);
});

test("keeps Runtime evidence lower-bound when the service generation changes before a final cut", () => {
  const { controller } = fixture();
  controller.serviceStarted("service-instance-0001");
  controller.serviceStopped();
  controller.serviceStarted("service-instance-0002");
  const snapshot = controller.lossSnapshot("00000000-0000-4000-8000-000000000099");
  for (const queueId of [
    "localBackend.runtimeObserver", "localBackend.runtimeRelay",
    "localBackend.stdioDiagnostic", "localBackend.runtimeSequence",
  ]) {
    assert.notEqual(snapshot[queueId].completeness, "exact");
  }
});

test("records caller detachment as uncertainty rather than a lifecycle terminal", () => {
  const { controller, records } = fixture();
  controller.serviceStarted("service-instance-0001");
  const started = structuredClone(DIAGNOSTIC_CONTRACT.frame);
  started.serviceInstanceId = "service-instance-0001";
  started.event = {
    component: "agentRuntime",
    phase: "started",
    sequence: 1,
    runtimeRequestId: 18,
    parentOperationId: null,
    operation: "agentRuntimeThreadRead",
  };
  const terminal = structuredClone(started);
  terminal.event = {
    ...started.event,
    phase: "terminal",
    sequence: 2,
    result: "callerDetached",
    durationMs: 8,
  };
  assert.equal(controller.recordBackendDiagnostic(started), true);
  assert.equal(controller.recordBackendDiagnostic(terminal), true);
  assert.deepEqual(
    records.filter(({ runtimeRequestId }) => runtimeRequestId === 18)
      .map(({ outcome, code }) => ({ outcome, code })),
    [
      { outcome: "started", code: null },
      { outcome: "degraded", code: "caller_detached" },
    ],
  );
});

test("keeps a late Runtime terminal in the immutable start navigation context", async () => {
  const { controller, records } = fixture();
  const navigationA = controller.navigationStarted();
  controller.serviceStarted("service-instance-0001");
  let operationId;
  await controller.measureLocalApi({ method: "GET", path: "/v1/threads" }, async (captured) => {
    operationId = captured;
    return { status: 200, body: "", headers: [] };
  });
  const started = {
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "agentRuntime",
      phase: "started",
      sequence: 1,
      runtimeRequestId: 21,
      parentOperationId: operationId,
      operation: "agentRuntimeThreadRead",
    },
  };
  assert.equal(controller.recordBackendDiagnostic(started), true);
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "localBackend",
      operationId,
      operation: "localApiThreadRead",
      result: "ok",
      durationMs: 5,
    },
  }), true);
  const navigationB = controller.navigationStarted();
  assert.notEqual(navigationA, navigationB);
  assert.equal(controller.recordBackendDiagnostic({
    ...started,
    event: {
      ...started.event,
      phase: "terminal",
      sequence: 2,
      result: "ok",
      durationMs: 9,
    },
  }), true);
  const runtime = records.filter(({ runtimeRequestId }) => runtimeRequestId === 21);
  assert.deepEqual(runtime.map(({ navigationId }) => navigationId), [navigationA, navigationA]);
  assert.deepEqual(runtime.map(({ operationId: parent }) => parent), [operationId, operationId]);
});

test("correlates Runtime started after its Local Backend completion", async () => {
  const { controller, records } = fixture();
  const navigationId = controller.navigationStarted();
  controller.serviceStarted("service-instance-0001");
  let operationId;
  await controller.measureLocalApi({ method: "GET", path: "/v1/threads" }, async (captured) => {
    operationId = captured;
    return { status: 200, body: "", headers: [] };
  });
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "localBackend",
      operationId,
      operation: "localApiThreadRead",
      result: "ok",
      durationMs: 5,
    },
  }), true);
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "agentRuntime",
      phase: "started",
      sequence: 1,
      runtimeRequestId: 22,
      parentOperationId: operationId,
      operation: "agentRuntimeThreadRead",
    },
  }), true);

  const runtime = records.find(({ runtimeRequestId }) => runtimeRequestId === 22);
  assert.equal(runtime.navigationId, navigationId);
  assert.equal(runtime.operationId, operationId);
  assert.equal(runtime.serviceInstanceId, "service-instance-0001");
});

test("rejects duplicate Local Backend completions while retaining Runtime correlation", async () => {
  const { controller } = fixture();
  controller.serviceStarted("service-instance-0001");
  let operationId;
  await controller.measureLocalApi({ method: "GET", path: "/v1/threads" }, async (captured) => {
    operationId = captured;
    return { status: 200, body: "", headers: [] };
  });
  const completion = {
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "localBackend",
      operationId,
      operation: "localApiThreadRead",
      result: "ok",
      durationMs: 5,
    },
  };
  assert.equal(controller.recordBackendDiagnostic(completion), true);
  assert.equal(controller.recordBackendDiagnostic(completion), false);
  assert.equal(controller.recordBackendDiagnostic({
    ...completion,
    event: {
      component: "agentRuntime",
      phase: "started",
      sequence: 1,
      runtimeRequestId: 23,
      parentOperationId: operationId,
      operation: "agentRuntimeThreadRead",
    },
  }), true);
  assert.equal(
    controller.lossSnapshot()["electron.operationContexts"].rejected,
    1,
  );
});

test("keeps completed-operation context immutable across navigation changes", async () => {
  const { controller, records } = fixture();
  const navigationA = controller.navigationStarted();
  controller.serviceStarted("service-instance-0001");
  let operationId;
  await controller.measureLocalApi({ method: "GET", path: "/v1/threads" }, async (captured) => {
    operationId = captured;
    return { status: 200, body: "", headers: [] };
  });
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "localBackend",
      operationId,
      operation: "localApiThreadRead",
      result: "ok",
      durationMs: 5,
    },
  }), true);
  const navigationB = controller.navigationStarted();
  assert.notEqual(navigationA, navigationB);
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "agentRuntime",
      phase: "started",
      sequence: 1,
      runtimeRequestId: 24,
      parentOperationId: operationId,
      operation: "agentRuntimeThreadRead",
    },
  }), true);
  assert.equal(
    records.find(({ runtimeRequestId }) => runtimeRequestId === 24).navigationId,
    navigationA,
  );
});

test("evicts completed-operation contexts with loss accounting", async () => {
  const { controller } = fixture();
  controller.serviceStarted("service-instance-0001");
  let firstOperationId;
  let lastOperationId;
  for (let index = 0; index < 257; index += 1) {
    let operationId;
    await controller.measureLocalApi({ method: "GET", path: "/v1/threads" }, async (captured) => {
      operationId = captured;
      return { status: 200, body: "", headers: [] };
    });
    firstOperationId ??= operationId;
    lastOperationId = operationId;
    assert.equal(controller.recordBackendDiagnostic({
      t: "diagnostic",
      schemaVersion: 1,
      serviceInstanceId: "service-instance-0001",
      event: {
        component: "localBackend",
        operationId,
        operation: "localApiThreadRead",
        result: "ok",
        durationMs: 5,
      },
    }), true);
  }
  const runtimeStarted = (sequence, runtimeRequestId, parentOperationId) => ({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "agentRuntime",
      phase: "started",
      sequence,
      runtimeRequestId,
      parentOperationId,
      operation: "agentRuntimeThreadRead",
    },
  });
  assert.equal(controller.recordBackendDiagnostic(runtimeStarted(1, 25, firstOperationId)), false);
  assert.equal(controller.recordBackendDiagnostic(runtimeStarted(2, 26, lastOperationId)), true);
  const loss = controller.lossSnapshot()["electron.operationContexts"];
  assert.equal(loss.dropped, 1);
  assert.equal(loss.rejected, 1);
});

test("clears operation correlation across service generations", async () => {
  const { controller } = fixture();
  controller.serviceStarted("service-instance-0001");
  let operationId;
  await controller.measureLocalApi({ method: "GET", path: "/v1/threads" }, async (captured) => {
    operationId = captured;
    return { status: 200, body: "", headers: [] };
  });
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "localBackend",
      operationId,
      operation: "localApiThreadRead",
      result: "ok",
      durationMs: 5,
    },
  }), true);
  controller.serviceStopped();
  controller.serviceStarted("service-instance-0002");
  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0002",
    event: {
      component: "agentRuntime",
      phase: "started",
      sequence: 1,
      runtimeRequestId: 27,
      parentOperationId: operationId,
      operation: "agentRuntimeThreadRead",
    },
  }), false);
  const loss = controller.lossSnapshot()["electron.operationContexts"];
  assert.equal(loss.dropped, 0);
  assert.equal(loss.completeness, "exact");
});

test("operation-context completeness is exact only when no active contexts remain", async () => {
  const { controller } = fixture();
  controller.serviceStarted("service-instance-0001");
  let operationId;
  await controller.measureLocalApi({ method: "GET", path: "/v1/threads" }, async (captured) => {
    operationId = captured;
    return { status: 200, body: "", headers: [] };
  });
  assert.equal(
    controller.lossSnapshot()["electron.operationContexts"].completeness,
    "lower_bound",
  );

  assert.equal(controller.recordBackendDiagnostic({
    t: "diagnostic",
    schemaVersion: 1,
    serviceInstanceId: "service-instance-0001",
    event: {
      component: "localBackend",
      operationId,
      operation: "localApiThreadRead",
      result: "ok",
      durationMs: 5,
    },
  }), true);
  assert.equal(
    controller.lossSnapshot()["electron.operationContexts"].completeness,
    "exact",
  );

  controller.serviceStopped();
  let loss = controller.lossSnapshot()["electron.operationContexts"];
  assert.equal(loss.dropped, 0);
  assert.equal(loss.completeness, "exact");

  controller.serviceStarted("service-instance-0002");
  await controller.measureLocalApi(
    { method: "GET", path: "/v1/threads" },
    async () => ({ status: 200, body: "", headers: [] }),
  );
  assert.equal(
    controller.lossSnapshot()["electron.operationContexts"].completeness,
    "lower_bound",
  );
  controller.serviceStopped();
  loss = controller.lossSnapshot()["electron.operationContexts"];
  assert.equal(loss.dropped, 1);
  assert.equal(loss.completeness, "exact");
});

test("counts operation-context eviction without changing completed responses", async () => {
  const { controller } = fixture();
  controller.serviceStarted("service-instance-0001");
  const expected = { status: 200, headers: [], body: "" };
  for (let index = 0; index < 257; index += 1) {
    assert.equal(await controller.measureLocalApi(
      { method: "GET", path: "/v1/snapshot" },
      async () => expected,
    ), expected);
  }
  assert.deepEqual(controller.lossSnapshot()["electron.operationContexts"], {
    accepted: 257,
    forwarded: 0,
    persisted: null,
    dropped: 1,
    rejected: 0,
    completeness: "lower_bound",
  });
});
