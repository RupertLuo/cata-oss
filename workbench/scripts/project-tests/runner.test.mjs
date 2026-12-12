import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import {
  buildExecutionWaves,
  defaultCapabilityResolver,
  defaultExecutor,
  MAX_SUITE_CONCURRENCY,
  resolveProcessInvocation,
  runProjectTestPlan,
  terminateWindowsProcessTree,
} from "./runner.mjs";

test("routes pnpm through the Windows command interpreter without changing other tools", () => {
  assert.deepEqual(
    resolveProcessInvocation("pnpm", ["exec", "vitest"], {
      platform: "win32",
      commandInterpreter: "C:\\Windows\\System32\\cmd.exe",
    }),
    {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "pnpm", "exec", "vitest"],
    },
  );
  assert.deepEqual(
    resolveProcessInvocation("cargo", ["test"], { platform: "win32" }),
    { command: "cargo", args: ["test"] },
  );
  assert.deepEqual(
    resolveProcessInvocation("pnpm", ["test"], { platform: "darwin" }),
    { command: "pnpm", args: ["test"] },
  );
});

const context = {
  snapshot: { head: "925e4f3", dirty: false, fingerprint: "d".repeat(64) },
  catalog: { revision: "006-b-v1", digest: "b".repeat(64) },
  platform: "darwin",
  architecture: "arm64",
  features: ["default"],
};

