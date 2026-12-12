// Boundary: owns one active Desktop Host generation and its retryable shutdown.
import { createDesktopResourceStack } from "./desktop-resource-stack.mjs";

export function createDesktopOperationalLifecycle({
  acquireResources,
  stopPolling,
  shutdownLocalBackendProcess,
  cancelDesktopModelsPreparation,
  releaseDesktopRuntimePreparation,
  recordElectronBestEffortFailure,
}) {
  let desktopOperationalGeneration = 0;
  let desktopOperationalResources = null;
  let desktopOperationalShutdown = null;
  function beginDesktopOperationalGeneration() {
    if (desktopOperationalResources?.accepting())
      return desktopOperationalResources;
    desktopOperationalGeneration += 1;
    const resources = createDesktopResourceStack({
      generation: desktopOperationalGeneration,
      onReleaseError: (_name, error) => {
        // error-policy: best-effort resource-release diagnostics cannot replace shutdown's AggregateError
        recordElectronBestEffortFailure("shutdown.desktop-resource", error);
      },
    });
    desktopOperationalResources = resources;
    desktopOperationalShutdown = null;
    return resources;
  }

  function requireDesktopOperationalWork(operation) {
    const resources = desktopOperationalResources;
    if (!resources) {
      throw new Error(`Desktop Host generation is unavailable: ${operation}.`);
    }
    resources.assertAccepting(operation);
  }

  async function acquireDesktopOperationalGeneration(window) {
    const resources = beginDesktopOperationalGeneration();
    try {
      await acquireResources(resources, window);
      return resources;
    } catch (error) {
      try {
        await resources.shutdown("startup-failure");
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Desktop Host generation startup and rollback both failed.",
        );
      }
      if (desktopOperationalResources === resources)
        desktopOperationalResources = null;
      throw error;
    }
  }

  function shutdownDesktopOperationalGeneration({
    backendStopped = false,
    reason,
  } = {}) {
    const resources = desktopOperationalResources;
    if (!resources) return Promise.resolve();
    if (desktopOperationalShutdown?.resources === resources) {
      return desktopOperationalShutdown.promise;
    }
    resources.seal();
    const operation = (async () => {
      const failures = [];
      const attempt = async (operation) => {
        return await (async () => {
          await operation();
        })().then(
          () => ({ ok: true }),
          (error) => {
            return { ok: false, error };
          },
        );
      };
      const collect = async (operation) => {
        const outcome = await attempt(operation);
        if (!outcome.ok) failures.push(outcome.error);
      };
      stopPolling();
      if (!backendStopped) await collect(() => shutdownLocalBackendProcess());
      await collect(() => cancelDesktopModelsPreparation());
      await collect(() => releaseDesktopRuntimePreparation());
      await collect(() => resources.shutdown(reason ?? "shutdown"));
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          "Desktop operational resource shutdown was incomplete.",
        );
      }
      if (desktopOperationalResources === resources)
        desktopOperationalResources = null;
    })();
    const promise = operation.catch((error) => {
      if (desktopOperationalShutdown?.resources === resources) {
        desktopOperationalShutdown = null;
      }
      throw error;
    });
    desktopOperationalShutdown = { promise, resources };
    return promise;
  }

  return {
    current: () => desktopOperationalResources,
    begin: beginDesktopOperationalGeneration,
    requireWork: requireDesktopOperationalWork,
    acquire: acquireDesktopOperationalGeneration,
    shutdown: shutdownDesktopOperationalGeneration,
  };
}
