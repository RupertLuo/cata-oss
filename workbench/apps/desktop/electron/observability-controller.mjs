// Boundary: Electron-owned diagnostic identity and untrusted event normalization.

import { randomUUID } from "node:crypto";

import {
  createEvidenceLossCounter,
  lifecycleTerminal,
} from "./observability-contract.mjs";

const SAFE_INSTANCE_ID = /^[A-Za-z0-9._-]{16,128}$/u;
const OPERATION_CONTEXT_CAPACITY = 256;
const RUNTIME_REQUEST_CAPACITY = 256;
const RENDERER_EVENTS = new Set([
  "rendererBootstrap",
  "snapshotHydrate",
  "activeThreadHydrate",
  "eventReplay",
  "businessReady",
  "resync",
  "rendererLongTask",
]);
const OUTCOMES = new Set([
  "started",
  "succeeded",
  "failed",
  "timeout",
  "stale",
  "account_changed",
  "resync",
  "degraded",
  "recovered",
  "cancelled",
]);
const STARTUP_STAGES = new Map([
  ["electronReady", ["electron", "electronReady"]],
  ["vendorCheckComplete", ["electron", "vendorCheck"]],
  ["coreSpawnRequested", ["electron", "localBackendSpawn"]],
  ["coreProcessStarted", ["local-backend", "localBackendProcess"]],
  ["coreTransportReady", ["local-backend", "localBackendTransport"]],
  ["rendererLoadStarted", ["renderer", "rendererLoad"]],
  ["rendererReady", ["renderer", "businessReady"]],
  ["startupCompleted", ["electron", "startupCompleted"]],
]);
const LOCAL_BACKEND_STAGES = new Set([
  "preparingData",
  "agentRuntimeStarting",
  "agentRuntimeHandshake",
  "securitySetup",
  "accountSession",
  "settings",
  "meetingRecovery",
  "productModules",
  "transferRecovery",
  "automations",
  "ready",
]);
const RESULT_CODES = new Map([
  ["account_changed", ["account_changed", "account_changed"]],
  ["authority_changed", ["account_changed", "account_changed"]],
  ["stale_authority", ["stale", "stale_service"]],
  ["stale_generation", ["stale", "stale_service"]],
  ["resync_required", ["resync", "resync_required"]],
  ["operation_cancelled", ["cancelled", "cancelled"]],
  ["request_cancelled", ["cancelled", "cancelled"]],
  ["timeout", ["timeout", "timeout"]],
]);

