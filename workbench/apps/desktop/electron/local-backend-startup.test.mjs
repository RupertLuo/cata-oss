import assert from "node:assert/strict";
import test from "node:test";

import { createLocalBackendStartup } from "./local-backend-startup.mjs";
import { createStartupPipeline } from "./startup-pipeline.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function harness(overrides = {}) {
  const events = [];
  const starts = [];
  const confirmations = [];
  const recoveredErrors = [];
  const readiness = [];
  const bootstrap = { serviceInstanceId: "service-1" };
  let installFailure = null;
  let quits = 0;
  let clears = 0;
  const pipeline = createStartupPipeline({
    onEvent: (event) => events.push(event),
  });
  const startup = createLocalBackendStartup({
    start: async (options) => {
      starts.push(options);
      return bootstrap;
    },
    confirmRecovery: async (domain) => {
      confirmations.push(domain);
      return { status: "confirmed" };
    },
    requestQuit: () => {
      quits += 1;
    },
    pipeline,
    recoverInitialFailure: async (error) => {
      recoveredErrors.push(error);
      return { status: "failed" };
    },
    currentBootstrap: () => bootstrap,
    getReadiness: () => ({
      backendStartRequested: () => readiness.push("requested"),
      backendReady: () => readiness.push("ready"),
      backendFailed: (error) => readiness.push(error),
    }),
    getInstallRecoveryFailure: () => installFailure,
    clearInstallRecoveryFailure: () => {
      installFailure = null;
      clears += 1;
    },
    ...overrides,
  });
  return {
    ...startup,
    pipeline,
    events,
    starts,
    confirmations,
    recoveredErrors,
    readiness,
    bootstrap,
    quits: () => quits,
    clears: () => clears,
    installFailure: () => installFailure,
    setInstallFailure: (error) => {
      installFailure = error;
    },
    loadWindow: (run = () => undefined) =>
      pipeline.runStep({
        id: "main-window-load",
        phase: "windowBringup",
        run,
      }),
  };
}

test("waits for window load and coalesces concurrent first starts within the startup budget", async () => {
  const windowLoad = deferred();
  const backendStart = deferred();
  const enteredStart = deferred();
  let attempts = 0;
  const subject = harness({
    start: () => {
      attempts += 1;
      enteredStart.resolve();
      return backendStart.promise;
    },
  });
  const loading = subject.loadWindow(() => windowLoad.promise);
  const first = subject.startForRenderer();
  const second = subject.startForRenderer();
  await Promise.resolve();
  assert.equal(attempts, 0);
  assert.deepEqual(subject.readiness, ["requested", "requested"]);
  windowLoad.resolve();
  await loading;
  await enteredStart.promise;
  assert.equal(attempts, 1);
  backendStart.resolve(subject.bootstrap);
  assert.deepEqual(await Promise.all([first, second]), [
    subject.bootstrap,
    subject.bootstrap,
  ]);
  assert.deepEqual(subject.readiness, [
    "requested",
    "requested",
    "ready",
    "ready",
  ]);
  assert.equal(subject.pipeline.completed("local-backend-ready"), true);
  assert.deepEqual(
    subject.events.find(
      ({ id, type }) => id === "local-backend-ready" && type === "started",
    ),
    {
      type: "started",
      id: "local-backend-ready",
      phase: "backendBringup",
      critical: true,
      timeoutMs: 540_000,
    },
  );
});

test("a start after backend readiness bypasses the one-time pipeline step", async () => {
  const subject = harness();
  await subject.loadWindow();
  await subject.startForRenderer();
  assert.equal(await subject.startForRenderer(), subject.bootstrap);
  assert.equal(subject.starts.length, 2);
  assert.equal(
    subject.events.filter(
      ({ id, type }) => id === "local-backend-ready" && type === "started",
    ).length,
    1,
  );
});

test("native recovery confirmation permits exactly one approved attempt", async () => {
  const failure = Object.assign(new Error("local store blocked"), {
    localStoreRecoveryDomain: "account",
  });
  const confirmation = deferred();
  const enteredConfirmation = deferred();
  const attempts = [];
  const subject = harness({
    start: async (options) => {
      attempts.push(options);
      if (!options) throw failure;
      return "recovered";
    },
    confirmRecovery: (domain) => {
      assert.equal(domain, "account");
      enteredConfirmation.resolve();
      return confirmation.promise;
    },
  });
  const pending = subject.startWithDataRecovery();
  await enteredConfirmation.promise;
  assert.deepEqual(attempts, [undefined]);
  confirmation.resolve({ status: "confirmed" });
  assert.equal(await pending, "recovered");
  assert.deepEqual(attempts, [
    undefined,
    { localStoreRecoveryApproval: "account" },
  ]);
  assert.equal(subject.quits(), 0);
});

test("an approved attempt failure propagates unchanged without another confirmation", async () => {
  const failure = Object.assign(new Error("still blocked"), {
    localStoreRecoveryDomain: "account",
  });
  let attempts = 0;
  const subject = harness({
    start: async () => {
      attempts += 1;
      throw failure;
    },
  });
  await assert.rejects(
    subject.startWithDataRecovery(),
    (error) => error === failure,
  );
  assert.equal(attempts, 2);
  assert.deepEqual(subject.confirmations, ["account"]);
});

