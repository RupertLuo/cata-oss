import { randomUUID } from "node:crypto";
import net from "node:net";
import { TextDecoder } from "node:util";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const MAX_FRAME_BYTES = 8_192;
export const MAX_STAGE_ACK_BYTES = 512;
export const STARTUP_STAGE_ACK_TIMEOUT_MS = 1_000;
const ALLOWED_FACTS = new Set(["exitCode", "pid", "signal", "win32Code"]);
const ALLOWED_STAGES = new Set([
  "launcherStarted",
  "signatureFastCheckComplete",
  "electronSpawnRequested",
  "electronProcessStarted",
  "electronReady",
  "vendorCheckComplete",
  "coreSpawnRequested",
  "coreProcessStarted",
  "coreTransportReady",
  "rendererLoadStarted",
  "rendererReady",
  "startupCompleted",
]);
const COMPONENTS = new Map([
  ["installation", "installation"],
  ["launcher", "launcher"],
  ["electronShell", "electron-shell"],
  ["electron-shell", "electron-shell"],
  ["renderer", "renderer"],
  // Launcher stage/component values are a published compatibility contract. Normalize their
  // legacy names at this Desktop Host boundary before writing new diagnostic events.
  ["core", "local-backend"],
  ["appServer", "agent-runtime"],
  ["app-server", "agent-runtime"],
]);

export function createStartupStageClient({
  env = process.env,
  connect = connectNamedPipe,
  now = () => Math.round(performance.now()),
  processId = process.pid,
  instanceNonce = randomUUID().replaceAll("-", ""),
  ackTimeoutMs = STARTUP_STAGE_ACK_TIMEOUT_MS,
} = {}) {
  const startupSessionId = env.CATALYST_STARTUP_SESSION_ID;
  const pipeName = env.CATALYST_STAGE_PIPE;
  const credential = env.CATALYST_STAGE_CREDENTIAL;
  // The three values form one launch-scoped capability. Consume all of them before any later
  // app.relaunch() so a replacement process cannot inherit a configured-but-incomplete channel.
  delete env.CATALYST_STARTUP_SESSION_ID;
  delete env.CATALYST_STAGE_PIPE;
  delete env.CATALYST_STAGE_CREDENTIAL;
  const configured = [startupSessionId, pipeName, credential].some(Boolean);
  const valid =
    validSessionId(startupSessionId)
    && typeof pipeName === "string"
    && pipeName.length >= 1
    && pipeName.length <= 256
    && typeof credential === "string"
    && /^[0-9a-f]{32}$/u.test(credential);
  const processInstanceId = `electron-${processId}-${instanceNonce}`.slice(
    0,
    64,
  );
  let sequence = 0;
  let connectionPromise = null;
  let closed = false;

  async function publish(stage, component, facts = {}) {
    if (!configured) return false;
    if (!valid) throw new Error("startup stage configuration is invalid");
    if (closed) return false;
    const event = createEvent({
      startupSessionId,
      processInstanceId,
      sequence: ++sequence,
      monotonicMs: boundedInteger(now()),
      stage,
      component,
      facts,
    });
    const frame = `${JSON.stringify({ credential, event })}\n`;
    if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES) {
      throw new Error("startup stage frame is too large");
    }
    let connection;
    try {
      connectionPromise ??= (async () => connect(pipeName))();
      connection = await connectionPromise;
      await connection.write(frame);
      if (stage === "startupCompleted") {
        await waitForTerminalAck(connection, event, ackTimeoutMs);
      }
      return true;
    } catch (error) {
      connection?.destroy?.();
      connectionPromise = null;
      // error-policy: the launch pipe is transient progress signaling. Durable startup evidence is
      // written only by the data-root-scoped observability store once that store is available.
      recordElectronBestEffortFailure("startup-stage.transport", error);
      return false;
    }
  }

  async function close() {
    closed = true;
    if (!connectionPromise) return;
    try {
      const connection = await connectionPromise;
      connection.end?.();
      connection.destroy?.();
    } catch (error) {
      // error-policy: best-effort startup transport cleanup cannot change product shutdown
      recordElectronBestEffortFailure("startup-stage.connection.close", error);
    }
  }

  return { close, enabled: configured && valid, processInstanceId, publish };
}

export function createStartupCoordinator({
  client,
  onComplete = () => undefined,
}) {
  let localBackendReady = false;
  // `rendererReady` is published by the explicit Renderer business-ready IPC after snapshot,
  // initial thread hydration, and event replay acknowledgement; did-finish-load is insufficient.
  let rendererReady = false;
  let completed = false;

  async function safePublish(stage, component, facts = {}) {
    try {
      await client.publish(stage, component, facts);
    } catch (error) {
      // error-policy: best-effort startup telemetry cannot replace the product startup outcome
      recordElectronBestEffortFailure("startup-stage.publish", error);
    }
  }

  async function publish(stage, component, facts = {}) {
    await safePublish(stage, component, facts);
    if (stage === "coreTransportReady") localBackendReady = true;
    if (stage === "rendererReady") rendererReady = true;
    if (!completed && localBackendReady && rendererReady) {
      completed = true;
      await safePublish("startupCompleted", "renderer", {});
      onComplete();
    }
  }

  async function completeDegraded() {
    if (completed) return false;
    completed = true;
    await safePublish("startupCompleted", "renderer", {});
    onComplete();
    return true;
  }

  return {
    get completed() {
      return completed;
    },
    completeDegraded,
    publish,
  };
}

