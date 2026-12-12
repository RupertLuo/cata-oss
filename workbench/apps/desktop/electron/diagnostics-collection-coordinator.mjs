// Boundary: one Main-owned immutable diagnostics cut shared by every export channel.

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const COLLECTION_MODES = new Set(["support", "local"]);

export function createDiagnosticsCollectionCoordinator({
  requestRuntimeBarrier,
  beginObservabilityCut,
  beginErrorCut,
  captureEvidenceLoss,
  createBundleInput,
  releaseRuntime,
} = {}) {
  if (![requestRuntimeBarrier, beginObservabilityCut, beginErrorCut, captureEvidenceLoss,
    createBundleInput, releaseRuntime].every((value) => typeof value === "function")) {
    throw new TypeError("Diagnostics collection coordinator dependencies are invalid.");
  }
  const collectionsByMode = new Map();
  let collectionTail = Promise.resolve();
  let activeAttempt = null;

  const startHostCuts = (attempt) => {
    if (attempt.observabilityCut !== null || attempt.cutError !== null) return;
    try {
      attempt.observabilityCut = beginObservabilityCut();
      attempt.errorCut = beginErrorCut();
    } catch (error) {
      attempt.cutError = error;
      // error-policy: best-effort host-cut recording cannot replace the caller-visible cut failure
      recordElectronBestEffortFailure("diagnostics.collection.host-cut", error);
    }
  };

  const collectOnce = async (collectionMode) => {
    let runtimeExportId = null;
    let runtimeReleaseId = null;
    const attempt = {
      cutError: null,
      errorCut: null,
      observedExportId: null,
      observabilityCut: null,
    };
    activeAttempt = attempt;
    try {
      try {
        const final = await requestRuntimeBarrier();
        const acknowledgedExportId = final?.exportId ?? null;
        runtimeReleaseId = attempt.observedExportId ?? acknowledgedExportId;
        runtimeExportId = final?.generationCurrent === false
          || (attempt.observedExportId !== null
            && attempt.observedExportId !== acknowledgedExportId)
          ? null
          : acknowledgedExportId;
      } catch (error) {
        // Runtime completeness remains lower-bound; host-owned evidence still gets a stable cut.
        // error-policy: best-effort barrier diagnostics accompany the lower-bound collection result
        recordElectronBestEffortFailure("diagnostics.collection.runtime-barrier", error);
      }
      startHostCuts(attempt);
      if (attempt.cutError !== null) throw attempt.cutError;
      const evidenceLoss = captureEvidenceLoss(runtimeExportId);
      const errorSnapshot = await attempt.errorCut.snapshotForExport();
      const collected = await attempt.observabilityCut.collectBundle(createBundleInput({
        collectionMode,
        errorSnapshot,
        evidenceLoss,
      }), collectionMode);
      if (collectionMode === "local" && collected?.status === "collected"
        && !Buffer.isBuffer(collected.localHistoryBytes)) {
        return { status: "failed", code: "diagnostics_export_failed" };
      }
      return collected;
    } finally {
      await releaseErrorCut(attempt.errorCut);
      await releaseObservabilityCut(attempt.observabilityCut);
      if (runtimeReleaseId !== null) {
        try {
          await releaseRuntime(runtimeReleaseId);
        } catch (error) {
          // Release is mandatory best effort; collection outcome must not alter business behavior.
          // error-policy: best-effort Runtime release diagnostics cannot replace collection outcome
          recordElectronBestEffortFailure("diagnostics.collection.runtime-release", error);
        }
      }
      if (activeAttempt === attempt) activeAttempt = null;
    }
  };

  return Object.freeze({
    collect(collectionMode) {
      if (!COLLECTION_MODES.has(collectionMode)) {
        return Promise.reject(new TypeError("Diagnostics collection mode is invalid."));
      }
      const existing = collectionsByMode.get(collectionMode);
      if (existing !== undefined) return existing;
      const operation = collectionTail.then(
        () => collectOnce(collectionMode),
        (error) => {
          // error-policy: best-effort queue-tail diagnostics cannot block the next collection
          recordElectronBestEffortFailure("diagnostics.collection.queue-tail", error);
          return collectOnce(collectionMode);
        },
      );
      let tracked;
      tracked = operation.finally(() => {
        if (collectionsByMode.get(collectionMode) === tracked) {
          collectionsByMode.delete(collectionMode);
        }
      });
      collectionsByMode.set(collectionMode, tracked);
      // error-policy: best-effort queue recovery cannot replace the caller-visible failure
      collectionTail = tracked.catch((error) => {
        recordElectronBestEffortFailure("diagnostics.collection.queue", error);
      });
      return tracked;
    },
    runtimeFinalObserved(exportId) {
      const attempt = activeAttempt;
      if (attempt === null || attempt.observedExportId !== null || typeof exportId !== "string") {
        return false;
      }
      attempt.observedExportId = exportId;
      startHostCuts(attempt);
      return attempt.cutError === null;
    },
  });
}

async function releaseErrorCut(cut) {
  try {
    await cut?.release?.();
  } catch (error) {
    // Continue releasing the remaining owners.
    // error-policy: best-effort error-cut release cannot replace collection outcome
    recordElectronBestEffortFailure("diagnostics.collection.error-cut-release", error);
  }
}

async function releaseObservabilityCut(cut) {
  try {
    await cut?.release?.();
  } catch (error) {
    // Continue releasing the remaining owners.
    // error-policy: best-effort observability-cut release cannot replace collection outcome
    recordElectronBestEffortFailure("diagnostics.collection.observability-cut-release", error);
  }
}