test("cancelled native recovery requests quit without automatic recovery or renderer failure", async () => {
  const failure = Object.assign(new Error("local store blocked"), {
    localStoreRecoveryDomain: "account",
  });
  let attempts = 0;
  const subject = harness({
    start: async () => {
      attempts += 1;
      throw failure;
    },
    confirmRecovery: async () => ({ status: "cancelled" }),
  });
  await subject.loadWindow();
  await assert.rejects(subject.startForRenderer(), {
    code: "startup_cancelled",
  });
  assert.equal(subject.quits(), 1);
  assert.equal(attempts, 1);
  assert.deepEqual(subject.recoveredErrors, []);
  assert.deepEqual(subject.readiness, ["requested"]);
});

test("ordinary start failures preserve identity without asking for data recovery", async () => {
  const failure = new Error("spawn failed");
  const subject = harness({
    start: async () => {
      throw failure;
    },
  });
  await assert.rejects(
    subject.startWithDataRecovery(),
    (error) => error === failure,
  );
  assert.deepEqual(subject.confirmations, []);
  assert.equal(subject.quits(), 0);
});

test("successful initial failure recovery returns the current bootstrap", async () => {
  const failure = new Error("spawn failed");
  const recoveredBootstrap = { serviceInstanceId: "service-recovered" };
  const subject = harness({
    start: async () => {
      throw failure;
    },
    recoverInitialFailure: async (error) => {
      assert.equal(error, failure);
      return { status: "recovered" };
    },
    currentBootstrap: () => recoveredBootstrap,
  });
  await subject.loadWindow();
  assert.equal(await subject.startForRenderer(), recoveredBootstrap);
  assert.deepEqual(subject.readiness, ["requested", "ready"]);
  assert.equal(subject.pipeline.completed("local-backend-ready"), true);
});

test("exhausted initial failure recovery reports the original failure", async () => {
  const failure = new Error("spawn failed");
  const subject = harness({
    start: async () => {
      throw failure;
    },
  });
  await subject.loadWindow();
  await assert.rejects(
    subject.startForRenderer(),
    (error) => error === failure,
  );
  assert.deepEqual(subject.recoveredErrors, [failure]);
  assert.deepEqual(subject.readiness, ["requested", failure]);
  assert.equal(subject.pipeline.failed(), true);
});

test("a rejected recovery operation reports its own error", async () => {
  const recoveryFailure = new Error("recovery failed");
  const subject = harness({
    start: async () => {
      throw new Error("spawn failed");
    },
    recoverInitialFailure: async () => {
      throw recoveryFailure;
    },
  });
  await subject.loadWindow();
  await assert.rejects(
    subject.startForRenderer(),
    (error) => error === recoveryFailure,
  );
  assert.deepEqual(subject.readiness, ["requested", recoveryFailure]);
});

test("an install recovery retry clears its failure only after backend startup succeeds", async () => {
  const retry = deferred();
  const enteredStart = deferred();
  const subject = harness({
    start: () => {
      enteredStart.resolve();
      return retry.promise;
    },
  });
  const installFailure = new Error("install recovery incomplete");
  subject.setInstallFailure(installFailure);
  const pending = subject.startForRenderer();
  await enteredStart.promise;
  assert.equal(subject.installFailure(), installFailure);
  assert.equal(subject.clears(), 0);
  retry.resolve(subject.bootstrap);
  assert.equal(await pending, subject.bootstrap);
  assert.equal(subject.installFailure(), null);
  assert.equal(subject.clears(), 1);
  assert.deepEqual(subject.readiness, ["requested", "ready"]);
  assert.deepEqual(subject.events, []);
});

test("an install recovery retry failure keeps both errors and remains retryable", async () => {
  const installFailure = new Error("install recovery incomplete");
  const startupFailure = new Error("retry failed");
  let attempts = 0;
  const subject = harness({
    start: async () => {
      attempts += 1;
      if (attempts === 1) throw startupFailure;
      return "ready";
    },
  });
  subject.setInstallFailure(installFailure);
  await assert.rejects(subject.startForRenderer(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [installFailure, startupFailure]);
    assert.equal(
      error.message,
      "Desktop update recovery is incomplete; Local Backend startup must be retried.",
    );
    return true;
  });
  assert.equal(subject.installFailure(), installFailure);
  assert.equal(subject.clears(), 0);
  assert.deepEqual(subject.readiness, ["requested", startupFailure]);
  assert.deepEqual(subject.recoveredErrors, []);
  assert.equal(await subject.startForRenderer(), "ready");
  assert.equal(subject.installFailure(), null);
});

test("startup_cancelled bypasses install failure aggregation and renderer failure", async () => {
  const cancelled = Object.assign(new Error("cancelled"), {
    code: "startup_cancelled",
  });
  const subject = harness({
    start: async () => {
      throw cancelled;
    },
  });
  const installFailure = new Error("install recovery incomplete");
  subject.setInstallFailure(installFailure);
  await assert.rejects(
    subject.startForRenderer(),
    (error) => error === cancelled,
  );
  assert.equal(subject.installFailure(), installFailure);
  assert.equal(subject.clears(), 0);
  assert.deepEqual(subject.readiness, ["requested"]);
});
