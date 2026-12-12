import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import {
  aggregateProjectTestResults,
  normalizeSuiteResult,
  validateEvidenceContext,
} from "./result.mjs";

function resourceConflict(left, right) {
  const rightResources = new Map(right.sharedResources.map(({ id, access }) => [id, access]));
  return left.sharedResources.some(({ id, access }) => {
    const otherAccess = rightResources.get(id);
    return otherAccess && (access === "exclusive" || otherAccess === "exclusive");
  });
}

export function buildExecutionWaves(suites) {
  const waves = [];
  for (const suite of suites) {
    const wave = waves.find((candidate) => candidate.every((other) => !resourceConflict(suite, other)));
    if (wave) wave.push(suite);
    else waves.push([suite]);
  }
  return waves.map((wave) => Object.freeze([...wave]));
}

const TERMINATION_GRACE_MS = 250;
const CAPABILITY_PROBE_TIMEOUT_MS = 1000;
const SUITE_HEARTBEAT_INTERVAL_MS = 30000;
export const MAX_SUITE_CONCURRENCY = 2;
const KNOWN_CAPABILITIES = new Set(["loopback-listener"]);

function signalProcessTree(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

export function terminateWindowsProcessTree(child, { spawnImpl = spawn } = {}) {
  if (!child.pid) return;
  let fallbackUsed = false;
  const fallback = () => {
    if (fallbackUsed) return;
    fallbackUsed = true;
    child.kill("SIGKILL");
  };
  let killer;
  try {
    killer = spawnImpl(
      "taskkill.exe",
      ["/PID", String(child.pid), "/T", "/F"],
      { shell: false, stdio: "ignore", windowsHide: true },
    );
  } catch {
    fallback();
    return;
  }
  killer.once("error", fallback);
  killer.once("close", (exitCode) => {
    if (exitCode !== 0) fallback();
  });
}

export function resolveProcessInvocation(command, args, {
  platform = process.platform,
  commandInterpreter = process.env.ComSpec ?? "cmd.exe",
} = {}) {
  return platform === "win32" && command === "pnpm"
    ? { command: commandInterpreter, args: ["/d", "/s", "/c", command, ...args] }
    : { command, args };
}

function processExecution(command, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let hardKillTimer = null;
    const invocation = resolveProcessInvocation(command, args);
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32") {
        terminateWindowsProcessTree(child);
      } else {
        signalProcessTree(child, "SIGTERM");
        hardKillTimer = setTimeout(() => signalProcessTree(child, "SIGKILL"), TERMINATION_GRACE_MS);
      }
    }, timeoutMs);
    const clearTimers = () => {
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
    };
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve({
        exitCode: null,
        signal: null,
        timedOut,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        error: true,
        errorKind: error.code === "ENOENT" ? "environment" : "runner",
        reason: error.code === "ENOENT" ? "command-not-found" : "spawn-error",
      });
    });
    child.on("close", (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve({ exitCode, signal, timedOut, stdout, stderr, durationMs: Date.now() - startedAt });
    });
  });
}

export async function defaultToolResolver(tool, { platform = process.platform } = {}) {
  const searchPath = process.env.PATH ?? "";
  const extensions = platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      try {
        await access(path.join(directory, `${tool}${extension}`), fsConstants.X_OK);
        return true;
      } catch {
        // Continue probing without exposing search paths in evidence.
        continue;
      }
    }
  }
  return false;
}

