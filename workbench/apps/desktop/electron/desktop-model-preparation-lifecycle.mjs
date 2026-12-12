import { createDesktopModelPreparationState } from "./desktop-model-preparation-state.mjs";

// Owns the preparation task and every acquired lease, including leases whose
// configuration or cleanup failed. Platform and filesystem choices stay in Main.
export function createDesktopModelPreparationLifecycle({
  enabled,
  prepareRuntime,
  prepareConfig,
  commitConfig,
  isQuitting = () => false,
  publish = () => {},
}) {
  const state = createDesktopModelPreparationState({
    initialState: enabled ? "idle" : "ready",
    publish,
  });
  let lease = null;
  let prepared = false;
  let preparationTask = null;
  let preparationAbortController = null;
  let releaseTask = null;

  function hasActiveLease() {
    return lease !== null && !lease.released;
  }

  function isPrepared() {
    return prepared && hasActiveLease();
  }

  function release() {
    if (releaseTask) return releaseTask;
    const currentLease = lease;
    const task = (async () => {
      await currentLease?.release();
      // Keep ownership on failure so shutdown or a later preparation can retry.
      if (lease === currentLease) {
        lease = null;
        prepared = false;
        state.reset();
      }
    })().finally(() => {
      if (releaseTask === task) releaseTask = null;
    });
    releaseTask = task;
    return task;
  }

  async function prepare() {
    const abortController = new AbortController();
    preparationAbortController = abortController;
    try {
      // A failed config cleanup must finish before another lease is acquired.
      if (lease) await release();
      if (abortController.signal.aborted) return;
      state.begin();
      const preparation = await prepareRuntime({
        signal: abortController.signal,
        onEvent: (event) => {
          if (!abortController.signal.aborted) state.progress(event);
        },
      });
      lease = preparation;
      prepared = false;
      if (!abortController.signal.aborted) {
        try {
          const config = await prepareConfig(preparation);
          // Config generation can outlive cancellation. Commit only while this
          // task still owns the active operation; the late lease still needs release.
          if (!abortController.signal.aborted) {
            commitConfig(config);
            prepared = true;
            state.ready();
            return;
          }
        } catch (error) {
          try {
            await release();
          } catch (releaseError) {
            throw new AggregateError(
              [error, releaseError],
              "Desktop Runtime configuration and lease release both failed.",
            );
          }
          throw error;
        }
      }
      await release();
    } catch (error) {
      if (error?.supportCode === "desktop_runtime_cancelled" && isQuitting())
        return;
      state.failed();
      throw error;
    } finally {
      if (preparationAbortController === abortController) {
        preparationAbortController = null;
      }
    }
  }

  function ensurePrepared() {
    if (!enabled) return Promise.resolve();
    if (preparationTask) return preparationTask;
    if (isPrepared()) return Promise.resolve();
    const task = prepare().finally(() => {
      if (preparationTask === task) preparationTask = null;
    });
    preparationTask = task;
    return task;
  }

  async function cancel() {
    preparationAbortController?.abort();
    await preparationTask;
  }

  async function ensureRecoveryPrepared() {
    await ensurePrepared();
    if (!isPrepared()) {
      throw new Error(
        "Desktop Runtime preparation completed without an active lease.",
      );
    }
  }

  return {
    current: state.current,
    isPrepared,
    hasActiveLease,
    ensurePrepared,
    ensureRecoveryPrepared,
    cancel,
    release,
  };
}