function suite(id, resources = [], overrides = {}) {
  return {
    id,
    owner: "test-infrastructure",
    module: "synthetic",
    adapter: "node-test",
    command: { command: "node", args: ["--test"], cwd: "." },
    sharedResources: resources,
    qualification: {
      targets: ["darwin-arm64", "win32-x64"],
      features: ["default"],
      tools: ["node"],
      capabilities: [],
      external: [],
    },
    resultPolicy: { failureStatus: "failed-test", timeoutMs: 5000, retry: 0, allowSkip: false },
    ...overrides,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

test("partitions exclusive conflicts while allowing shared readers together", () => {
  const exclusive = { id: "cargo-target", access: "exclusive" };
  const shared = { id: "fixture", access: "shared" };
  const waves = buildExecutionWaves([
    suite("rust-a", [exclusive]),
    suite("rust-b", [exclusive]),
    suite("reader-a", [shared]),
    suite("reader-b", [shared]),
  ]);
  assert.deepEqual(waves.map((wave) => wave.map(({ id }) => id)), [
    ["rust-a", "reader-a", "reader-b"],
    ["rust-b"],
  ]);
});

test("caps independent suite concurrency and continues later waves after failure", async () => {
  const calls = [];
  let active = 0;
  let maximumActive = 0;
  const started = new Map([
    ["first", deferred()],
    ["independent-a", deferred()],
    ["independent-b", deferred()],
    ["second", deferred()],
  ]);
  const completions = new Map([
    ["first", deferred()],
    ["independent-a", deferred()],
    ["independent-b", deferred()],
    ["second", deferred()],
  ]);
  const executor = async ({ suite: selected, logRef }) => {
    calls.push(`start:${selected.id}`);
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    started.get(selected.id).resolve();
    await completions.get(selected.id).promise;
    active -= 1;
    calls.push(`end:${selected.id}`);
    const failed = selected.id === "first";
    return {
      exitCode: failed ? 1 : 0,
      signal: null,
      durationMs: 5,
      counts: { collected: 1, passed: failed ? 0 : 1, failed: failed ? 1 : 0, skipped: 0 },
      logRef,
    };
  };
  const exclusive = { id: "writer", access: "exclusive" };
  const aggregatePromise = runProjectTestPlan({
    profile: "module",
    suites: [
      suite("first", [exclusive]),
      suite("second", [exclusive]),
      suite("independent-a"),
      suite("independent-b"),
    ],
  }, { context, repoRoot: process.cwd(), executor, toolResolver: async () => true });

  await Promise.all([started.get("first").promise, started.get("independent-a").promise]);
  assert.equal(maximumActive, MAX_SUITE_CONCURRENCY);
  assert.equal(calls.includes("start:independent-b"), false);
  completions.get("independent-a").resolve();
  await started.get("independent-b").promise;
  assert.equal(maximumActive, MAX_SUITE_CONCURRENCY);
  assert.equal(calls.includes("start:second"), false);
  completions.get("first").resolve();
  completions.get("independent-b").resolve();
  await started.get("second").promise;
  completions.get("second").resolve();
  const aggregate = await aggregatePromise;

  assert.ok(calls.indexOf("start:independent-b") < calls.indexOf("end:first"));
  assert.ok(calls.indexOf("start:second") > calls.indexOf("end:first"));
  assert.deepEqual(
    aggregate.results.map(({ suiteId }) => suiteId),
    ["first", "second", "independent-a", "independent-b"],
  );
  assert.equal(aggregate.exitCode, 1);
  assert.equal(aggregate.results[0].classification.status, "failed-test");
  assert.equal(aggregate.results[1].classification.status, "passed");
  assert.equal(aggregate.ledger.results.length, 4);
});

test("emits injectable suite start, heartbeat, and finish progress without raw output", async () => {
  const events = [];
  const execution = deferred();
  let heartbeat;
  const intervalToken = Symbol("heartbeat");
  const cleared = [];
  const aggregatePromise = runProjectTestPlan({
    profile: "quick",
    suites: [suite("progress-suite")],
  }, {
    context,
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    executor: async ({ logRef }) => {
      await execution.promise;
      return {
        exitCode: 0,
        signal: null,
        stdout: "private raw stdout",
        stderr: "private raw stderr",
        durationMs: 1,
        counts: { collected: 1, passed: 1, failed: 0, skipped: 0 },
        logRef,
      };
    },
    onProgress: (event) => events.push(event),
    setIntervalImpl(callback, intervalMs) {
      assert.equal(intervalMs, 30000);
      heartbeat = callback;
      return intervalToken;
    },
    clearIntervalImpl: (token) => cleared.push(token),
  });

  while (!heartbeat) await Promise.resolve();
  heartbeat();
  execution.resolve();
  await aggregatePromise;

  assert.deepEqual(events, [
    { phase: "start", suiteId: "progress-suite" },
    { phase: "heartbeat", suiteId: "progress-suite" },
    { phase: "finish", suiteId: "progress-suite", status: "passed" },
  ]);
  assert.deepEqual(cleared, [intervalToken]);
  assert.equal(JSON.stringify(events).includes("private raw"), false);
});

test("CLI writes only safe suite progress fields to stderr", async () => {
  let stderr = "";
  let stdout = "";
  const snapshot = context.snapshot;
  const catalog = { revision: context.catalog.revision, suites: [] };
  const exitCode = await main([
    "--profile", "quick", "--suite", "progress-suite", "--execute", "--attempt", "1",
  ], {
    repositoryRoot: process.cwd(),
    output: { write(value) { stdout += value; } },
    errorOutput: { write(value) { stderr += value; } },
    loadCatalog: async () => catalog,
    readSourceSnapshot: async () => snapshot,
    selectSuites: () => ({ profile: "quick", suites: [{ id: "progress-suite" }] }),
    runProjectTestPlan: async (_plan, { onProgress }) => {
      onProgress({ phase: "start", suiteId: "progress-suite", stdout: "private stdout" });
      onProgress({ phase: "heartbeat", suiteId: "progress-suite", stderr: "private stderr" });
      onProgress({ phase: "finish", suiteId: "progress-suite", status: "passed", logRef: "secret" });
      return {
        status: "passed",
        exitCode: 0,
        countsByStatus: { passed: 1 },
        ledger: { results: [] },
      };
    },
    writeLedger: async () => {},
  });

  assert.equal(exitCode, 0);
  assert.match(stdout, /"status": "passed"/u);
  assert.deepEqual(stderr.trim().split("\n"), [
    'project source test progress: {"phase":"start","suiteId":"progress-suite"}',
    'project source test progress: {"phase":"heartbeat","suiteId":"progress-suite"}',
    'project source test progress: {"phase":"finish","suiteId":"progress-suite","status":"passed"}',
  ]);
  assert.doesNotMatch(stderr, /private|secret/u);
});

test("executor exceptions become failed-test results and do not stop other suites", async () => {
  const aggregate = await runProjectTestPlan({
    profile: "affected",
    suites: [suite("broken"), suite("healthy")],
  }, {
    context,
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    executor: async ({ suite: selected, logRef }) => {
      if (selected.id === "broken") throw new Error("synthetic executor defect");
      return {
        exitCode: 0,
        signal: null,
        durationMs: 1,
        counts: { collected: 1, passed: 1, failed: 0, skipped: 0 },
        logRef,
      };
    },
  });
  assert.deepEqual(aggregate.results.map(({ classification }) => classification.status), [
    "failed-test",
    "passed",
  ]);
  assert.equal(aggregate.results[0].classification.reason, "executor-threw");
});

test("executes the selector command exactly while catalog only supplies metadata", async () => {
  const catalogSuite = {
    ...suite("focused"),
    entry: { command: "node", args: ["--test"], cwd: ".", testPatterns: ["**/*.test.mjs"] },
  };
  let observedInvocation;
  const attemptContext = { ...context, attempt: 3 };
  let observedAttempt;
  let observedLogRef;
  const aggregate = await runProjectTestPlan({
    profile: "quick",
    suites: [{ ...suite("focused"), command: {
      command: "node",
      args: ["--test", "one/focused.test.mjs"],
      cwd: "apps/desktop",
    } }],
  }, {
    catalog: { revision: "006-b-v1", suites: [catalogSuite] },
    context: attemptContext,
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    executor: async ({ invocation, logRef, attempt }) => {
      observedInvocation = invocation;
      observedAttempt = attempt;
      observedLogRef = logRef;
      return {
        exitCode: 0,
        signal: null,
        durationMs: 1,
        counts: { collected: 1, passed: 1, failed: 0, skipped: 0 },
        logRef,
      };
    },
  });
  assert.deepEqual(observedInvocation, {
    command: "node",
    args: ["--test", "one/focused.test.mjs"],
    cwd: "apps/desktop",
  });
  assert.deepEqual(aggregate.results[0].invocation, observedInvocation);
  assert.equal(observedAttempt, 3);
  assert.equal(
    observedLogRef,
    "target/test-results/925e4f3/006-b-v1-bbbbbbbbbbbb/focused-attempt-3.log",
  );
  assert.equal(aggregate.results[0].attempt, 3);
  assert.equal(aggregate.results[0].architecture, "arm64");
  assert.equal(aggregate.ledger.architecture, "arm64");
  assert.equal(aggregate.ledger.snapshot.fingerprint, "d".repeat(64));
});

test("qualification is reported without invoking the executor", async () => {
  let called = false;
  const aggregate = await runProjectTestPlan({
    profile: "quick",
    suites: [suite("windows-only", [], {
      qualification: {
        targets: ["win32-x64"],
        features: ["default"],
        tools: ["node"],
        capabilities: [],
        external: [],
      },
    })],
  }, {
    context,
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    executor: async () => { called = true; },
  });
  assert.equal(called, false);
  assert.equal(aggregate.results[0].classification.status, "not-qualified");
  assert.equal(aggregate.results[0].logRef, null);
  assert.equal(aggregate.exitCode, 1);
});

test("runner preserves exact target skip qualification through normalization", async () => {
  const selected = suite("windows-node", [], {
    qualification: {
      targets: ["win32-x64"],
      features: ["default"],
      tools: ["node"],
      capabilities: [],
      external: [],
      targetSkips: [{ target: "win32-x64", testNames: ["POSIX-only case"] }],
    },
  });
  const aggregate = await runProjectTestPlan({ profile: "quick", suites: [selected] }, {
    context: { ...context, platform: "win32", architecture: "x64" },
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    executor: async ({ logRef }) => ({
      exitCode: 0,
      signal: null,
      durationMs: 1,
      stdout: [
        "ok 1 - POSIX-only case # SKIP",
        "# tests 1",
        "# pass 0",
        "# fail 0",
        "# skipped 1",
      ].join("\n"),
      logRef,
    }),
  });

  assert.equal(aggregate.status, "passed");
  assert.deepEqual(aggregate.results[0].classification, {
    status: "passed",
    reason: "all-target-qualified-tests-passed",
  });
});

test("raw evidence logs use exclusive creation and never overwrite an earlier attempt", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-project-test-evidence-"));
  const logRef = "target/test-results/925e4f3/006-b-v1-bbbbbbbbbbbb/evidence-conflict-attempt-1.log";
  const logPath = path.join(root, logRef);
  try {
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, "original failing evidence", "utf8");
    const selected = suite("evidence-conflict", [], {
      command: {
        command: "node",
        args: ["-e", "console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0')"],
        cwd: ".",
      },
    });
    const aggregate = await runProjectTestPlan({ profile: "quick", suites: [selected] }, {
      context,
      repoRoot: root,
      toolResolver: async () => true,
    });
    assert.equal(aggregate.results[0].classification.status, "failed-test");
    assert.equal(aggregate.results[0].classification.reason, "evidence-log-exists");
    assert.equal(await readFile(logPath, "utf8"), "original failing evidence");

    const nextCatalog = {
      ...context,
      catalog: { ...context.catalog, digest: "c".repeat(64) },
    };
    const nextCatalogAggregate = await runProjectTestPlan({ profile: "quick", suites: [selected] }, {
      context: nextCatalog,
      repoRoot: root,
      toolResolver: async () => true,
    });
    assert.equal(nextCatalogAggregate.results[0].classification.status, "passed");
    assert.equal(
      nextCatalogAggregate.results[0].logRef,
      "target/test-results/925e4f3/006-b-v1-cccccccccccc/evidence-conflict-attempt-1.log",
    );

    const nextSnapshot = {
      ...context,
      snapshot: {
        head: "abcdef1234567890abcdef1234567890abcdef12",
        dirty: false,
        fingerprint: "e".repeat(64),
      },
    };
    const nextAggregate = await runProjectTestPlan({ profile: "quick", suites: [selected] }, {
      context: nextSnapshot,
      repoRoot: root,
      toolResolver: async () => true,
    });
    assert.equal(nextAggregate.results[0].classification.status, "passed");
    assert.equal(
      nextAggregate.results[0].logRef,
      "target/test-results/abcdef123456/006-b-v1-bbbbbbbbbbbb/evidence-conflict-attempt-1.log",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("timeout hard-kills a process group before starting the next conflicting wave", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-project-test-timeout-"));
  const exclusive = { id: "synthetic-process-tree", access: "exclusive" };
  const events = [];
  const timedSuite = suite("ignores-term", [exclusive], {
    command: {
      command: "node",
      args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      cwd: ".",
    },
    resultPolicy: { failureStatus: "failed-test", timeoutMs: 40, retry: 0, allowSkip: false },
  });
  const followingSuite = suite("after-timeout", [exclusive], {
    command: {
      command: "node",
      args: ["-e", "console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0')"],
      cwd: ".",
    },
  });
  const executor = async (options) => {
    events.push(`start:${options.suite.id}`);
    const execution = await defaultExecutor(options);
    events.push(`close:${options.suite.id}`);
    return execution;
  };
  try {
    const aggregate = await runProjectTestPlan({
      profile: "module",
      suites: [timedSuite, followingSuite],
    }, {
      context,
      repoRoot: root,
      executor,
      toolResolver: async () => true,
    });
    assert.deepEqual(events, [
      "start:ignores-term",
      "close:ignores-term",
      "start:after-timeout",
      "close:after-timeout",
    ]);
    assert.deepEqual(aggregate.results[0].classification, { status: "failed-test", reason: "timeout" });
    assert.equal(aggregate.results[1].classification.status, "passed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing qualification tools block before execution without exposing search paths", async () => {
  let executed = false;
  const aggregate = await runProjectTestPlan({
    profile: "quick",
    suites: [suite("missing-tool", [], {
      qualification: {
        targets: ["darwin-arm64"],
        features: ["default"],
        tools: ["synthetic-missing-tool"],
        capabilities: [],
        external: [],
      },
    })],
  }, {
    context,
    repoRoot: process.cwd(),
    toolResolver: async (tool) => tool !== "synthetic-missing-tool",
    executor: async () => { executed = true; },
  });
  assert.equal(executed, false);
  assert.deepEqual(aggregate.results[0].classification, {
    status: "blocked-environment",
    reason: "required-tool-unavailable",
  });
  assert.equal(aggregate.results[0].logRef, null);
  assert.equal(JSON.stringify(aggregate).includes(process.env.PATH ?? ""), false);
});

test("default loopback probe closes a successful listener and clears its timer", async () => {
  const server = new EventEmitter();
  const timerToken = Symbol("probe-timer");
  const clearedTimers = [];
  let closeCalls = 0;
  let listenOptions;
  server.listening = false;
  server.listen = (options, callback) => {
    listenOptions = options;
    server.listening = true;
    callback();
  };
  server.close = (callback) => {
    closeCalls += 1;
    server.listening = false;
    callback();
  };

  const available = await defaultCapabilityResolver("loopback-listener", {
    createServerImpl: () => server,
    setTimeoutImpl: () => timerToken,
    clearTimeoutImpl: (timer) => clearedTimers.push(timer),
  });

  assert.equal(available, true);
  assert.deepEqual(
    { host: listenOptions.host, port: listenOptions.port, exclusive: listenOptions.exclusive },
    { host: "127.0.0.1", port: 0, exclusive: true },
  );
  assert.equal(listenOptions.signal.aborted, false);
  assert.equal(closeCalls, 1);
  assert.deepEqual(clearedTimers, [timerToken]);
  assert.equal(server.listenerCount("error"), 0);
});

test("default loopback probe handles listen errors and removes probe resources", async () => {
  const server = new EventEmitter();
  const timerToken = Symbol("probe-timer");
  const clearedTimers = [];
  let listenOptions;
  let closeCalls = 0;
  server.listening = false;
  server.listen = (options) => {
    listenOptions = options;
    server.emit("error", new Error("synthetic listen denial"));
  };
  server.close = () => { closeCalls += 1; };

  const available = await defaultCapabilityResolver("loopback-listener", {
    createServerImpl: () => server,
    setTimeoutImpl: () => timerToken,
    clearTimeoutImpl: (timer) => clearedTimers.push(timer),
  });

  assert.equal(available, false);
  assert.equal(listenOptions.signal.aborted, true);
  assert.equal(closeCalls, 0);
  assert.deepEqual(clearedTimers, [timerToken]);
  assert.equal(server.listenerCount("error"), 0);
});

test("default loopback probe times out with a bounded abort and listener close", async () => {
  const server = new EventEmitter();
  const timerToken = Symbol("probe-timer");
  const clearedTimers = [];
  let fireTimeout;
  let listenOptions;
  let closeCalls = 0;
  server.listening = false;
  server.listen = (options) => {
    listenOptions = options;
    server.listening = true;
  };
  server.close = (callback) => {
    closeCalls += 1;
    server.listening = false;
    callback();
  };

  const probe = defaultCapabilityResolver("loopback-listener", {
    createServerImpl: () => server,
    setTimeoutImpl: (callback, timeoutMs) => {
      assert.equal(timeoutMs, 25);
      fireTimeout = callback;
      return timerToken;
    },
    clearTimeoutImpl: (timer) => clearedTimers.push(timer),
    timeoutMs: 25,
  });
  fireTimeout();
  const available = await probe;

  assert.equal(available, false);
  assert.equal(listenOptions.signal.aborted, true);
  assert.equal(closeCalls, 1);
  assert.deepEqual(clearedTimers, [timerToken]);
  assert.equal(server.listenerCount("error"), 0);
});

test("a failed loopback probe blocks all dependent suites once without executing them", async () => {
  let probes = 0;
  let executions = 0;
  const loopbackQualification = {
    targets: ["darwin-arm64"],
    features: ["default"],
    tools: ["node"],
    capabilities: ["loopback-listener"],
    external: [],
  };
  const aggregate = await runProjectTestPlan({
    profile: "source-complete",
    suites: [
      suite("electron-contracts", [], { qualification: loopbackQualification }),
      suite("rust-core-service", [], { qualification: loopbackQualification }),
    ],
  }, {
    context,
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    capabilityResolver: async (capability) => {
      assert.equal(capability, "loopback-listener");
      probes += 1;
      return false;
    },
    executor: async () => { executions += 1; },
  });

  assert.equal(probes, 1);
  assert.equal(executions, 0);
  assert.deepEqual(
    aggregate.results.map(({ classification }) => classification),
    [
      { status: "blocked-environment", reason: "required-capability-unavailable" },
      { status: "blocked-environment", reason: "required-capability-unavailable" },
    ],
  );
  assert.deepEqual(aggregate.results.map(({ logRef }) => logRef), [null, null]);
});

test("a successful loopback probe is cached once and executes every dependent suite", async () => {
  let probes = 0;
  const executions = [];
  const loopbackQualification = {
    targets: ["darwin-arm64"],
    features: ["default"],
    tools: ["node"],
    capabilities: ["loopback-listener"],
    external: [],
  };
  const aggregate = await runProjectTestPlan({
    profile: "source-complete",
    suites: [
      suite("electron-contracts", [], { qualification: loopbackQualification }),
      suite("rust-core-service", [], { qualification: loopbackQualification }),
    ],
  }, {
    context,
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    capabilityResolver: async () => {
      probes += 1;
      return true;
    },
    executor: async ({ suite: selected, logRef }) => {
      executions.push(selected.id);
      return {
        exitCode: 0,
        signal: null,
        durationMs: 1,
        counts: { collected: 1, passed: 1, failed: 0, skipped: 0 },
        logRef,
      };
    },
  });

  assert.equal(probes, 1);
  assert.deepEqual(executions, ["electron-contracts", "rust-core-service"]);
  assert.deepEqual(
    aggregate.results.map(({ classification }) => classification.status),
    ["passed", "passed"],
  );
});

test("a rejected capability probe becomes failed-test without invoking the executor", async () => {
  let executions = 0;
  const aggregate = await runProjectTestPlan({
    profile: "quick",
    suites: [suite("probe-reject", [], {
      qualification: {
        targets: ["darwin-arm64"],
        features: ["default"],
        tools: ["node"],
        capabilities: ["loopback-listener"],
        external: [],
      },
    })],
  }, {
    context,
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    capabilityResolver: async () => { throw new Error("synthetic probe failure"); },
    executor: async () => { executions += 1; },
  });

  assert.equal(executions, 0);
  assert.deepEqual(aggregate.results[0].classification, {
    status: "failed-test",
    reason: "qualification-preflight-error",
  });
  assert.equal(aggregate.results[0].logRef, null);
});

test("unknown capabilities fail closed as test infrastructure without probing or execution", async () => {
  let probed = false;
  let executed = false;
  const aggregate = await runProjectTestPlan({
    profile: "quick",
    suites: [suite("unknown-capability", [], {
      qualification: {
        targets: ["darwin-arm64"],
        features: ["default"],
        tools: ["node"],
        capabilities: ["synthetic-unknown"],
        external: [],
      },
    })],
  }, {
    context,
    repoRoot: process.cwd(),
    toolResolver: async () => true,
    capabilityResolver: async () => { probed = true; },
    executor: async () => { executed = true; },
  });

  assert.equal(probed, false);
  assert.equal(executed, false);
  assert.deepEqual(aggregate.results[0].classification, {
    status: "failed-test",
    reason: "unknown-capability",
  });
  assert.equal(aggregate.results[0].logRef, null);
});

test("Windows timeout invokes taskkill for the full tree before any direct-child fallback", () => {
  const killer = new EventEmitter();
  const spawnCalls = [];
  const childSignals = [];
  const child = {
    pid: 4242,
    kill(signal) { childSignals.push(signal); },
  };
  terminateWindowsProcessTree(child, {
    spawnImpl(command, args, options) {
      spawnCalls.push({ command, args, options });
      return killer;
    },
  });
  assert.deepEqual(spawnCalls, [{
    command: "taskkill.exe",
    args: ["/PID", "4242", "/T", "/F"],
    options: { shell: false, stdio: "ignore", windowsHide: true },
  }]);
  assert.deepEqual(childSignals, []);

  killer.emit("close", 1);
  assert.deepEqual(childSignals, ["SIGKILL"]);
  killer.emit("error", new Error("late synthetic error"));
  assert.deepEqual(childSignals, ["SIGKILL"]);
});
