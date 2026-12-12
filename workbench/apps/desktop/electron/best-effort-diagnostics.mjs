// Boundary: process-local Electron warning reporter configured with the production durable sink.

import { createNativeOperationFailure } from "./native-operation-failure.mjs";
import { createEvidenceLossCounter } from "./observability-contract.mjs";

const SAFE_OPERATION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const PRECONFIGURATION_LIMIT = 64;
let diagnosticWriter = null;
let pendingRecords = [];
let preconfigurationLoss = createEvidenceLossCounter();
let pendingPreconfigurationSettlements = 0;

export function electronDiagnosticLossSnapshot() {
  const drained = pendingRecords.length === 0 && pendingPreconfigurationSettlements === 0;
  return preconfigurationLoss.snapshot(drained ? "exact" : "lower_bound");
}

export function configureElectronDiagnosticWriter(writer) {
  if (writer !== null && typeof writer !== "function") {
    throw new TypeError("The Electron diagnostic writer must be a function or null.");
  }
  diagnosticWriter = writer;
  if (writer === null) {
    pendingRecords = [];
    preconfigurationLoss = createEvidenceLossCounter();
    pendingPreconfigurationSettlements = 0;
    return;
  }
  const pending = pendingRecords;
  pendingRecords = [];
  pendingPreconfigurationSettlements += pending.length;
  const loss = preconfigurationLoss;
  for (const record of pending) {
    forwardPreconfigurationRecord(record, loss);
  }
}

export function recordElectronBestEffortFailure(operation, error) {
  if (typeof operation !== "string" || !SAFE_OPERATION.test(operation)) {
    throw new TypeError("The Electron diagnostic operation must be a static safe label.");
  }
  return createNativeOperationFailure({
    code: "electron_best_effort_failed",
    error,
    level: "warn",
    message: "A best-effort Electron operation failed.",
    operation,
    write: writeDiagnosticRecord,
  });
}

function writeDiagnosticRecord(record) {
  if (diagnosticWriter) {
    return writeConfiguredRecord(record);
  }
  if (pendingRecords.length >= PRECONFIGURATION_LIMIT) {
    pendingRecords.shift();
    preconfigurationLoss.drop();
  }
  pendingRecords.push(record);
  preconfigurationLoss.accept();
  fallbackDiagnosticWriter(record);
  return true;
}

function writeConfiguredRecord(record) {
  const accepted = diagnosticWriter(record);
  if (accepted && typeof accepted.then === "function") {
    return normalizeConfiguredAcceptance(accepted);
  }
  return accepted !== false;
}

async function normalizeConfiguredAcceptance(accepted) {
  try {
    return await accepted !== false;
  } catch {
    // error-policy: expected-failure asynchronous diagnostic sink loss is represented by false acceptance
    return false;
  }
}

function forwardPreconfigurationRecord(record, loss) {
  try {
    const accepted = writeConfiguredRecord(record);
    if (accepted && typeof accepted.then === "function") {
      void accepted.then((result) => settlePreconfigurationRecord(loss, result));
    } else {
      settlePreconfigurationRecord(loss, accepted);
    }
  } catch {
    settlePreconfigurationRecord(loss, false);
  }
}

function settlePreconfigurationRecord(loss, accepted) {
  if (accepted === true) {
    loss.forward();
  } else {
    loss.drop();
  }
  if (loss === preconfigurationLoss) pendingPreconfigurationSettlements -= 1;
}

function fallbackDiagnosticWriter(record) {
  // This path is limited to module/unit use before main configures the durable writer. Never mirror
  // raw diagnostics because console capture may not yet be installed.
  const message = `[catalyst-diagnostics] ${record.operation}:${record.code}`;
  try {
    console.error(message);
    return;
  } catch {
    try {
      process.stderr?.write?.(`${message}\n`);
    } catch {
      // Both non-recursive static fallbacks are unavailable; preserve the original operation.
    }
  }
}
