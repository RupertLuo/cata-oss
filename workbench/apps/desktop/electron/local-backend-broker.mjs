// Boundary: Electron main-process broker for the Local Backend's stdio transport.
//
// The Local Backend (legacy binary: catalyst-core-service) runs its API over stdin/stdout as
// newline-delimited JSON frames (see crates/local-api/src/stdio_transport.rs). This broker is the
// sole pipe owner and injects every host-owned request header after removing untrusted copies.

import { TextDecoder } from "node:util";
import { randomUUID } from "node:crypto";

import {
  canonicalBase64DecodedSize,
  isMainOwnedLocalBackendRequestHeader,
} from "./local-backend-request-policy.mjs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export const MAX_FRAME_BYTES = 512 * 1024 * 1024;
const MAX_DIAGNOSTIC_FRAME_BYTES = 8 * 1024;
export const LOCAL_BACKEND_REQUEST_TIMEOUT_MS = 120_000;
export const LOCAL_BACKEND_SUBSCRIPTION_TIMEOUT_MS = 15_000;
export const LOCAL_BACKEND_DIAGNOSTIC_EXPORT_TIMEOUT_MS = 2_000;
export const MAX_PENDING_LOCAL_BACKEND_OPERATIONS = 128;
export const MAX_LATE_LOCAL_BACKEND_TOMBSTONES = 256;
export const DESKTOP_HOST_REQUEST_HEADER = "x-catalyst-desktop-host-capability-token";
export const DIAGNOSTIC_OPERATION_HEADER = "x-catalyst-diagnostic-operation-id";

export const LOCAL_BACKEND_TRANSPORT_CODES = Object.freeze({
  bootstrapTimeout: "local_backend_bootstrap_timeout",
  closed: "local_backend_transport_closed",
  diagnosticExportUnsupported: "local_backend_diagnostic_export_unsupported",
  faulted: "local_backend_transport_faulted",
  overloaded: "local_backend_transport_overloaded",
  protocol: "local_backend_transport_protocol_error",
  requestTimeout: "local_backend_request_timeout",
  subscriptionSuperseded: "local_backend_subscription_superseded",
  subscriptionTimeout: "local_backend_subscription_timeout",
  resyncRequired: "local_backend_resync_required",
  unwritable: "local_backend_transport_unwritable",
});

const MOCK_PRODUCT_ACCOUNT_STATES = new Set([
  "signedOut",
  "activeA",
  "activeB",
  "expired",
  "revoked",
  "switching",
  "degraded",
  "serviceRecovery",
]);
const RESPONSE_KEYS = new Set(["t", "id", "status", "headers", "body"]);
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export class LocalBackendTransportError extends Error {
  constructor(code) {
    super(code);
    this.name = "LocalBackendTransportError";
    this.code = code;
  }
}

