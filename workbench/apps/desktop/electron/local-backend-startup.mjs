export function createLocalBackendStartup({
  start,
  confirmRecovery,
  requestQuit,
  pipeline,
  recoverInitialFailure,
  currentBootstrap,
  getReadiness,
  getInstallRecoveryFailure,
  clearInstallRecoveryFailure,
}) {
  async function startWithDataRecovery() {
    try {
      return await start();
    } catch (error) {
      const recoveryDomain = error?.localStoreRecoveryDomain;
      if (!recoveryDomain) throw error;
      const decision = await confirmRecovery(recoveryDomain);
      if (decision.status === "confirmed") {
        return start({ localStoreRecoveryApproval: recoveryDomain });
      }
      requestQuit();
      const cancelled = new Error("Local store recovery was cancelled.");
      cancelled.code = "startup_cancelled";
      throw cancelled;
    }
  }

  async function startForRenderer() {
    getReadiness()?.backendStartRequested();
    try {
      const recoveryFailure = getInstallRecoveryFailure();
      let bootstrap;
      if (!recoveryFailure && !pipeline.completed("local-backend-ready")) {
        await pipeline.waitFor("main-window-load");
        bootstrap = await pipeline.runStep({
          id: "local-backend-ready",
          phase: "backendBringup",
          dependsOn: ["main-window-load"],
          critical: true,
          // Each attempt owns a 150 s platform budget; the recovery loop may
          // consume three attempts plus 500/1000 ms backoff. Preserve its terminal result.
          timeoutMs: 540_000,
          run: async () => {
            try {
              return await startWithDataRecovery();
            } catch (error) {
              if (error?.code === "startup_cancelled") throw error;
              const recovery = await recoverInitialFailure(error);
              if (recovery.status === "recovered") return currentBootstrap();
              throw error;
            }
          },
        });
      } else {
        bootstrap = await start();
        if (recoveryFailure) clearInstallRecoveryFailure();
      }
      getReadiness()?.backendReady();
      return bootstrap;
    } catch (error) {
      if (error?.code === "startup_cancelled") throw error;
      void getReadiness()?.backendFailed(error);
      const recoveryFailure = getInstallRecoveryFailure();
      if (!recoveryFailure) throw error;
      throw new AggregateError(
        [recoveryFailure, error],
        "Desktop update recovery is incomplete; Local Backend startup must be retried.",
      );
    }
  }

  return { startWithDataRecovery, startForRenderer };
}
