// Boundary: converts Electron/native exceptions into one allowlisted IPC failure and durable record.

import {
  fromHostError,
  sanitizeDiagnosticRecordInput,
} from "./error-log.mjs";
import { sanitizeDiagnosticLocations } from "./safe-diagnostic-location.mjs";

const SAFE_CODE = /^[A-Za-z0-9_]{1,64}$/u;

/**
 * Logs the fuller sanitized host diagnostic, then returns only the bounded fields authorized for IPC.
 * Paths cross the renderer boundary only when the caller explicitly authorizes their display.
 */
export function createNativeOperationFailure({
  authorizedPaths = [],
  authorizedUrlHosts = [],
  code,
  error,
  level = "error",
  message,
  operation,
  write,
}) {
  const host = fromHostError(operation, error);
  const rawCode = safeHostCode(error);
  const rawMessage = sanitizeDiagnosticLocations(host.message, {
    authorizedPaths,
    authorizedUrlHosts,
  });
  const record = sanitizeDiagnosticRecordInput({
    level,
    source: "electron",
    operation,
    code,
    message,
    diagnostic: {
      ...(rawCode === null ? {} : { rawCode }),
      rawMessage,
    },
  });
  let diagnosticRecorded = false;
  try {
    const accepted = write(record);
    if (accepted === false) fallbackDiagnosticWriter(record);
    else if (accepted && typeof accepted.then === "function") {
      void Promise.resolve(accepted).then(
        (result) => { if (result === false) fallbackDiagnosticWriter(record); },
        () => fallbackDiagnosticWriter(record),
      );
    } else if (accepted === true) diagnosticRecorded = true;
  } catch {
    fallbackDiagnosticWriter(record);
  }

  return {
    code: record.code,
    ...(diagnosticRecorded ? { diagnosticRecorded: true } : {}),
    message: record.message,
    diagnostic: {
      source: "electron",
      ...(rawCode === null ? {} : { rawCode }),
      rawMessage: rawMessage || "Electron failure did not provide a specific reason.",
    },
  };
}

function fallbackDiagnosticWriter(record) {
  // The durable sink itself failed. Avoid recursive recording and emit only static sanitized metadata.
  const message = `[catalyst-diagnostics] ${record.operation}:${record.code}`;
  try {
    console.error(message);
    return;
  } catch {
    try {
      process.stderr?.write?.(`${message}\n`);
    } catch {
      // Both non-recursive static fallbacks are unavailable; preserve the native result.
    }
  }
}

function safeHostCode(error) {
  try {
    const value = error !== null && (typeof error === "object" || typeof error === "function")
      ? error.code
      : null;
    return typeof value === "string" && SAFE_CODE.test(value) ? value : null;
  } catch {
    return null;
  }
}