export function defaultCapabilityResolver(capability, {
  createServerImpl = createServer,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  timeoutMs = CAPABILITY_PROBE_TIMEOUT_MS,
} = {}) {
  if (!KNOWN_CAPABILITIES.has(capability)) {
    throw new Error(`unknown project test capability ${capability}`);
  }
  return new Promise((resolve) => {
    const server = createServerImpl();
    const controller = new AbortController();
    let settled = false;
    const onError = () => finish(false);
    const timer = setTimeoutImpl(() => finish(false), timeoutMs);

    function finish(available) {
      if (settled) return;
      settled = true;
      clearTimeoutImpl(timer);
      server.removeListener("error", onError);
      if (!available) controller.abort();
      if (server.listening) {
        try {
          server.close(() => resolve(available));
        } catch {
          resolve(available);
        }
      } else {
        resolve(available);
      }
    }

    server.once("error", onError);
    try {
      server.listen({
        host: "127.0.0.1",
        port: 0,
        exclusive: true,
        signal: controller.signal,
      }, () => finish(true));
    } catch {
      finish(false);
    }
  });
}

export async function defaultExecutor({ suite, invocation, repoRoot, logRef }) {
  let execution;
  try {
    const cwd = path.resolve(repoRoot, invocation.cwd);
    execution = await processExecution(
      invocation.command,
      invocation.args,
      { cwd, timeoutMs: suite.resultPolicy.timeoutMs },
    );
  } catch {
    execution = {
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      durationMs: 0,
      error: true,
      errorKind: "runner",
      reason: "runner-error",
    };
  }
  const absoluteLog = path.resolve(repoRoot, logRef);
  await mkdir(path.dirname(absoluteLog), { recursive: true });
  try {
    await writeFile(
      absoluteLog,
      `${execution.stdout ?? ""}${execution.stderr ?? ""}`,
      { encoding: "utf8", flag: "wx" },
    );
  } catch (error) {
    return {
      ...execution,
      error: true,
      errorKind: "runner",
      reason: error.code === "EEXIST" ? "evidence-log-exists" : "evidence-log-write-error",
      logRef,
    };
  }
  return { ...execution, logRef };
}

function selectedSuites(plan, catalog) {
  const selected = plan.suites ?? plan.selectedSuites;
  if (!Array.isArray(selected) || selected.length === 0) {
    throw new Error("selector plan must contain at least one suite");
  }
  return selected.map((item) => {
    const id = typeof item === "string" ? item : item.id;
    const suite = catalog?.suitesById?.get(id) ?? catalog?.suites?.find(({ id: candidate }) => candidate === id);
    if (suite && typeof item !== "string") return { ...suite, ...item, entry: item.command };
    if (suite) return suite;
    if (typeof item !== "string" && item.command) return { ...item, entry: item.command };
    if (!suite) throw new Error(`selector plan references unknown suite ${id}`);
    return suite;
  });
}

async function qualificationResult(suite, context, toolResolver, capabilityResolver) {
  const target = `${context.platform}-${context.architecture}`;
  if (!suite.qualification.targets.includes(target)) {
    return { status: "not-qualified", reason: "unsupported-target" };
  }
  if (!suite.qualification.features.every((feature) => context.features.includes(feature))) {
    return { status: "not-qualified", reason: "missing-feature" };
  }
  if (suite.qualification.external.length > 0) {
    return { status: "not-qualified", reason: "external-dependency-not-qualified" };
  }
  for (const tool of suite.qualification.tools) {
    if (!await toolResolver(tool, { platform: context.platform })) {
      return { status: "blocked-environment", reason: "required-tool-unavailable" };
    }
  }
  for (const capability of suite.qualification.capabilities) {
    if (!KNOWN_CAPABILITIES.has(capability)) {
      return { status: "failed-test", reason: "unknown-capability" };
    }
    if (!await capabilityResolver(capability)) {
      return { status: "blocked-environment", reason: "required-capability-unavailable" };
    }
  }
  return null;
}

function logRefFor(suite, attempt, context) {
  const snapshotKey = context.snapshot.head.slice(0, 12);
  const catalogKey = `${context.catalog.revision}-${context.catalog.digest.slice(0, 12)}`;
  return `target/test-results/${snapshotKey}/${catalogKey}/${suite.id}-attempt-${attempt}.log`;
}

