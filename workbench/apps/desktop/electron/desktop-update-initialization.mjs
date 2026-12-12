import { createUnavailableDesktopUpdater } from "./update-startup-config.mjs";

// Owns deferred initialization and the polling lease, not installation or IPC authority.
export function createDesktopUpdateInitialization({
  loadConfig,
  createCoordinator,
  startPolling,
  isQuitting,
  reportFailure,
}) {
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  let started = false;
  let closed = false;
  let coordinator = null;
  let stopPolling = null;
  let preferencesStore = {
    read: () => ({ automaticChecks: false, backgroundDownloads: false }),
    write: (preferences) => ({ ...preferences }),
  };

  function unavailable() {
    return createUnavailableDesktopUpdater({ preferencesStore });
  }

  function beginPolling() {
    if (closed || isQuitting() || !coordinator || stopPolling) return;
    stopPolling = startPolling({
      check: () => coordinator.checkAutomatically(),
    });
  }

  function endPolling() {
    if (!stopPolling) return;
    // Keep the lease on failure so the owning shutdown path can retry its release.
    stopPolling();
    stopPolling = null;
  }

  function begin() {
    if (started || closed) return ready;
    started = true;
    // Open-source local edition: private auto-updater is permanently disabled.
    resolveReady(unavailable());
    return ready;
  }

  return {
    ready,
    begin,
    startPolling: beginPolling,
    stopPolling: endPolling,
    close() {
      closed = true;
      resolveReady(coordinator ?? unavailable());
      endPolling();
    },
  };
}