export function createObservabilityController({
  writer,
  nowWall = Date.now,
  nowMono = () => performance.now(),
  randomId = randomUUID,
  processId = process.pid,
} = {}) {
  const diagnosticSessionId = safeCall(randomId);
  const processNonce = safeCall(randomId);
  const initialMonotonic = safeCall(nowMono);
  if (
    !safeInstanceId(diagnosticSessionId)
    || !safeInstanceId(processNonce)
    || typeof initialMonotonic !== "number"
    || !Number.isFinite(initialMonotonic)
  )
    return createNoopController();
  const processInstanceId = `electron-${processId}-${processNonce}`;
  let navigationGeneration = 0;
  let navigationId = null;
  let rendererProcessInstanceId = null;
  let serviceGeneration = 0;
  let serviceInstanceId = null;
  let serviceIsStarting = false;
  let localBackendProcessInstanceId = null;
  let agentRuntimeProcessInstanceId = null;
  let lastBackendElapsedMs = 0;
  let lastBackendStage = null;
  let lastBackendStageProcess = null;
  const appStartedAt = initialMonotonic;
  let lastElectronMilestoneAt = appStartedAt;
  const electronStageStarts = new Map();
  const operationContexts = new Map();
  const completedOperationContexts = new Map();
  const runtimeRequests = new Map();
  const operationContextLoss = createEvidenceLossCounter();
  const runtimeSequenceLoss = createEvidenceLossCounter();
  let authorityWasDegraded = false;
  let lastRuntimeState = null;
  let lastRuntimeDiagnosticSequence = 0;
  let runtimeObserverLoss = null;
  let runtimeRelayLoss = null;
  let stdioDiagnosticLoss = null;
  let sessionRuntimeObserverLoss = null;
  let sessionRuntimeRelayLoss = null;
  let sessionStdioDiagnosticLoss = null;
  let runtimeHistoryExact = true;
  let activeDiagnosticExport = null;

  function safeWrite(partial) {
    try {
      return (
        writer?.write?.({
          schemaVersion: 1,
          recordedAtMs: boundedInteger(safeCall(nowWall)),
          diagnosticSessionId,
          processRole: "electron",
          processInstanceId,
          navigationGeneration:
            navigationId === null ? null : navigationGeneration,
          navigationId,
          serviceGeneration:
            serviceGeneration === 0
            || (!serviceIsStarting && serviceInstanceId === null)
              ? null
              : serviceGeneration,
          serviceInstanceId,
          operationId: null,
          runtimeRequestId: null,
          durationMs: null,
          count: null,
          code: null,
          ...partial,
        }) !== false
      );
    } catch {
      return false;
    }
  }

  function navigationStarted(
    rendererOsProcessId = null,
    suppliedNavigationId = null,
  ) {
    const nextNavigationId = safeInstanceId(suppliedNavigationId)
      ? suppliedNavigationId
      : safeCall(randomId);
    if (!safeInstanceId(nextNavigationId)) return null;
    navigationGeneration += 1;
    navigationId = nextNavigationId;
    rendererProcessInstanceId =
      Number.isSafeInteger(rendererOsProcessId) && rendererOsProcessId > 0
        ? `renderer-${rendererOsProcessId}-${diagnosticSessionId.slice(0, 8)}`
        : (safeCall(randomId)
          ?? `renderer-${navigationGeneration}-${diagnosticSessionId.slice(0, 8)}`);
    safeWrite({
      layer: "electron",
      kind: "lifecycle",
      name: "rendererNavigation",
      outcome: "started",
    });
    return navigationId;
  }

  function serviceStarting() {
    if (!serviceIsStarting && serviceInstanceId === null) {
      resetOperationContexts();
      serviceGeneration += 1;
      serviceIsStarting = true;
      localBackendProcessInstanceId =
        safeCall(randomId)
        ?? `backend-${serviceGeneration}-${diagnosticSessionId.slice(0, 8)}`;
      agentRuntimeProcessInstanceId =
        safeCall(randomId)
        ?? `adapter-${serviceGeneration}-${diagnosticSessionId.slice(0, 8)}`;
      lastBackendElapsedMs = 0;
      resetRuntimeDiagnosticLoss();
    }
    return true;
  }

  function serviceStarted(value) {
    if (!safeInstanceId(value)) return false;
    if (!serviceIsStarting) {
      resetOperationContexts();
      serviceGeneration += 1;
      resetRuntimeDiagnosticLoss();
    }
    serviceIsStarting = false;
    serviceInstanceId = value;
    completeLocalBackendStage("succeeded");
    lastBackendElapsedMs = 0;
    lastBackendStage = null;
    lastBackendStageProcess = null;
    return safeWrite({
      processRole: "local-backend",
      processInstanceId: localBackendProcessInstanceId ?? serviceInstanceId,
      layer: "local-backend",
      kind: "lifecycle",
      name: "localBackendProcess",
      outcome: "started",
    });
  }

  function resetRuntimeDiagnosticLoss() {
    archiveRuntimeDiagnosticLoss();
    runtimeSequenceLoss.drop(runtimeRequests.size);
    runtimeRequests.clear();
    lastRuntimeDiagnosticSequence = 0;
    runtimeObserverLoss = null;
    runtimeRelayLoss = null;
    stdioDiagnosticLoss = null;
  }

  function resetOperationContexts() {
    operationContextLoss.drop(operationContexts.size);
    operationContexts.clear();
    completedOperationContexts.clear();
  }

  function archiveRuntimeDiagnosticLoss() {
    sessionRuntimeObserverLoss = addDiagnosticLoss(
      sessionRuntimeObserverLoss,
      runtimeObserverLoss,
    );
    sessionRuntimeRelayLoss = addDiagnosticLoss(
      sessionRuntimeRelayLoss,
      runtimeRelayLoss,
    );
    sessionStdioDiagnosticLoss = addDiagnosticLoss(
      sessionStdioDiagnosticLoss,
      stdioDiagnosticLoss,
    );
  }

  function serviceStopped(outcome = "succeeded", code = null) {
    completeLocalBackendStage(outcome, code);
    const accepted = safeWrite({
      processRole: "local-backend",
      processInstanceId:
        localBackendProcessInstanceId ?? serviceInstanceId ?? processInstanceId,
      layer: "local-backend",
      kind: "lifecycle",
      name: "localBackendProcess",
      outcome: OUTCOMES.has(outcome) ? outcome : "failed",
      code: safeCode(code),
    });
    serviceInstanceId = null;
    activeDiagnosticExport = null;
    runtimeHistoryExact = false;
    serviceIsStarting = false;
    localBackendProcessInstanceId = null;
    agentRuntimeProcessInstanceId = null;
    resetOperationContexts();
    archiveRuntimeDiagnosticLoss();
    runtimeSequenceLoss.drop(runtimeRequests.size);
    runtimeRequests.clear();
    runtimeObserverLoss = null;
    runtimeRelayLoss = null;
    stdioDiagnosticLoss = null;
    return accepted;
  }

  function serviceStartFailed(code = null) {
    const current = safeCall(nowMono);
    let failureCode = code;
    for (const stage of ["coreProcessStarted", "coreSpawnRequested"]) {
      const started = electronStageStarts.get(stage);
      if (started === undefined) continue;
      failureCode ??=
        stage === "coreProcessStarted" ? "handshake_failed" : "spawn_failed";
      electronStageStarts.delete(stage);
      writeStartupDescriptor(
        STARTUP_STAGES.get(stage),
        "failed",
        typeof current === "number" && Number.isFinite(current)
          ? elapsed(started, current)
          : null,
        failureCode,
      );
      break;
    }
    return serviceStopped("failed", failureCode ?? "spawn_failed");
  }

  function recordStartupStage(
    stage,
    { outcome = "succeeded", durationMs = null, code = null } = {},
  ) {
    const descriptor = STARTUP_STAGES.get(stage);
    if (!descriptor || !OUTCOMES.has(outcome)) return false;
    const current = safeCall(nowMono);
    if (stage === "electronReady" || stage === "vendorCheckComplete") {
      const started =
        stage === "electronReady" ? appStartedAt : lastElectronMilestoneAt;
      lastElectronMilestoneAt = current;
      return writeStartupDescriptor(
        descriptor,
        "succeeded",
        elapsed(started, current),
        code,
      );
    }
    if (stage === "coreSpawnRequested" || stage === "rendererLoadStarted") {
      if (outcome === "failed") {
        const started = electronStageStarts.get(stage);
        electronStageStarts.delete(stage);
        return writeStartupDescriptor(
          descriptor,
          "failed",
          started === undefined ? null : elapsed(started, current),
          code,
        );
      }
      electronStageStarts.set(stage, current);
      return writeStartupDescriptor(
        descriptor,
        "started",
        optionalDuration(durationMs),
        code,
      );
    }
    if (stage === "coreProcessStarted") {
      const started = electronStageStarts.get("coreSpawnRequested");
      electronStageStarts.delete("coreSpawnRequested");
      writeStartupDescriptor(
        STARTUP_STAGES.get("coreSpawnRequested"),
        "succeeded",
        started === undefined ? null : elapsed(started, current),
        code,
      );
      electronStageStarts.set("coreProcessStarted", current);
      return writeStartupDescriptor(descriptor, "started", null, code);
    }
    if (stage === "coreTransportReady") {
      const started = electronStageStarts.get("coreProcessStarted");
      electronStageStarts.delete("coreProcessStarted");
      if (started !== undefined) {
        writeStartupDescriptor(
          STARTUP_STAGES.get("coreProcessStarted"),
          "succeeded",
          typeof current === "number" && Number.isFinite(current)
            ? elapsed(started, current)
            : null,
          code,
        );
      }
      return writeStartupDescriptor(descriptor, "succeeded", null, code);
    }
    if (stage === "rendererReady") {
      const started = electronStageStarts.get("rendererLoadStarted");
      electronStageStarts.delete("rendererLoadStarted");
      if (started !== undefined) {
        writeStartupDescriptor(
          STARTUP_STAGES.get("rendererLoadStarted"),
          "succeeded",
          elapsed(started, current),
          code,
        );
      }
      return writeStartupDescriptor(descriptor, "succeeded", null, code);
    }
    if (stage === "startupCompleted") {
      return writeStartupDescriptor(
        descriptor,
        "succeeded",
        elapsed(appStartedAt, current),
        code,
      );
    }
    return writeStartupDescriptor(
      descriptor,
      outcome,
      optionalDuration(durationMs),
      code,
    );
  }

  function writeStartupDescriptor(descriptor, outcome, durationMs, code) {
    return safeWrite({
      ...(descriptor[0] === "renderer" && rendererProcessInstanceId
        ? {
            processRole: "renderer",
            processInstanceId: rendererProcessInstanceId,
          }
        : descriptor[0] === "local-backend" && localBackendProcessInstanceId
          ? {
              processRole: "local-backend",
              processInstanceId: localBackendProcessInstanceId,
            }
          : {}),
      layer: descriptor[0],
      kind: "stage",
      name: descriptor[1],
      outcome,
      durationMs,
      code: safeCode(code),
    });
  }

  function recordLifecycle(name, outcome, code = null) {
    if (
      ![
        "dataRootPreflight",
        "rendererCrash",
        "rendererUnresponsive",
        "startupFailure",
        "updateRecovery",
        "shutdown",
      ].includes(name)
      || !OUTCOMES.has(outcome)
    )
      return false;
    return safeWrite({
      layer: "electron",
      kind: "lifecycle",
      name,
      outcome,
      code: safeCode(code),
    });
  }

  function recordLifecycleTerminal(terminal, context = {}) {
    const tuple = lifecycleTerminal(terminal);
    if (tuple === null || !plainRecord(context)) return false;
    const allowed = [
      "layer",
      "operationId",
      "processInstanceId",
      "processRole",
      "serviceGeneration",
      "serviceInstanceId",
      "navigationGeneration",
      "navigationId",
    ];
    if (Object.keys(context).some((key) => !allowed.includes(key)))
      return false;
    return safeWrite({
      layer: "electron",
      kind: "lifecycle",
      ...context,
      ...tuple,
    });
  }

  function recordUpdate(
    name,
    outcome,
    { code = null, count = null, durationMs = null } = {},
  ) {
    if (
      ![
        "updateReadiness",
        "updateConfirmation",
        "updateFreeze",
        "updateDrain",
        "updateShutdown",
      ].includes(name)
      || !OUTCOMES.has(outcome)
    )
      return false;
    return safeWrite({
      layer: "electron",
      kind: "lifecycle",
      name,
      outcome,
      code: safeCode(code),
      count:
        Number.isSafeInteger(count) && count >= 0 && count <= 1_000_000
          ? count
          : null,
      durationMs: optionalValidDuration(durationMs) ? durationMs : null,
    });
  }

  function recordLocalBackendStage({ stage, elapsedMs }) {
    if (!LOCAL_BACKEND_STAGES.has(stage) || !validDuration(elapsedMs))
      return false;
    if (elapsedMs < lastBackendElapsedMs) return false;
    if (lastBackendStage !== null) {
      safeWrite({
        processRole: lastBackendStageProcess.role,
        processInstanceId: lastBackendStageProcess.id,
        layer: lastBackendStageProcess.layer,
        kind: "stage",
        name: localBackendStageName(lastBackendStage),
        outcome: "succeeded",
        durationMs: elapsedMs - lastBackendElapsedMs,
      });
    }
    lastBackendElapsedMs = elapsedMs;
    lastBackendStage = stage;
    lastBackendStageProcess = backendStageProcess(stage);
    return safeWrite({
      processRole: lastBackendStageProcess.role,
      processInstanceId: lastBackendStageProcess.id,
      layer: lastBackendStageProcess.layer,
      kind: "stage",
      name: localBackendStageName(stage),
      outcome: "started",
    });
  }

  function backendStageProcess(stage) {
    const agentRuntime = stage.startsWith("agentRuntime");
    return {
      role: agentRuntime ? "agent-runtime-adapter" : "local-backend",
      id: agentRuntime
        ? (agentRuntimeProcessInstanceId
          ?? localBackendProcessInstanceId
          ?? processInstanceId)
        : (localBackendProcessInstanceId ?? processInstanceId),
      layer: agentRuntime ? "agent-runtime-adapter" : "local-backend",
    };
  }

  function completeLocalBackendStage(outcome, code = null) {
    if (lastBackendStage === null || lastBackendStageProcess === null)
      return false;
    const accepted = safeWrite({
      processRole: lastBackendStageProcess.role,
      processInstanceId: lastBackendStageProcess.id,
      layer: lastBackendStageProcess.layer,
      kind: "stage",
      name: localBackendStageName(lastBackendStage),
      outcome: OUTCOMES.has(outcome) ? outcome : "failed",
      durationMs: null,
      code: safeCode(code),
    });
    lastBackendStage = null;
    lastBackendStageProcess = null;
    return accepted;
  }

  function recordRendererEvent(input) {
    if (
      !plainExact(input, [
        "schemaVersion",
        "name",
        "outcome",
        "durationMs",
        "count",
      ])
      || input.schemaVersion !== 1
      || !RENDERER_EVENTS.has(input.name)
      || !OUTCOMES.has(input.outcome)
      || !optionalValidDuration(input.durationMs)
      || !optionalCount(input.count)
    )
      return false;
    return safeWrite({
      processRole: "renderer",
      processInstanceId: rendererProcessInstanceId ?? processInstanceId,
      layer: "renderer",
      kind:
        input.name === "resync"
          ? "state"
          : input.name === "rendererLongTask"
            ? "metric"
            : "stage",
      name: input.name,
      outcome: input.outcome,
      durationMs: input.durationMs ?? null,
      count: input.count ?? null,
    });
  }

  function recordRendererEventForNavigation(submittedNavigationId, input) {
    if (submittedNavigationId !== navigationId || navigationId === null) {
      recordLifecycleTerminal("publicationSuppressed", {
        processRole: "renderer",
        processInstanceId: rendererProcessInstanceId ?? processInstanceId,
        layer: "renderer",
      });
      return false;
    }
    return recordRendererEvent(input);
  }

  function recordAccountState(payload) {
    const access = payload?.access;
    const accountEpoch = payload?.accountEpoch;
    if (
      ![
        "signedOut",
        "inviteRequired",
        "active",
        "expired",
        "revoked",
        "switching",
      ].includes(access)
    ) {
      return false;
    }
    if (
      !Number.isSafeInteger(accountEpoch)
      || accountEpoch < 0
      || accountEpoch > 0x7fff_ffff
    ) {
      return false;
    }
    const source = payload?.authoritySource;
    const outcome =
      source === "lastKnownGood"
        ? "degraded"
        : access === "active" && authorityWasDegraded
          ? "recovered"
          : access === "active" || access === "signedOut"
            ? "succeeded"
            : "started";
    authorityWasDegraded = source === "lastKnownGood";
    return safeWrite({
      processRole: "local-backend",
      processInstanceId:
        localBackendProcessInstanceId ?? serviceInstanceId ?? processInstanceId,
      layer: "local-backend",
      kind: "state",
      name: `authority${access[0].toUpperCase()}${access.slice(1)}`,
      outcome,
      count: accountEpoch,
    });
  }

  function recordRuntimeState(payload) {
    const state = payload?.state;
    if (!["starting", "ready", "degraded", "fatal"].includes(state)) {
      return false;
    }
    const outcome =
      state === "degraded"
        ? "degraded"
        : state === "ready" && lastRuntimeState === "degraded"
          ? "recovered"
          : state === "ready"
            ? "succeeded"
            : state === "fatal"
              ? "failed"
              : "started";
    lastRuntimeState = state;
    return safeWrite({
      processRole: "local-backend",
      processInstanceId:
        localBackendProcessInstanceId ?? serviceInstanceId ?? processInstanceId,
      layer: "local-backend",
      kind: "state",
      name: `runtime${state[0].toUpperCase()}${state.slice(1)}`,
      outcome,
    });
  }

  function recordResync(latest = null) {
    if (
      latest !== null
      && (!Number.isSafeInteger(latest) || latest < 0 || latest > 0x7fff_ffff)
    )
      return false;
    return safeWrite({
      processRole: "local-backend",
      processInstanceId:
        localBackendProcessInstanceId ?? serviceInstanceId ?? processInstanceId,
      layer: "local-backend",
      kind: "state",
      name: "resync",
      outcome: "resync",
      count: latest,
      code: "resync_required",
    });
  }

  function recordHostMetric(name, { durationMs = null, count = null } = {}) {
    if (
      ![
        "electronEventLoopLag",
        "electronCpuTime",
        "electronRssMiB",
        "electronHeapUsedMiB",
        "rendererCpuPercent",
        "rendererRssMiB",
        "utilityCpuPercent",
        "utilityRssMiB",
      ].includes(name)
      || !optionalValidDuration(durationMs)
      || !optionalCount(count)
    )
      return false;
    return safeWrite({
      layer: "electron",
      kind: "metric",
      name,
      outcome: "succeeded",
      durationMs,
      count,
    });
  }

  function recordBackendDiagnostic(frame) {
    if (frame?.t === "diagnosticExportFinal") {
      return recordDiagnosticExportFinal(frame);
    }
    if (activeDiagnosticExport !== null) {
      if (activeDiagnosticExport.pending.length < RUNTIME_REQUEST_CAPACITY) {
        activeDiagnosticExport.pending.push(frame);
      } else {
        activeDiagnosticExport.overflow = true;
      }
      return true;
    }
    const frameKeys = Object.keys(frame ?? {})
      .sort()
      .join("\0");
    const legacyKeys = ["t", "schemaVersion", "serviceInstanceId", "event"]
      .sort()
      .join("\0");
    const lossKeys = [
      "t",
      "schemaVersion",
      "serviceInstanceId",
      "event",
      "lossSummary",
    ]
      .sort()
      .join("\0");
    if (
      (frameKeys === legacyKeys || frameKeys === lossKeys)
      && plainRecord(frame)
      && frame.t === "diagnostic"
      && frame.schemaVersion === 1
      && typeof frame.serviceInstanceId === "string"
      && plainRecord(frame.event)
      && serviceInstanceId !== null
      && frame.serviceInstanceId !== serviceInstanceId
    ) {
      recordLifecycleTerminal("staleGenerationDiscarded", {
        processRole: "local-backend",
        processInstanceId: localBackendProcessInstanceId ?? processInstanceId,
        layer: "local-backend",
      });
      return false;
    }
    if (
      (frameKeys !== legacyKeys && frameKeys !== lossKeys)
      || frame.t !== "diagnostic"
      || frame.schemaVersion !== 1
      || frame.serviceInstanceId !== serviceInstanceId
      || !plainRecord(frame.event)
    )
      return false;
    const component = frame.event.component;
    const agentRuntime = component === "agentRuntime";
    const runtimeStarted = agentRuntime && frame.event.phase === "started";
    const runtimeTerminal = agentRuntime && frame.event.phase === "terminal";
    const expectedKeys = runtimeStarted
      ? [
          "component",
          "phase",
          "sequence",
          "runtimeRequestId",
          "parentOperationId",
          "operation",
        ]
      : runtimeTerminal
        ? [
            "component",
            "phase",
            "sequence",
            "runtimeRequestId",
            "parentOperationId",
            "operation",
            "result",
            "durationMs",
          ]
        : ["component", "operationId", "operation", "result", "durationMs"];
    if (
      !plainExact(frame.event, expectedKeys)
      || (agentRuntime
        && (!Number.isSafeInteger(frame.event.sequence)
          || frame.event.sequence < 1))
      || (agentRuntime
        && (!Number.isSafeInteger(frame.event.runtimeRequestId)
          || frame.event.runtimeRequestId < 1))
      || (agentRuntime
        && frame.event.parentOperationId !== null
        && !uuid(frame.event.parentOperationId))
      || (!agentRuntime && component !== "localBackend")
      || (!agentRuntime && !uuid(frame.event.operationId))
      || (runtimeTerminal && !validDuration(frame.event.durationMs))
      || (!agentRuntime && !validDuration(frame.event.durationMs))
    )
      return false;
    const loss =
      frameKeys === lossKeys
        ? decodeDiagnosticLoss(frame.lossSummary, agentRuntime)
        : null;
    if (frameKeys === lossKeys && loss === null) return false;
    if (agentRuntime) {
      if (frame.event.sequence <= lastRuntimeDiagnosticSequence) {
        runtimeSequenceLoss.reject();
        return false;
      }
      const sequenceGap =
        frame.event.sequence - lastRuntimeDiagnosticSequence - 1;
      runtimeSequenceLoss.drop(sequenceGap);
      runtimeSequenceLoss.accept();
      lastRuntimeDiagnosticSequence = frame.event.sequence;
      if (loss) {
        runtimeObserverLoss = maxDiagnosticLoss(
          runtimeObserverLoss,
          loss.runtimeObserver,
        );
        runtimeRelayLoss = maxDiagnosticLoss(
          runtimeRelayLoss,
          loss.runtimeRelay,
        );
        stdioDiagnosticLoss = maxDiagnosticLoss(
          stdioDiagnosticLoss,
          loss.stdioDiagnostic,
        );
      }
    } else if (loss) {
      stdioDiagnosticLoss = maxDiagnosticLoss(
        stdioDiagnosticLoss,
        loss.stdioDiagnostic,
      );
    }
    const name = mapBackendOperation(frame.event.operation, agentRuntime);
    if (name === null) return false;
    let result;
    let operationContext;
    if (runtimeStarted) {
      if (runtimeRequests.has(frame.event.runtimeRequestId)) {
        runtimeSequenceLoss.reject();
        return false;
      }
      if (runtimeRequests.size >= RUNTIME_REQUEST_CAPACITY) {
        runtimeRequests.delete(runtimeRequests.keys().next().value);
        runtimeSequenceLoss.drop();
      }
      operationContext =
        frame.event.parentOperationId === null
          ? null
          : (operationContexts.get(frame.event.parentOperationId)
            ?? completedOperationContexts.get(frame.event.parentOperationId)
            ?? null);
      if (
        frame.event.parentOperationId !== null
        && (!operationContext
          || operationContext.serviceInstanceId !== frame.serviceInstanceId)
      ) {
        operationContextLoss.reject();
        return false;
      }
      runtimeRequests.set(frame.event.runtimeRequestId, {
        operation: frame.event.operation,
        parentOperationId: frame.event.parentOperationId,
        operationContext:
          operationContext === null ? null : { ...operationContext },
      });
      result = { outcome: "started", code: null };
    } else if (runtimeTerminal) {
      const started = runtimeRequests.get(frame.event.runtimeRequestId);
      if (
        !started
        || started.operation !== frame.event.operation
        || started.parentOperationId !== frame.event.parentOperationId
      ) {
        runtimeSequenceLoss.reject();
        return false;
      }
      result = mapBackendResult(frame.event.result);
      if (result === null) return false;
      operationContext = started.operationContext;
      runtimeRequests.delete(frame.event.runtimeRequestId);
    } else {
      result = mapBackendResult(frame.event.result);
      if (result === null) return false;
      operationContext = operationContexts.get(frame.event.operationId);
    }
    if (
      !agentRuntime
      && (!operationContext
        || operationContext.serviceInstanceId !== frame.serviceInstanceId)
    ) {
      operationContextLoss.reject();
      return false;
    }
    const accepted = safeWrite({
      ...(operationContext ?? {}),
      processRole: agentRuntime ? "agent-runtime-adapter" : "local-backend",
      processInstanceId: agentRuntime
        ? (agentRuntimeProcessInstanceId ?? serviceInstanceId)
        : (localBackendProcessInstanceId ?? serviceInstanceId),
      layer: agentRuntime ? "agent-runtime-adapter" : "local-backend",
      kind: "operation",
      name,
      outcome: result.outcome,
      code: result.code,
      durationMs: runtimeStarted ? null : frame.event.durationMs,
      operationId: agentRuntime
        ? frame.event.parentOperationId
        : frame.event.operationId,
      runtimeRequestId: agentRuntime ? frame.event.runtimeRequestId : null,
    });
    if (!agentRuntime) {
      operationContexts.delete(frame.event.operationId);
      if (completedOperationContexts.size >= OPERATION_CONTEXT_CAPACITY) {
        completedOperationContexts.delete(
          completedOperationContexts.keys().next().value,
        );
        operationContextLoss.drop();
      }
      completedOperationContexts.set(
        frame.event.operationId,
        Object.freeze({
          ...operationContext,
        }),
      );
      operationContextLoss.forward();
    }
    if (agentRuntime) {
      if (accepted) runtimeSequenceLoss.forward();
      else runtimeSequenceLoss.drop();
    }
    return accepted;
  }

  function recordDiagnosticExportFinal(frame) {
    if (
      !plainExact(frame, [
        "t",
        "schemaVersion",
        "serviceInstanceId",
        "exportId",
        "finalSequence",
        "lossSummary",
      ])
      || frame.schemaVersion !== 1
      || frame.serviceInstanceId !== serviceInstanceId
      || !uuid(frame.exportId)
      || !Number.isSafeInteger(frame.finalSequence)
      || frame.finalSequence < lastRuntimeDiagnosticSequence
      || activeDiagnosticExport !== null
    )
      return false;
    const loss = decodeDiagnosticLoss(frame.lossSummary, true);
    if (
      loss === null
      || frame.finalSequence !== loss.runtimeObserver.accepted
      || loss.runtimeRelay.accepted !== loss.runtimeObserver.forwarded
      || loss.stdioDiagnostic.accepted < loss.runtimeRelay.forwarded
      || !dominatesDiagnosticLoss(loss.runtimeObserver, runtimeObserverLoss)
      || !dominatesDiagnosticLoss(loss.runtimeRelay, runtimeRelayLoss)
      || !dominatesDiagnosticLoss(loss.stdioDiagnostic, stdioDiagnosticLoss)
    )
      return false;
    runtimeSequenceLoss.drop(
      frame.finalSequence - lastRuntimeDiagnosticSequence,
    );
    lastRuntimeDiagnosticSequence = frame.finalSequence;
    runtimeObserverLoss = { ...loss.runtimeObserver };
    runtimeRelayLoss = { ...loss.runtimeRelay };
    stdioDiagnosticLoss = { ...loss.stdioDiagnostic };
    const completeness = runtimeHistoryExact ? "exact" : "lower_bound";
    activeDiagnosticExport = {
      exportId: frame.exportId,
      overflow: false,
      pending: [],
      serviceGeneration,
      serviceInstanceId,
      snapshot: {
        "localBackend.runtimeObserver": exportedDiagnosticLoss(
          addDiagnosticLoss(sessionRuntimeObserverLoss, runtimeObserverLoss),
          completeness,
        ),
        "localBackend.runtimeRelay": exportedDiagnosticLoss(
          addDiagnosticLoss(sessionRuntimeRelayLoss, runtimeRelayLoss),
          completeness,
        ),
        "localBackend.stdioDiagnostic": exportedDiagnosticLoss(
          addDiagnosticLoss(sessionStdioDiagnosticLoss, stdioDiagnosticLoss),
          completeness,
        ),
        "localBackend.runtimeSequence":
          runtimeSequenceLoss.snapshot(completeness),
      },
    };
    return true;
  }

  function releaseDiagnosticExport(exportId) {
    if (activeDiagnosticExport?.exportId !== exportId) return false;
    const pending = activeDiagnosticExport.pending;
    const overflow = activeDiagnosticExport.overflow;
    activeDiagnosticExport = null;
    for (const frame of pending) recordBackendDiagnostic(frame);
    if (overflow) runtimeHistoryExact = false;
    return true;
  }

  async function measureLocalApi(descriptor, execute) {
    const operationId = safeCall(randomId);
    const started = safeCall(nowMono);
    if (
      !uuid(operationId)
      || typeof started !== "number"
      || !Number.isFinite(started)
    ) {
      return execute(null);
    }
    let name;
    try {
      name = classifyLocalApiOperation(descriptor);
    } catch {
      return execute(null);
    }
    const operationContext = {
      navigationGeneration: navigationId === null ? null : navigationGeneration,
      navigationId,
      serviceGeneration: serviceGeneration === 0 ? null : serviceGeneration,
      serviceInstanceId,
    };
    if (operationContexts.size >= OPERATION_CONTEXT_CAPACITY) {
      operationContexts.delete(operationContexts.keys().next().value);
      operationContextLoss.drop();
    }
    operationContexts.set(operationId, operationContext);
    operationContextLoss.accept();
    safeWrite({
      ...operationContext,
      layer: "electron",
      kind: "operation",
      name,
      outcome: "started",
      operationId,
    });
    try {
      const response = await execute(operationId);
      const result = classifyResponse(response);
      safeWrite({
        ...operationContext,
        layer: "electron",
        kind: "operation",
        name,
        outcome: result.outcome,
        code: result.code,
        durationMs: elapsed(started, safeCall(nowMono)),
        operationId,
      });
      if (result.lifecycleTerminal) {
        recordLifecycleTerminal(result.lifecycleTerminal, {
          ...operationContext,
          operationId,
        });
      }
      return response;
    } catch (error) {
      const failure = classifyLocalBackendTransportFailure(error);
      safeWrite({
        ...operationContext,
        layer: "electron",
        kind: "operation",
        name,
        outcome: failure.outcome,
        code: failure.code,
        durationMs: elapsed(started, safeCall(nowMono)),
        operationId,
      });
      if (failure.outcome === "timeout") {
        recordLifecycleTerminal("waitDetached", {
          ...operationContext,
          operationId,
        });
      }
      throw error;
    }
  }

  function context() {
    return {
      diagnosticSessionId,
      navigationGeneration,
      navigationId,
      processInstanceId,
      serviceGeneration,
      serviceInstanceId,
    };
  }

  function lossSnapshot(exportId = null) {
    const frozen =
      activeDiagnosticExport?.exportId === exportId
      && activeDiagnosticExport.serviceGeneration === serviceGeneration
      && activeDiagnosticExport.serviceInstanceId === serviceInstanceId
        ? activeDiagnosticExport.snapshot
        : null;
    return {
      "electron.operationContexts": operationContextLoss.snapshot(
        operationContexts.size === 0 ? "exact" : "lower_bound",
      ),
      "localBackend.runtimeObserver":
        frozen?.["localBackend.runtimeObserver"]
        ?? exportedDiagnosticLoss(
          addDiagnosticLoss(sessionRuntimeObserverLoss, runtimeObserverLoss),
        ),
      "localBackend.runtimeRelay":
        frozen?.["localBackend.runtimeRelay"]
        ?? exportedDiagnosticLoss(
          addDiagnosticLoss(sessionRuntimeRelayLoss, runtimeRelayLoss),
        ),
      "localBackend.stdioDiagnostic":
        frozen?.["localBackend.stdioDiagnostic"]
        ?? exportedDiagnosticLoss(
          addDiagnosticLoss(sessionStdioDiagnosticLoss, stdioDiagnosticLoss),
        ),
      "localBackend.runtimeSequence":
        frozen?.["localBackend.runtimeSequence"]
        ?? runtimeSequenceLoss.snapshot("lower_bound"),
    };
  }

  return {
    context,
    lossSnapshot,
    measureLocalApi,
    navigationStarted,
    recordAccountState,
    recordBackendDiagnostic,
    releaseDiagnosticExport,
    recordLocalBackendStage,
    recordLifecycle,
    recordLifecycleTerminal,
    recordHostMetric,
    recordRendererEventForNavigation,
    recordResync,
    recordRuntimeState,
    recordUpdate,
    recordStartupStage,
    serviceStarted,
    serviceStartFailed,
    serviceStarting,
    serviceStopped,
  };
}