async function executeSuite({ suite, catalog, context, repoRoot, executor, toolResolver, capabilityResolver }) {
  const invocation = {
    command: suite.entry.command,
    args: [...suite.entry.args],
    cwd: suite.entry.cwd,
  };
  const attempt = context.attempt ?? 1;
  const logRef = logRefFor(suite, attempt, context);
  let qualification;
  try {
    qualification = await qualificationResult(suite, context, toolResolver, capabilityResolver);
  } catch {
    qualification = { status: "failed-test", reason: "qualification-preflight-error" };
  }
  let execution;
  if (qualification) {
    execution = {
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: 0,
      classification: qualification,
      logRef: null,
    };
  } else {
    try {
      execution = await executor({ suite, invocation, repoRoot, logRef, attempt, context });
    } catch {
      execution = {
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: 0,
        error: true,
        errorKind: "runner",
        reason: "executor-threw",
        logRef,
      };
    }
  }
  return normalizeSuiteResult({ suite, execution, context: {
    ...context,
    catalog: {
      revision: catalog?.revision ?? context.catalog.revision,
      digest: context.catalog.digest,
    },
  }, invocation: execution.invocation ?? invocation, attempt });
}

function emitProgress(onProgress, event) {
  onProgress(Object.freeze(event));
}

async function executeSuiteWithProgress(options, {
  onProgress,
  setIntervalImpl,
  clearIntervalImpl,
  heartbeatIntervalMs,
}) {
  const { suite } = options;
  emitProgress(onProgress, { phase: "start", suiteId: suite.id });
  const heartbeat = setIntervalImpl(
    () => emitProgress(onProgress, { phase: "heartbeat", suiteId: suite.id }),
    heartbeatIntervalMs,
  );
  try {
    const result = await executeSuite(options);
    emitProgress(onProgress, {
      phase: "finish",
      suiteId: suite.id,
      status: result.classification.status,
    });
    return result;
  } finally {
    clearIntervalImpl(heartbeat);
  }
}

async function executeWave(wave, execute) {
  const results = new Array(wave.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < wave.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await execute(wave[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(MAX_SUITE_CONCURRENCY, wave.length) }, () => worker()),
  );
  return results;
}

export async function runProjectTestPlan(plan, {
  catalog,
  context,
  repoRoot,
  executor = defaultExecutor,
  toolResolver = defaultToolResolver,
  capabilityResolver = defaultCapabilityResolver,
  onProgress = () => {},
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  heartbeatIntervalMs = SUITE_HEARTBEAT_INTERVAL_MS,
} = {}) {
  validateEvidenceContext(context);
  const suites = selectedSuites(plan, catalog);
  const capabilityProbes = new Map();
  const cachedCapabilityResolver = (capability) => {
    if (!capabilityProbes.has(capability)) {
      capabilityProbes.set(
        capability,
        Promise.resolve().then(() => capabilityResolver(capability, {
          platform: context.platform,
          architecture: context.architecture,
        })),
      );
    }
    return capabilityProbes.get(capability);
  };
  const resultsById = new Map();
  for (const wave of buildExecutionWaves(suites)) {
    const waveResults = await executeWave(wave, (suite) => executeSuiteWithProgress({
      suite,
      catalog,
      context,
      repoRoot,
      executor,
      toolResolver,
      capabilityResolver: cachedCapabilityResolver,
    }, {
      onProgress,
      setIntervalImpl,
      clearIntervalImpl,
      heartbeatIntervalMs,
    }));
    for (const result of waveResults) resultsById.set(result.suiteId, result);
  }
  const results = suites.map(({ id }) => resultsById.get(id));
  const aggregate = aggregateProjectTestResults(results);
  return Object.freeze({
    ...aggregate,
    ledger: Object.freeze({
      schemaVersion: 1,
      profile: plan.profile,
      snapshot: Object.freeze({ ...context.snapshot }),
      catalog: Object.freeze({ ...context.catalog }),
      platform: context.platform,
      architecture: context.architecture,
      features: Object.freeze([...context.features]),
      results: aggregate.results,
    }),
  });
}
