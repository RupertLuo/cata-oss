// Boundary: next-process data-root relocation coordinator. It runs after the source-scoped
// single-instance lock is owned, but before Chromium, diagnostics, or Local Backend writers start.

import path from "node:path";

import {
  archiveTerminalDataRootRelocation,
  markDataRootRelocationFailed,
  markDataRootRelocationSucceeded,
  readDataRootRelocation,
  validateDataRootRelocationEndpoints,
} from "./data-root-relocation.mjs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const SHA256 = /^[0-9a-f]{64}$/u;

function sameRoot(left, right) {
  return typeof left === "string"
    && typeof right === "string"
    && path.resolve(left) === path.resolve(right);
}

function completedRelocation(result) {
  return (result?.status === "completed" || result?.status === "already-migrated")
    && result.manifest?.completeForRelocation === true
    && SHA256.test(result.manifest?.targetFingerprint ?? "");
}

async function settleFailure(controlRoot, record, code) {
  try {
    const failed = await markDataRootRelocationFailed(
      controlRoot,
      record.transactionId,
      { code },
    );
    return { status: "failed", record: failed, code };
  } catch (error) {
    // error-policy: best-effort control settlement diagnostics cannot replace blocked recovery
    recordElectronBestEffortFailure("data-root.relocation.control-settle", error);
    return { status: "blocked", record, code: "data_root_relocation_control_failed" };
  }
}

export async function processNextStartDataRootRelocation({
  activeRoot,
  controlRoot,
  executeRelocation,
}) {
  let record;
  try {
    record = await readDataRootRelocation(controlRoot);
  } catch (error) {
    // error-policy: best-effort invalid-control diagnostics cannot replace blocked recovery
    recordElectronBestEffortFailure("data-root.relocation.control-read", error);
    return { status: "blocked", record: null, code: "data_root_relocation_control_invalid" };
  }
  if (!record) return { status: "none", record: null };

  if (record.status === "succeeded") {
    if (sameRoot(activeRoot, record.targetRoot)) {
      try {
        await archiveTerminalDataRootRelocation(controlRoot, record.transactionId);
        return { status: "confirmed", record };
      } catch (error) {
        // error-policy: best-effort evidence archival diagnostics cannot replace blocked recovery
        recordElectronBestEffortFailure("data-root.relocation.archive", error);
        return { status: "blocked", record, code: "data_root_relocation_archive_failed" };
      }
    }
    if (sameRoot(activeRoot, record.sourceRoot)) return { status: "activate", record };
    return { status: "blocked", record, code: "data_root_relocation_active_root_mismatch" };
  }

  if (!sameRoot(activeRoot, record.sourceRoot)) {
    return record.status === "pending"
      ? settleFailure(controlRoot, record, "data_root_relocation_source_mismatch")
      : { status: "blocked", record, code: "data_root_relocation_active_root_mismatch" };
  }
  if (record.status === "failed") return { status: "failed", record, code: record.failures.at(-1)?.code };

  try {
    await validateDataRootRelocationEndpoints(record);
  } catch (error) {
    // error-policy: best-effort endpoint diagnostics accompany authoritative failed settlement
    recordElectronBestEffortFailure("data-root.relocation.endpoint-preflight", error);
    return settleFailure(controlRoot, record, "data_root_relocation_endpoint_changed");
  }

  let result;
  let executionFailed = false;
  try {
    result = await executeRelocation(record.sourceRoot, record.targetRoot);
  } catch (error) {
    // error-policy: best-effort executor diagnostics accompany authoritative failed settlement
    recordElectronBestEffortFailure("data-root.relocation.execute", error);
    executionFailed = true;
  }
  if (executionFailed) {
    return settleFailure(controlRoot, record, "data_root_relocation_execution_failed");
  }
  if (!completedRelocation(result)) {
    return settleFailure(controlRoot, record, "data_root_relocation_incomplete");
  }
  try {
    // The copy receipt is not authority to switch roots if either endpoint was replaced during
    // the transaction. Revalidate the recorded directory identities immediately before commit.
    await validateDataRootRelocationEndpoints(record);
  } catch (error) {
    // error-policy: best-effort endpoint diagnostics accompany authoritative failed settlement
    recordElectronBestEffortFailure("data-root.relocation.endpoint-commit", error);
    return settleFailure(controlRoot, record, "data_root_relocation_endpoint_changed");
  }

  try {
    const succeeded = await markDataRootRelocationSucceeded(
      controlRoot,
      record.transactionId,
      { targetFingerprint: result.manifest.targetFingerprint },
    );
    return { status: "activate", record: succeeded, result };
  } catch (error) {
    // error-policy: best-effort success receipt diagnostics cannot replace blocked recovery
    recordElectronBestEffortFailure("data-root.relocation.success-receipt", error);
    return { status: "blocked", record, code: "data_root_relocation_control_failed" };
  }
}