export function classifyLocalBackendTransportFailure(error) {
  return (
    new Map([
      [
        "local_backend_bootstrap_timeout",
        { outcome: "timeout", code: "timeout" },
      ],
      [
        "local_backend_request_timeout",
        { outcome: "timeout", code: "timeout" },
      ],
      [
        "local_backend_subscription_timeout",
        { outcome: "timeout", code: "timeout" },
      ],
      [
        "local_backend_transport_protocol_error",
        { outcome: "failed", code: "protocol_invalid" },
      ],
      [
        "local_backend_transport_overloaded",
        { outcome: "failed", code: "overloaded" },
      ],
      [
        "local_backend_transport_unwritable",
        { outcome: "failed", code: "transport_unwritable" },
      ],
      [
        "local_backend_transport_faulted",
        { outcome: "failed", code: "transport_faulted" },
      ],
      [
        "local_backend_transport_closed",
        { outcome: "failed", code: "transport_closed" },
      ],
    ]).get(error?.code) ?? { outcome: "failed", code: "transport_closed" }
  );
}

export function classifyLocalApiOperation(descriptor) {
  const method =
    typeof descriptor?.method === "string"
      ? descriptor.method.toUpperCase()
      : "GET";
  let pathname = "/";
  try {
    pathname = new URL(String(descriptor?.path ?? "/"), "http://local.invalid")
      .pathname;
  } catch {
    return "localApiOther";
  }
  if (pathname === "/v1/bootstrap") return "localApiBootstrap";
  if (pathname === "/v1/snapshot") return "localApiSnapshot";
  if (
    ["/v1/events", "/v1/capabilities", "/v1/launchers"].includes(pathname)
    || pathname.startsWith("/v1/capabilities/")
  )
    return "localApiRuntimeRead";
  if (pathname === "/v1/thread-metadata/list")
    return "localApiConversationRead";
  const domain =
    [
      ["/v1/account", "account"],
      ["/v1/threads", "conversation"],
      ["/v1/interactions", "conversation"],
      ["/v1/artifacts", "conversation"],
      ["/v1/projects", "workspace"],
      ["/v1/tasks", "workspace"],
      ["/v1/file-roots", "workspace"],
      ["/v1/ppt-pro", "workspace"],
      ["/v1/settings", "settings"],
      ["/v1/meetings", "meeting"],
      ["/v1/meeting-transcription", "meeting"],
      ["/v1/automations", "automation"],
      ["/v1/automation-runs", "automation"],
      ["/v1/selected-channel", "selected_channel"],
      ["/v1/transfer-station", "transfer_station"],
      ["/v1/research-repository", "research"],
      ["/v1/integrations", "integration"],
      ["/v1/providers", "provider"],
      ["/v1/credentials", "provider"],
    ].find(
      ([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )?.[1] ?? "other";
  if (
    pathname.startsWith("/v1/desktop/")
    && (method === "GET" || method === "HEAD")
  ) {
    return "localApiOther";
  }
  if (domain === "other") return "localApiOther";
  const normalizedDomain = domain.replace(/_([a-z])/gu, (_match, character) =>
    character.toUpperCase(),
  );
  const title = normalizedDomain[0].toUpperCase() + normalizedDomain.slice(1);
  return `localApi${title}${method === "GET" || method === "HEAD" ? "Read" : "Mutation"}`;
}

function classifyResponse(response) {
  const status = Number(response?.status);
  if (status >= 200 && status < 400)
    return { outcome: "succeeded", code: null };
  const stable = stableResponseCode(response);
  if (stable === "operation_cancelled") {
    return {
      outcome: "cancelled",
      code: "cancelled",
      lifecycleTerminal: "operationCancelled",
    };
  }
  if (stable === "request_cancelled") {
    return {
      outcome: "cancelled",
      code: "cancelled",
      lifecycleTerminal: "cancelRequested",
    };
  }
  if (RESULT_CODES.has(stable)) {
    const [outcome, code] = RESULT_CODES.get(stable);
    return { outcome, code };
  }
  if (status === 408 || status === 504)
    return { outcome: "timeout", code: "timeout" };
  if (status === 429) return { outcome: "failed", code: "overloaded" };
  if (status === 503) return { outcome: "failed", code: "unavailable" };
  return {
    outcome: "failed",
    code: status >= 400 && status < 500 ? "rejected" : "internal_error",
  };
}

function stableResponseCode(response) {
  const body = response?.body;
  if (
    (typeof body !== "string" && !(body instanceof Uint8Array))
    || body.length > 16_384
  ) {
    return null;
  }
  try {
    const text =
      typeof body === "string"
        ? Buffer.from(body, "base64").toString("utf8")
        : Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString(
            "utf8",
          );
    const value = JSON.parse(text);
    return typeof value?.code === "string"
      ? value.code
      : typeof value?.error?.code === "string"
        ? value.error.code
        : null;
  } catch {
    return null;
  }
}

function safeInstanceId(value) {
  return typeof value === "string" && SAFE_INSTANCE_ID.test(value);
}

function safeCode(value) {
  return value === null || value === undefined
    ? null
    : typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(value)
      ? value
      : null;
}

function decodeDiagnosticLoss(value, agentRuntime) {
  if (
    !plainExact(value, [
      "schemaVersion",
      "runtimeObserver",
      "runtimeRelay",
      "stdioDiagnostic",
    ])
    || value.schemaVersion !== 1
  )
    return null;
  const runtimeObserver = diagnosticLossValue(value.runtimeObserver);
  const runtimeRelay = diagnosticLossValue(value.runtimeRelay);
  const stdioDiagnostic = diagnosticLossValue(value.stdioDiagnostic);
  if (stdioDiagnostic === null) return null;
  if (agentRuntime && (runtimeObserver === null || runtimeRelay === null))
    return null;
  if (
    !agentRuntime
    && (value.runtimeObserver !== null || value.runtimeRelay !== null)
  )
    return null;
  return { runtimeObserver, runtimeRelay, stdioDiagnostic };
}

function diagnosticLossValue(value) {
  if (!plainExact(value, ["accepted", "forwarded", "dropped", "rejected"]))
    return null;
  const valid = ["accepted", "forwarded", "dropped", "rejected"].every(
    (key) => Number.isSafeInteger(value[key]) && value[key] >= 0,
  );
  return valid
    && value.accepted === value.forwarded + value.dropped + value.rejected
    ? { ...value }
    : null;
}

function maxDiagnosticLoss(current, next) {
  if (next === null) return current;
  if (current === null) return { ...next };
  return Object.fromEntries(
    ["accepted", "forwarded", "dropped", "rejected"].map((key) => [
      key,
      Math.max(current[key], next[key]),
    ]),
  );
}

function addDiagnosticLoss(current, next) {
  if (next === null) return current;
  if (current === null) return { ...next };
  return Object.fromEntries(
    ["accepted", "forwarded", "dropped", "rejected"].map((key) => [
      key,
      Math.min(Number.MAX_SAFE_INTEGER, current[key] + next[key]),
    ]),
  );
}

function exportedDiagnosticLoss(value, completeness = "lower_bound") {
  return value === null
    ? {
        accepted: 0,
        forwarded: 0,
        persisted: null,
        dropped: 0,
        rejected: 0,
        completeness: "unavailable",
      }
    : {
        ...value,
        persisted: null,
        completeness,
      };
}

function dominatesDiagnosticLoss(next, current) {
  return (
    current === null
    || ["accepted", "forwarded", "dropped", "rejected"].every(
      (key) => next[key] >= current[key],
    )
  );
}

function boundedInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function validDuration(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 86_400_000;
}

function optionalValidDuration(value) {
  return value === null || value === undefined || validDuration(value);
}

function optionalDuration(value) {
  return validDuration(value) ? value : null;
}

function optionalCount(value) {
  return (
    value === null
    || value === undefined
    || (Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000)
  );
}

function plainExact(value, keys) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const actual = Object.keys(value).sort();
  return (
    actual.length === keys.length
    && keys.sort().every((key, index) => key === actual[index])
  );
}

function plainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function uuid(value) {
  return (
    typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      value,
    )
  );
}

