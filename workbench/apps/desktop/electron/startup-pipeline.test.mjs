import assert from "node:assert/strict";
import test from "node:test";

import {
  createStartupPipeline,
  STARTUP_PHASES,
  StartupStepTimeoutError,
} from "./startup-pipeline.mjs";

test("publishes the WorkBuddy-aligned startup phase order", () => {
  assert.deepEqual(STARTUP_PHASES, [
    "preAppInit",
    "appConfig",
    "windowBringup",
    "backendBringup",
    "rendererReady",
    "postReady",
  ]);
});

test("runs dependency-ordered steps and records bounded lifecycle events", async () => {
  const events = [];
  const pipeline = createStartupPipeline({
    onEvent: (event) => events.push(event),
  });
  await pipeline.runStep({
    id: "config",
    phase: "appConfig",
    critical: true,
    timeoutMs: 100,
    run: async () => "configured",
  });
  assert.equal(
    await pipeline.runStep({
      id: "window",
      phase: "windowBringup",
      dependsOn: ["config"],
      critical: true,
      timeoutMs: 100,
      run: async () => "visible",
    }),
    "visible",
  );
  assert.deepEqual(
    events.map(({ type, id }) => `${type}:${id}`),
    [
      "started:config",
      "completed:config",
      "started:window",
      "completed:window",
    ],
  );
});

test("fails closed when dependencies or critical timeouts are missing", async () => {
  const pipeline = createStartupPipeline();
  assert.throws(
    () =>
      pipeline.runStep({
        id: "window",
        phase: "windowBringup",
        dependsOn: ["config"],
        critical: true,
        timeoutMs: 100,
        run: async () => undefined,
      }),
    /missing dependency/u,
  );
  assert.throws(
    () =>
      pipeline.runStep({
        id: "config",
        phase: "appConfig",
        critical: true,
        run: async () => undefined,
      }),
    /require a positive timeout/u,
  );
});

test("a critical timeout becomes the terminal pipeline failure", async () => {
  let fire;
  const pipeline = createStartupPipeline({
    setTimer: (callback) => {
      fire = callback;
      return 1;
    },
    clearTimer: () => undefined,
  });
  const pending = pipeline.runStep({
    id: "backend",
    phase: "backendBringup",
    critical: true,
    timeoutMs: 90_000,
    run: () => new Promise(() => {}),
  });
  fire();
  await assert.rejects(pending, StartupStepTimeoutError);
  assert.equal(pipeline.failed(), true);
  assert.throws(
    () =>
      pipeline.runStep({
        id: "renderer",
        phase: "rendererReady",
        critical: true,
        timeoutMs: 10,
        run: async () => undefined,
      }),
    /already failed/u,
  );
});

test("a dependent caller can wait for an already-running startup step", async () => {
  let finish;
  const pipeline = createStartupPipeline();
  const running = pipeline.runStep({
    id: "window",
    phase: "windowBringup",
    critical: true,
    timeoutMs: 100,
    run: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const waited = pipeline.waitFor("window");

  await Promise.resolve();
  finish("visible");

  assert.equal(await running, "visible");
  assert.equal(await waited, "visible");
  await assert.doesNotReject(() => pipeline.waitFor("window"));
  await assert.rejects(() => pipeline.waitFor("backend"), /has not started/u);
});