function createEvent({
  startupSessionId,
  processInstanceId,
  sequence,
  monotonicMs,
  stage,
  component,
  facts,
}) {
  if (!ALLOWED_STAGES.has(stage)) throw new Error("startup stage is invalid");
  const normalizedComponent = COMPONENTS.get(component);
  if (!normalizedComponent) throw new Error("startup component is invalid");
  const entries = Object.entries(facts);
  if (entries.length > 8) throw new Error("startup facts are invalid");
  const normalizedFacts = {};
  for (const [key, rawValue] of entries) {
    const value = String(rawValue);
    if (
      !ALLOWED_FACTS.has(key)
      || value.length > 256
      || /[\u0000-\u001f\u007f]/u.test(value)
    ) {
      throw new Error("startup facts are invalid");
    }
    normalizedFacts[key] = value;
  }
  return {
    schemaVersion: 1,
    startupSessionId,
    processInstanceId,
    sequence,
    monotonicMs,
    stage,
    component: normalizedComponent,
    facts: normalizedFacts,
  };
}

async function connectNamedPipe(pipeName) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipeName);
    const onError = (error) => reject(error);
    socket.once("error", onError);
    socket.setTimeout(1_000, () =>
      socket.destroy(new Error("startup stage pipe timed out")),
    );
    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.off("error", onError);
      const readAck = createBoundedAckReader(socket);
      resolve({
        destroy: () => socket.destroy(),
        end: () => socket.end(),
        readAck,
        write: (value) =>
          new Promise((writeResolve, writeReject) => {
            socket.write(value, (error) =>
              error ? writeReject(error) : writeResolve(),
            );
          }),
      });
    });
  });
}

async function waitForTerminalAck(connection, event, timeoutMs) {
  if (typeof connection.readAck !== "function") {
    throw new Error("startup stage ACK transport is unavailable");
  }
  const rawAck = await withDeadline(
    Promise.resolve().then(() => connection.readAck()),
    timeoutMs,
    "startup stage ACK timed out",
  );
  const ack = parseTerminalAck(rawAck);
  if (
    ack.startupSessionId !== event.startupSessionId
    || ack.processInstanceId !== event.processInstanceId
    || ack.sequence !== event.sequence
  ) {
    throw new Error("startup stage ACK does not match the terminal event");
  }
}

function parseTerminalAck(rawAck) {
  if (
    typeof rawAck !== "string"
    && !Buffer.isBuffer(rawAck)
    && !(rawAck instanceof Uint8Array)
  ) {
    throw new Error("startup stage ACK is invalid");
  }
  const encoded = Buffer.from(rawAck);
  if (
    encoded.length < 2
    || encoded.length > MAX_STAGE_ACK_BYTES
    || encoded.at(-1) !== 0x0a
    || encoded.subarray(0, -1).includes(0x0a)
    || encoded.subarray(0, -1).includes(0x0d)
  ) {
    throw new Error("startup stage ACK is invalid");
  }
  let ack;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(
      encoded.subarray(0, -1),
    );
    ack = JSON.parse(json);
  } catch {
    throw new Error("startup stage ACK is invalid");
  }
  const expectedKeys = [
    "processInstanceId",
    "schemaVersion",
    "sequence",
    "stage",
    "startupSessionId",
    "status",
  ];
  if (
    ack === null
    || typeof ack !== "object"
    || Array.isArray(ack)
    || Object.keys(ack).sort().join("\0") !== expectedKeys.join("\0")
    || ack.schemaVersion !== 1
    || !validSessionId(ack.startupSessionId)
    || typeof ack.processInstanceId !== "string"
    || ack.processInstanceId.length < 1
    || ack.processInstanceId.length > 64
    || !Number.isSafeInteger(ack.sequence)
    || ack.sequence < 1
    || ack.stage !== "startupCompleted"
    || ack.status !== "accepted"
  ) {
    throw new Error("startup stage ACK is invalid");
  }
  return ack;
}

function createBoundedAckReader(socket) {
  let buffered = Buffer.alloc(0);
  let completed = null;
  let delivered = false;
  let failure = null;
  let waiter = null;

  const fail = (error) => {
    if (failure || completed) return;
    failure = error;
    waiter?.reject(error);
    waiter = null;
  };
  socket.on("data", (chunk) => {
    if (failure || completed || delivered) {
      socket.destroy(new Error("startup stage ACK sent unexpected trailing bytes"));
      return;
    }
    buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
    if (buffered.length > MAX_STAGE_ACK_BYTES) {
      fail(new Error("startup stage ACK is too large"));
      socket.destroy();
      return;
    }
    const newline = buffered.indexOf(0x0a);
    if (newline < 0) return;
    if (newline + 1 !== buffered.length) {
      fail(new Error("startup stage ACK has trailing bytes"));
      socket.destroy();
      return;
    }
    const line = buffered;
    buffered = Buffer.alloc(0);
    if (waiter) {
      const pending = waiter;
      waiter = null;
      delivered = true;
      pending.resolve(line);
    } else {
      completed = line;
    }
  });
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("startup stage ACK pipe closed")));

  return () => {
    if (completed) {
      const value = completed;
      completed = null;
      delivered = true;
      return Promise.resolve(value);
    }
    if (failure) return Promise.reject(failure);
    if (waiter) {
      return Promise.reject(new Error("startup stage ACK read is already pending"));
    }
    return new Promise((resolve, reject) => {
      waiter = { reject, resolve };
    });
  };
}

async function withDeadline(promise, timeoutMs, message) {
  const boundedTimeout =
    Number.isSafeInteger(timeoutMs) && timeoutMs >= 1
      ? timeoutMs
      : STARTUP_STAGE_ACK_TIMEOUT_MS;
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), boundedTimeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function validSessionId(value) {
  return (
    typeof value === "string"
    && value.length >= 16
    && value.length <= 64
    && /^[A-Za-z0-9._-]+$/u.test(value)
  );
}

function boundedInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