function elapsed(started, ended) {
  if (typeof ended !== "number" || !Number.isFinite(ended)) return 0;
  const value = Math.round(ended - started);
  return validDuration(value) ? value : 0;
}

function safeCall(operation) {
  try {
    return operation();
  } catch {
    return null;
  }
}

function createNoopController() {
  const no = () => false;
  return {
    context: () => ({
      diagnosticSessionId: null,
      navigationGeneration: 0,
      navigationId: null,
      processInstanceId: null,
      serviceGeneration: 0,
      serviceInstanceId: null,
    }),
    measureLocalApi: (_descriptor, execute) => execute(null),
    lossSnapshot: () => ({
      "electron.operationContexts": unavailableLoss(),
      "localBackend.runtimeObserver": unavailableLoss(),
      "localBackend.runtimeRelay": unavailableLoss(),
      "localBackend.stdioDiagnostic": unavailableLoss(),
      "localBackend.runtimeSequence": unavailableLoss(),
    }),
    navigationStarted: () => null,
    recordAccountState: no,
    recordBackendDiagnostic: no,
    releaseDiagnosticExport: no,
    recordLocalBackendStage: no,
    recordLifecycle: no,
    recordLifecycleTerminal: no,
    recordHostMetric: no,
    recordRendererEventForNavigation: no,
    recordResync: no,
    recordRuntimeState: no,
    recordUpdate: no,
    recordStartupStage: no,
    serviceStarted: no,
    serviceStartFailed: no,
    serviceStarting: no,
    serviceStopped: no,
  };
}