export function createLocalBackendBroker(child, {
  rendererOrigin,
  onDiagnostic,
  onEvent,
  onLifecycleTerminal,
  onStartup,
  requestTimeoutMs = LOCAL_BACKEND_REQUEST_TIMEOUT_MS,
  subscriptionTimeoutMs = LOCAL_BACKEND_SUBSCRIPTION_TIMEOUT_MS,
  diagnosticExportTimeoutMs = LOCAL_BACKEND_DIAGNOSTIC_EXPORT_TIMEOUT_MS,
  maxPendingOperations = MAX_PENDING_LOCAL_BACKEND_OPERATIONS,
  maxLateTombstones = MAX_LATE_LOCAL_BACKEND_TOMBSTONES,
} = {}) {
  let nextId = 1;
  let capabilityToken = null;
  let desktopHostCapabilityToken = null;
  let bootstrap = null;
  let bufferedChunks = [];
  let bufferedBytes = 0;
  let transportState = "active";
  let terminalError = null;
  let listenersRemoved = false;
  let writeBackpressured = false;
  const pending = new Map();
  const pendingSubscriptions = new Map();
  const pendingMockAccountControls = new Map();
  const pendingDiagnosticExports = new Map();
  const bootstrapWaiters = [];
  const lateTombstones = new Map();

  const onExit = () => closeTransport();
  const onChildError = () => faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.faulted);
  const onChildClose = () => closeTransport();
  const onStdinError = () => faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.unwritable);
  const onStdinClose = () => closeTransport();
  const onStdinDrain = () => { writeBackpressured = false; };
  const onStdoutError = () => faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.protocol);
  const onStdoutClose = () => closeTransport();

  child.once("exit", onExit);
  child.once("error", onChildError);
  child.once("close", onChildClose);
  child.stdin.once("error", onStdinError);
  child.stdin.once("close", onStdinClose);
  child.stdout.once("error", onStdoutError);
  child.stdout.once("close", onStdoutClose);
  child.stdout.on("data", onData);

  function onData(chunk) {
    if (transportState !== "active") return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    let newline;
    while ((newline = bytes.indexOf(10, offset)) >= 0) {
      const segment = bytes.subarray(offset, newline);
      if (bufferedBytes + segment.length > MAX_FRAME_BYTES) {
        faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.overloaded);
        return;
      }
      const rawLine = completeBufferedLine(segment);
      offset = newline + 1;
      let line;
      try {
        line = utf8Decoder.decode(rawLine).trim();
      } catch {
        faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.protocol);
        return;
      }
      if (!line) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.protocol);
        return;
      }
      if (frame?.t === "diagnostic" && rawLine.length > MAX_DIAGNOSTIC_FRAME_BYTES) {
        faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.overloaded);
        return;
      }
      if (!dispatch(frame)) return;
    }
    if (offset < bytes.length) {
      const remainder = bytes.subarray(offset);
      bufferedChunks.push(offset === 0 ? remainder : Buffer.from(remainder));
      bufferedBytes += remainder.length;
    }
    if (bufferedBytes > MAX_FRAME_BYTES) {
      faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.overloaded);
    }
  }

  function completeBufferedLine(segment) {
    if (bufferedChunks.length === 0) return segment;
    const line = Buffer.allocUnsafe(bufferedBytes + segment.length);
    let offset = 0;
    for (const chunk of bufferedChunks) {
      chunk.copy(line, offset);
      offset += chunk.length;
    }
    segment.copy(line, offset);
    bufferedChunks = [];
    bufferedBytes = 0;
    return line;
  }

  function dispatch(frame) {
    if (!plainObject(frame) || typeof frame.t !== "string") return protocolFault();
    switch (frame.t) {
      case "startup":
        if (typeof frame.stage !== "string"
          || !positiveSafeInteger(frame.sequence)
          || !nonNegativeSafeInteger(frame.elapsedMs)) return protocolFault();
        onStartup?.({
          stage: frame.stage,
          sequence: frame.sequence,
          elapsedMs: frame.elapsedMs,
        });
        return true;
      case "bootstrap":
        if (bootstrap || !validBootstrapFrame(frame)) return protocolFault();
        bootstrap = frame;
        capabilityToken = frame.capabilityToken;
        desktopHostCapabilityToken = frame.desktopHostCapabilityToken;
        for (const waiter of bootstrapWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.resolve(frame);
        }
        return true;
      case "res":
        return dispatchResponse(frame);
      case "evt":
        if (!plainObject(frame.event)) return protocolFault();
        onEvent?.({ kind: "event", event: frame.event });
        return true;
      case "evtSubscribed":
        return dispatchSubscription(frame);
      case "evtResync":
        if (!nonNegativeSafeInteger(frame.latest)) return protocolFault();
        for (const [id, entry] of pendingSubscriptions) {
          clearTimeout(entry.timer);
          addLateTombstone(id, "evtSubscribed");
          entry.reject(transportError(LOCAL_BACKEND_TRANSPORT_CODES.resyncRequired));
        }
        pendingSubscriptions.clear();
        onEvent?.({ kind: "resync", latest: frame.latest });
        return true;
      case "diagnostic":
        if (frame.schemaVersion !== 1
          || typeof frame.serviceInstanceId !== "string"
          || !plainObject(frame.event)) return protocolFault();
        onDiagnostic?.(frame);
        return true;
      case "diagnosticExportFinal":
        return dispatchDiagnosticExportFinal(frame);
      case "mockAccountResult":
        return dispatchMockAccountResult(frame);
      default:
        return protocolFault();
    }
  }

  function dispatchResponse(frame) {
    if (!positiveSafeInteger(frame.id)) return protocolFault();
    const entry = pending.get(frame.id);
    if (!entry) {
      if (consumeLateTombstone(frame.id, "res")) {
        publishLifecycleTerminal("lateResultDiscarded");
        return true;
      }
      return protocolFault();
    }
    if (!validResponseFrame(frame)) return protocolFault();
    pending.delete(frame.id);
    clearTimeout(entry.timer);
    const body = entry.decodeResponseBody
      ? responseBytes(frame.body)
      : frame.body;
    entry.resolve({ status: frame.status, headers: frame.headers, body });
    return true;
  }

  function dispatchSubscription(frame) {
    if (!positiveSafeInteger(frame.id)) return protocolFault();
    const entry = pendingSubscriptions.get(frame.id);
    if (!entry) {
      if (consumeLateTombstone(frame.id, "evtSubscribed")) {
        publishLifecycleTerminal("lateResultDiscarded");
        return true;
      }
      return protocolFault();
    }
    if (!bootstrap
      || frame.serviceInstanceId !== bootstrap.serviceInstanceId
      || !nonNegativeSafeInteger(frame.latest)) return protocolFault();
    pendingSubscriptions.delete(frame.id);
    clearTimeout(entry.timer);
    entry.resolve({ serviceInstanceId: frame.serviceInstanceId, latest: frame.latest });
    return true;
  }

  function publishLifecycleTerminal(terminal) {
    try {
      onLifecycleTerminal?.(terminal);
    } catch (error) {
      // error-policy: best-effort lifecycle diagnostics cannot replace the accepted late-frame outcome
      recordElectronBestEffortFailure("observability.lifecycle.publish", error);
    }
  }

  function dispatchMockAccountResult(frame) {
    if (!positiveSafeInteger(frame.id) || typeof frame.ok !== "boolean") return protocolFault();
    const entry = pendingMockAccountControls.get(frame.id);
    if (!entry) {
      if (consumeLateTombstone(frame.id, "mockAccountResult")) return true;
      return protocolFault();
    }
    if (frame.ok !== true && typeof frame.code !== "string") return protocolFault();
    pendingMockAccountControls.delete(frame.id);
    clearTimeout(entry.timer);
    if (frame.ok) entry.resolve();
    else entry.reject(transportError("mock_product_account_control_failed"));
    return true;
  }

  function dispatchDiagnosticExportFinal(frame) {
    if (!validDiagnosticExportFinal(frame, bootstrap)) return protocolFault();
    const entry = pendingDiagnosticExports.get(frame.exportId);
    if (!entry) {
      if (consumeLateTombstone(frame.exportId, "diagnosticExportFinal")) return true;
      return protocolFault();
    }
    pendingDiagnosticExports.delete(frame.exportId);
    clearTimeout(entry.timer);
    onDiagnostic?.(frame);
    entry.resolve(frame);
    return true;
  }

  function protocolFault() {
    faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.protocol);
    return false;
  }

  function write(frame) {
    if (transportState !== "active") return false;
    if (!child.stdin.writable || child.stdin.destroyed || child.stdin.writableEnded) {
      faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.unwritable);
      return false;
    }
    try {
      const accepted = child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => {
        if (error) faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.unwritable);
      });
      if (!accepted && !writeBackpressured) {
        writeBackpressured = true;
        child.stdin.once("drain", onStdinDrain);
      }
      return true;
    } catch {
      faultTransport(LOCAL_BACKEND_TRANSPORT_CODES.unwritable);
      return false;
    }
  }

  const broker = {
    bootstrapReady(timeoutMs) {
      const unavailable = unavailableError();
      if (unavailable) return Promise.reject(unavailable);
      if (bootstrap) return Promise.resolve(bootstrap);
      return new Promise((resolve, reject) => {
        const timer = armTimer(timeoutMs, () => {
          const index = bootstrapWaiters.findIndex((waiter) => waiter.timer === timer);
          if (index >= 0) bootstrapWaiters.splice(index, 1);
          reject(transportError(LOCAL_BACKEND_TRANSPORT_CODES.bootstrapTimeout));
        });
        bootstrapWaiters.push({ reject, resolve, timer });
      });
    },
    // descriptor: { method, path, headers?: [k,v][], body?: base64|null }
    request(descriptor) {
      return request(descriptor, false);
    },
    desktopRequest(descriptor) {
      return request(descriptor, true);
    },
    rendererRequest(descriptor) {
      return request(descriptor, false, true);
    },
    subscribe(after) {
      const unavailable = unavailableError();
      if (unavailable) return Promise.reject(unavailable);
      if (writeBackpressured) return overloadedRejection();
      for (const [id, entry] of pendingSubscriptions) {
        clearTimeout(entry.timer);
        addLateTombstone(id, "evtSubscribed");
        entry.reject(transportError(LOCAL_BACKEND_TRANSPORT_CODES.subscriptionSuperseded));
      }
      pendingSubscriptions.clear();
      if (pendingOperationCount() >= maxPendingOperations) return overloadedRejection();
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = armTimer(subscriptionTimeoutMs, () => {
          if (!pendingSubscriptions.delete(id)) return;
          addLateTombstone(id, "evtSubscribed");
          reject(transportError(LOCAL_BACKEND_TRANSPORT_CODES.subscriptionTimeout));
        });
        pendingSubscriptions.set(id, { resolve, reject, timer });
        write({ t: "sub", id, after: Number.isFinite(after) ? after : 0 });
      });
    },
    diagnosticExport() {
      const unavailable = unavailableError();
      if (unavailable) return Promise.reject(unavailable);
      if (!bootstrap || bootstrap.diagnosticExportVersion !== 1) {
        return Promise.reject(transportError(
          LOCAL_BACKEND_TRANSPORT_CODES.diagnosticExportUnsupported,
        ));
      }
      if (writeBackpressured || pendingDiagnosticExports.size > 0) {
        return overloadedRejection();
      }
      if (pendingOperationCount() >= maxPendingOperations) return overloadedRejection();
      const exportId = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = armTimer(diagnosticExportTimeoutMs, () => {
          if (!pendingDiagnosticExports.delete(exportId)) return;
          addLateTombstone(exportId, "diagnosticExportFinal");
          reject(transportError(LOCAL_BACKEND_TRANSPORT_CODES.requestTimeout));
        });
        pendingDiagnosticExports.set(exportId, { resolve, reject, timer });
        if (!write({ t: "diagnosticExport", exportId })) {
          clearTimeout(timer);
          pendingDiagnosticExports.delete(exportId);
          reject(unavailableError() ?? transportError(LOCAL_BACKEND_TRANSPORT_CODES.unwritable));
        }
      });
    },
    mockProductAccountControl(state) {
      const unavailable = unavailableError();
      if (unavailable) return Promise.reject(unavailable);
      if (writeBackpressured) return overloadedRejection();
      if (!MOCK_PRODUCT_ACCOUNT_STATES.has(state)) {
        return Promise.reject(transportError("mock_product_account_control_failed"));
      }
      if (pendingOperationCount() >= maxPendingOperations) return overloadedRejection();
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = armTimer(requestTimeoutMs, () => {
          if (!pendingMockAccountControls.delete(id)) return;
          addLateTombstone(id, "mockAccountResult");
          reject(transportError(LOCAL_BACKEND_TRANSPORT_CODES.requestTimeout));
        });
        pendingMockAccountControls.set(id, { resolve, reject, timer });
        write({ t: "mockAccountControl", id, state });
      });
    },
    dispose() {
      closeTransport();
      removeListeners();
    },
    state() {
      return transportState;
    },
  };

  return broker;

  function request(descriptor = {}, desktopHost, decodeResponseBody = false) {
    const unavailable = unavailableError();
    if (unavailable) return Promise.reject(unavailable);
    if (writeBackpressured) return overloadedRejection();
    if (pendingOperationCount() >= maxPendingOperations) return overloadedRejection();
    const id = nextId++;
    const headers = [
      ...sanitizeDescriptorHeaders(descriptor.headers),
      ...(capabilityToken ? [["authorization", `Bearer ${capabilityToken}`]] : []),
      ...(desktopHost && desktopHostCapabilityToken
        ? [[DESKTOP_HOST_REQUEST_HEADER, desktopHostCapabilityToken]]
        : []),
      ...(validDiagnosticOperationId(descriptor.diagnosticOperationId)
        ? [[DIAGNOSTIC_OPERATION_HEADER, descriptor.diagnosticOperationId]]
        : []),
      ["origin", rendererOrigin],
    ];
    return new Promise((resolve, reject) => {
      const timer = armTimer(requestTimeoutMs, () => {
        if (!pending.delete(id)) return;
        addLateTombstone(id, "res");
        reject(transportError(LOCAL_BACKEND_TRANSPORT_CODES.requestTimeout));
      });
      pending.set(id, { decodeResponseBody, resolve, reject, timer });
      write({
        t: "req",
        id,
        method: descriptor.method ?? "GET",
        path: descriptor.path,
        headers,
        body: descriptor.body ?? null,
      });
    });
  }

  function pendingOperationCount() {
    return pending.size + pendingSubscriptions.size + pendingMockAccountControls.size
      + pendingDiagnosticExports.size;
  }

  function overloadedRejection() {
    return Promise.reject(transportError(LOCAL_BACKEND_TRANSPORT_CODES.overloaded));
  }

  function unavailableError() {
    return transportState === "active" ? null : terminalError;
  }

  function closeTransport() {
    transitionTransport("closed", LOCAL_BACKEND_TRANSPORT_CODES.closed);
  }

  function faultTransport(code) {
    if (transitionTransport("faulted", code) && !child.stdin.destroyed) {
      // Closing the sole request pipe makes the managed Local Backend observe EOF and exit, so the
      // process owner can perform its existing recovery path instead of leaving a faulted pipe alive.
      child.stdin.destroy();
    }
  }

  function transitionTransport(nextState, code) {
    if (transportState !== "active") return false;
    transportState = nextState;
    terminalError = transportError(code);
    writeBackpressured = false;
    child.stdin.off("drain", onStdinDrain);
    bufferedChunks = [];
    bufferedBytes = 0;
    child.stdout.off("data", onData);
    rejectBootstrap(terminalError);
    rejectPending(pending, terminalError);
    rejectPending(pendingSubscriptions, terminalError);
    rejectPending(pendingMockAccountControls, terminalError);
    rejectPending(pendingDiagnosticExports, terminalError);
    lateTombstones.clear();
    return true;
  }

  function rejectBootstrap(error) {
    for (const waiter of bootstrapWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  function rejectPending(entries, error) {
    for (const entry of entries.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    entries.clear();
  }

  function addLateTombstone(id, expectedType) {
    lateTombstones.delete(id);
    lateTombstones.set(id, expectedType);
    if (lateTombstones.size > maxLateTombstones) {
      lateTombstones.delete(lateTombstones.keys().next().value);
    }
  }

  function consumeLateTombstone(id, expectedType) {
    if (lateTombstones.get(id) !== expectedType) return false;
    lateTombstones.delete(id);
    return true;
  }

  function removeListeners() {
    if (listenersRemoved) return;
    listenersRemoved = true;
    child.stdout.off("data", onData);
    child.off("exit", onExit);
    child.off("error", onChildError);
    child.off("close", onChildClose);
    child.stdin.off("error", onStdinError);
    child.stdin.off("close", onStdinClose);
    child.stdin.off("drain", onStdinDrain);
    child.stdout.off("error", onStdoutError);
    child.stdout.off("close", onStdoutClose);
  }
}

function sanitizeDescriptorHeaders(headers) {
  if (!Array.isArray(headers)) return [];
  return headers.filter((entry) => (
    Array.isArray(entry)
    && entry.length === 2
    && !isMainOwnedLocalBackendRequestHeader(entry[0])
  ));
}

function responseBytes(body) {
  const decoded = Buffer.from(body, "base64");
  if (decoded.byteOffset === 0 && decoded.byteLength === decoded.buffer.byteLength) {
    return new Uint8Array(decoded.buffer);
  }
  const owned = new Uint8Array(decoded.byteLength);
  owned.set(decoded);
  return owned;
}

function validResponseFrame(frame) {
  if (Object.keys(frame).some((key) => !RESPONSE_KEYS.has(key))
    || Object.keys(frame).length !== RESPONSE_KEYS.size
    || !Number.isSafeInteger(frame.status)
    || frame.status < 100
    || frame.status > 599
    || !Array.isArray(frame.headers)
    || typeof frame.body !== "string"
    || canonicalBase64DecodedSize(frame.body) === null) return false;
  return frame.headers.every((entry) => (
    Array.isArray(entry)
    && entry.length === 2
    && typeof entry[0] === "string"
    && HTTP_TOKEN.test(entry[0])
    && typeof entry[1] === "string"
    && !/[\u0000-\u0008\u000a-\u001f\u007f]/u.test(entry[1])
  ));
}

function validBootstrapFrame(frame) {
  return typeof frame.apiVersion === "string"
    && frame.apiVersion.length > 0
    && typeof frame.serviceInstanceId === "string"
    && frame.serviceInstanceId.length > 0
    && typeof frame.capabilityToken === "string"
    && frame.capabilityToken.length > 0
    && typeof frame.desktopHostCapabilityToken === "string"
    && frame.desktopHostCapabilityToken.length > 0
    && (frame.diagnosticExportVersion === undefined
      || positiveSafeInteger(frame.diagnosticExportVersion));
}

function validDiagnosticExportFinal(frame, bootstrap) {
  const keys = [
    "t", "schemaVersion", "serviceInstanceId", "exportId", "finalSequence", "lossSummary",
  ];
  const lossKeys = ["schemaVersion", "runtimeObserver", "runtimeRelay", "stdioDiagnostic"];
  const counterKeys = ["accepted", "forwarded", "dropped", "rejected"];
  const exact = (value, expected) => plainObject(value)
    && Object.keys(value).length === expected.length
    && Object.keys(value).every((key) => expected.includes(key));
  const validCounter = (value) => exact(value, counterKeys)
    && counterKeys.every((key) => nonNegativeSafeInteger(value[key]))
    && value.accepted === value.forwarded + value.dropped + value.rejected;
  return exact(frame, keys)
    && frame.schemaVersion === 1
    && frame.serviceInstanceId === bootstrap?.serviceInstanceId
    && validDiagnosticOperationId(frame.exportId)
    && nonNegativeSafeInteger(frame.finalSequence)
    && exact(frame.lossSummary, lossKeys)
    && frame.lossSummary.schemaVersion === 1
    && validCounter(frame.lossSummary.runtimeObserver)
    && validCounter(frame.lossSummary.runtimeRelay)
    && validCounter(frame.lossSummary.stdioDiagnostic)
    && frame.finalSequence === frame.lossSummary.runtimeObserver.accepted
    && frame.lossSummary.runtimeRelay.accepted === frame.lossSummary.runtimeObserver.forwarded
    && frame.lossSummary.stdioDiagnostic.accepted >= frame.lossSummary.runtimeRelay.forwarded;
}

function validDiagnosticOperationId(value) {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function nonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function transportError(code) {
  return new LocalBackendTransportError(code);
}

function armTimer(timeoutMs, callback) {
  const timer = setTimeout(callback, timeoutMs);
  timer.unref?.();
  return timer;
}
