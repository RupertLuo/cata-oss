import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createDesktopModelPreparationLifecycle } from "./desktop-model-preparation-lifecycle.mjs";
import { createDesktopOperationalLifecycle } from "./desktop-operational-lifecycle.mjs";

test("wires background model preparation after Renderer startup without adding a window or IPC", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(
    source,
    /createRuntimePreparationWindow|runtime-preparation:(?:action|state)|runtime-preparation\//u,
  );
  assert.match(source, /createDesktopModelPreparationLifecycle\(\{/u);
  assert.match(source, /prepareRuntime: \(\{ signal, onEvent \}\) =>\s*prepareDesktopRuntime\(/u);
  assert.match(source, /prepareConfig: \(preparation\) =>\s*prepareFunasrModelConfig\(/u);
  assert.match(source, /cancel: cancelDesktopModelsPreparation/u);
  assert.match(source, /release: releaseDesktopRuntimePreparation/u);
  assert.match(
    source,
    /rendererStartupReadinessRecovery\.rendererLoaded[\s\S]*void ensureDesktopModelsPrepared\(\)\.catch/u,
  );
});

test("Host shutdown stops the backend before cancelling preparation and releasing its late lease", async () => {
  const config = Promise.withResolvers();
  const configStarted = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const events = [];
  const models = createDesktopModelPreparationLifecycle({
    enabled: true,
    prepareRuntime: async ({ signal }) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      return {
        released: false,
        async release() {
          events.push("model-lease");
          this.released = true;
        },
      };
    },
    prepareConfig: () => {
      configStarted.resolve();
      return config.promise;
    },
    commitConfig: () => assert.fail("shutdown must not commit a late config"),
  });
  const host = createDesktopOperationalLifecycle({
    acquireResources: async (resources) => {
      resources.register("host", () => events.push("host-resources"));
    },
    stopPolling: () => events.push("polling"),
    shutdownLocalBackendProcess: async () => { events.push("backend"); },
    cancelDesktopModelsPreparation: async () => {
      events.push("cancel");
      await models.cancel();
    },
    releaseDesktopRuntimePreparation: models.release,
    recordElectronBestEffortFailure: () => assert.fail("cleanup should succeed"),
  });
  await host.acquire({});
  const preparation = models.ensurePrepared();
  await configStarted.promise;
  const shutdown = host.shutdown({ reason: "test-quit" });
  await aborted.promise;
  config.resolve("/late/config.json");
  await Promise.all([preparation, shutdown]);
  assert.deepEqual(events, ["polling", "backend", "cancel", "model-lease", "host-resources"]);
  assert.equal(models.hasActiveLease(), false);
  assert.equal(host.current(), null);
});