function unavailableLoss() {
  return {
    accepted: 0,
    forwarded: 0,
    persisted: null,
    dropped: 0,
    rejected: 0,
    completeness: "unavailable",
  };
}

function camelToSnake(value) {
  return value.replace(/[A-Z]/gu, (character) => `_${character.toLowerCase()}`);
}

function localBackendStageName(stage) {
  return new Map([
    ["preparingData", "preparingData"],
    ["agentRuntimeStarting", "agentRuntimeProcess"],
    ["agentRuntimeHandshake", "agentRuntimeHandshake"],
    ["securitySetup", "securitySetup"],
    ["accountSession", "accountAuthority"],
    ["settings", "settings"],
    ["meetingRecovery", "meetingRecovery"],
    ["productModules", "productModules"],
    ["transferRecovery", "transferRecovery"],
    ["automations", "automations"],
    ["ready", "localBackendReady"],
  ]).get(stage);
}

function mapBackendOperation(operation, agentRuntime) {
  if (typeof operation !== "string") return null;
  if (!agentRuntime) {
    if (["localApiBootstrap", "localApiSnapshot"].includes(operation))
      return operation;
    if (["localApiAccountRead", "localApiAccountMutation"].includes(operation))
      return operation;
    if (["localApiThreadRead", "localApiInteractionRead"].includes(operation))
      return "localApiConversationRead";
    if (
      [
        "localApiThreadMutation",
        "localApiTurnMutation",
        "localApiInteractionMutation",
      ].includes(operation)
    )
      return "localApiConversationMutation";
    if (["localApiWorkspaceRead", "localApiPptProRead"].includes(operation))
      return "localApiWorkspaceRead";
    if (
      ["localApiWorkspaceMutation", "localApiPptProMutation"].includes(
        operation,
      )
    )
      return "localApiWorkspaceMutation";
    for (const domain of [
      "Settings",
      "Automation",
      "Integration",
      "Provider",
      "Meeting",
      "SelectedChannel",
      "Research",
      "TransferStation",
    ]) {
      if (
        operation === `localApi${domain}Read`
        || operation === `localApi${domain}Mutation`
      )
        return operation;
    }
    if (operation === "localApiRuntimeRead") return "localApiRuntimeRead";
    if (operation === "localApiDesktopHostRead") return "localApiOther";
    return null;
  }
  if (
    ["agentRuntimeInitialize", "agentRuntimeDesktopHandshake"].includes(
      operation,
    )
  )
    return "agentRuntimeHandshake";
  if (
    ["agentRuntimeAccountStatus", "agentRuntimeAccountUsage"].includes(
      operation,
    )
  )
    return "agentRuntimeAccountRead";
  if (
    [
      "agentRuntimeAccountLogin",
      "agentRuntimeAccountRegister",
      "agentRuntimeAccountRedeem",
      "agentRuntimeAccountLogout",
    ].includes(operation)
  )
    return "agentRuntimeAccountMutation";
  if (operation === "agentRuntimeProviderList")
    return "agentRuntimeProviderRead";
  if (operation === "agentRuntimeCredentialList")
    return "agentRuntimeCredentialRead";
  if (
    [
      "agentRuntimeCredentialStore",
      "agentRuntimeCredentialRevalidate",
      "agentRuntimeCredentialDelete",
    ].includes(operation)
  )
    return "agentRuntimeCredentialMutation";
  if (
    [
      "agentRuntimeArtifactList",
      "agentRuntimeArtifactContent",
      "agentRuntimeThreadList",
      "agentRuntimeThreadRead",
      "agentRuntimeThreadResume",
    ].includes(operation)
  )
    return "agentRuntimeConversationRead";
  if (
    [
      "agentRuntimeThreadStart",
      "agentRuntimeThreadMutation",
      "agentRuntimeTurnStart",
      "agentRuntimeTurnSteer",
      "agentRuntimeTurnInterrupt",
    ].includes(operation)
  )
    return "agentRuntimeConversationMutation";
  if (
    [
      "agentRuntimeProjectList",
      "agentRuntimeTaskList",
      "agentRuntimePlacementRead",
      "agentRuntimePlacementList",
      "agentRuntimeFileList",
      "agentRuntimeFileInvalidationRead",
    ].includes(operation)
  )
    return "agentRuntimeWorkspaceRead";
  if (
    [
      "agentRuntimeProjectMutation",
      "agentRuntimeTaskMutation",
      "agentRuntimePlacementMutation",
    ].includes(operation)
  )
    return "agentRuntimeWorkspaceMutation";
  if (
    [
      "agentRuntimeCapabilityCatalog",
      "agentRuntimeIntegrationRead",
      "agentRuntimeWindowsSandboxReadiness",
    ].includes(operation)
  )
    return "agentRuntimeIntegrationRead";
  if (
    [
      "agentRuntimeCapabilityPrewarm",
      "agentRuntimeIntegrationMutation",
      "agentRuntimeWindowsSandboxSetup",
    ].includes(operation)
  )
    return "agentRuntimeIntegrationMutation";
  if (operation === "agentRuntimeUsageSubmit")
    return "agentRuntimeUsageMutation";
  return null;
}

function mapBackendResult(result) {
  return (
    new Map([
      ["ok", { outcome: "succeeded", code: null }],
      ["timeout", { outcome: "timeout", code: "timeout" }],
      ["closed", { outcome: "failed", code: "transport_closed" }],
      ["protocol", { outcome: "failed", code: "protocol_invalid" }],
      ["overloaded", { outcome: "failed", code: "overloaded" }],
      ["remote", { outcome: "failed", code: "remote_failure" }],
      ["unavailable", { outcome: "failed", code: "unavailable" }],
      ["invalidRequest", { outcome: "failed", code: "invalid_request" }],
      ["unauthorized", { outcome: "failed", code: "unauthorized" }],
      ["forbidden", { outcome: "failed", code: "forbidden" }],
      ["notFound", { outcome: "failed", code: "not_found" }],
      ["conflict", { outcome: "failed", code: "conflict" }],
      ["internalError", { outcome: "failed", code: "internal_error" }],
      ["callerDetached", { outcome: "degraded", code: "caller_detached" }],
    ]).get(result) ?? null
  );
}
