import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_STAGE_ACK_BYTES,
  STARTUP_STAGE_ACK_TIMEOUT_MS,
  createStartupCoordinator,
  createStartupStageClient,
} from "./startup-stage-client.mjs";

const ENVIRONMENT = {
  CATALYST_STARTUP_SESSION_ID: "startup-0123456789abcdef0123456789abcdef",
  CATALYST_STAGE_PIPE: String.raw`\\.\pipe\Catalyst.Startup.test`,
  CATALYST_STAGE_CREDENTIAL: "a".repeat(32),
};

function terminalAck(event, overrides = {}) {
  return `${JSON.stringify({
    schemaVersion: 1,
    startupSessionId: event.startupSessionId,
    processInstanceId: event.processInstanceId,
    sequence: event.sequence,
    stage: "startupCompleted",
    status: "accepted",
    ...overrides,
  })}\n`;
}

test("terminal ACK byte and time bounds are stable", () => {
  assert.equal(MAX_STAGE_ACK_BYTES, 512);
  assert.equal(STARTUP_STAGE_ACK_TIMEOUT_MS, 1_000);
});

test("stage publisher increments sequence and consumes its complete launch capability", async () => {
  const writes = [];
  const env = { ...ENVIRONMENT };
  const client = createStartupStageClient({
    env,
    connect: async () => ({ write: (value) => writes.push(JSON.parse(value)) }),
    now: () => 25,
    processId: 7,
  });

  assert.equal(env.CATALYST_STARTUP_SESSION_ID, undefined);
  assert.equal(env.CATALYST_STAGE_PIPE, undefined);
  assert.equal(env.CATALYST_STAGE_CREDENTIAL, undefined);
  await client.publish("electronReady", "electronShell", { pid: "7" });
  await client.publish("rendererLoadStarted", "renderer", {});
  await client.publish("coreTransportReady", "core", {});

  assert.equal(writes[0].event.sequence, 1);
  assert.equal(writes[1].event.sequence, 2);
  assert.equal(writes[0].event.component, "electron-shell");
  assert.equal(writes[2].event.component, "local-backend");
  assert.equal(JSON.stringify(writes[0].event).includes("aaaa"), false);
});

test("connection failure remains transient and does not create a second durable store", async () => {
  const client = createStartupStageClient({
    env: { ...ENVIRONMENT },
    connect: async () => {
      throw new Error("pipe unavailable");
    },
    now: () => 31,
    processId: 8,
  });

  const published = await client.publish("electronReady", "electronShell", {
    pid: "8",
  });

  assert.equal(published, false);
});

test("terminal publish waits for the exact authenticated Launcher ACK", async () => {
  const writes = [];
  let acknowledge;
  let wroteTerminal;
  const terminalWritten = new Promise((resolve) => {
    wroteTerminal = resolve;
  });
  const ack = new Promise((resolve) => {
    acknowledge = resolve;
  });
  const client = createStartupStageClient({
    env: { ...ENVIRONMENT },
    connect: async () => ({
      readAck: () => ack,
      write: (value) => {
        writes.push(JSON.parse(value));
        wroteTerminal();
      },
    }),
  });

  let settled = false;
  const publishing = client
    .publish("startupCompleted", "renderer", {})
    .then((result) => {
      settled = true;
      return result;
    });
  await terminalWritten;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  acknowledge(terminalAck(writes[0].event));
  assert.equal(await publishing, true);
});

test("terminal publish rejects a mismatched or oversized ACK", async () => {
  for (const readAck of [
    (event) => terminalAck(event, { sequence: event.sequence + 1 }),
    (event) =>
      terminalAck(event, {
        startupSessionId: `${event.startupSessionId}-other`,
      }),
    (event) => terminalAck(event, { unexpected: true }),
    () => `${"x".repeat(512)}\n`,
  ]) {
    let event;
    const client = createStartupStageClient({
      env: { ...ENVIRONMENT },
      connect: async () => ({
        readAck: () => readAck(event),
        write: (value) => {
          event = JSON.parse(value).event;
        },
      }),
    });

    assert.equal(
      await client.publish("startupCompleted", "renderer", {}),
      false,
    );
  }
});

test("terminal ACK wait has a hard deadline", async () => {
  const started = Date.now();
  const client = createStartupStageClient({
    env: { ...ENVIRONMENT },
    ackTimeoutMs: 5,
    connect: async () => ({
      readAck: () => new Promise(() => {}),
      write: () => undefined,
    }),
  });

  assert.equal(
    await client.publish("startupCompleted", "renderer", {}),
    false,
  );
  assert.ok(Date.now() - started < 1_000);
});

test("publisher rejects unknown facts before touching either transport", async () => {
  let connected = false;
  const client = createStartupStageClient({
    env: { ...ENVIRONMENT },
    connect: async () => {
      connected = true;
    },
  });

  await assert.rejects(
    client.publish("electronReady", "electronShell", {
      rawCommandLine: "secret",
    }),
    /startup facts/u,
  );
  assert.equal(connected, false);
});

test("coordinator emits startupCompleted once after both Local Backend and renderer are ready", async () => {
  const stages = [];
  const coordinator = createStartupCoordinator({
    client: { publish: async (stage) => stages.push(stage) },
  });

  await coordinator.publish("rendererReady", "renderer");
  await coordinator.publish("coreTransportReady", "core");
  await coordinator.publish("coreTransportReady", "core");

  assert.deepEqual(stages, [
    "rendererReady",
    "coreTransportReady",
    "startupCompleted",
    "coreTransportReady",
  ]);
});

test("coordinator never lets telemetry failure replace startup", async () => {
  const coordinator = createStartupCoordinator({
    client: {
      publish: async () => {
        throw new Error("disk full");
      },
    },
  });

  await assert.doesNotReject(() =>
    coordinator.publish("rendererReady", "renderer"),
  );
});

test("degraded renderer fallback completes startup exactly once", async () => {
  const stages = [];
  let completions = 0;
  const coordinator = createStartupCoordinator({
    client: { publish: async (stage) => stages.push(stage) },
    onComplete: () => {
      completions += 1;
    },
  });

  assert.equal(await coordinator.completeDegraded(), true);
  assert.equal(await coordinator.completeDegraded(), false);
  await coordinator.publish("coreTransportReady", "core");

  assert.deepEqual(stages, ["startupCompleted", "coreTransportReady"]);
  assert.equal(completions, 1);
});
