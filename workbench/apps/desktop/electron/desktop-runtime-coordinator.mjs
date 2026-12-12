import { spawn } from "node:child_process";
import { lstat, readFile, realpath, unlink, utimes } from "node:fs/promises";
import path from "node:path";

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";
import { createProcessTreeLauncher } from "./process-ownership/process-tree-owner.mjs";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_ACTIVE_BYTES = 1024 * 1024;
const INSTALLER_SHUTDOWN_TIMEOUT_MS = 5_000;
const LEASE_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const COMPONENTS = {
  "darwin-arm64": new Set(["funasr"]),
  "windows-x64": new Set(["funasr"]),
};
const SAFE_FAILURE = /^[a-z0-9_]{1,64}$/u;

export async function prepareDesktopRuntime({
  app,
  vendorRoot,
  userDataRoot,
  runtimeRoot: runtimeRootOverride = null,
  allowDevelopment = false,
  signal = null,
  onEvent = () => {},
  onFailure = null,
  processSupervisorExecutable = null,
  spawnImpl = spawn,
  killProcessImpl = process.kill,
  processTreeLauncher = null,
  createProcessTreeLauncherImpl = createProcessTreeLauncher,
  installerShutdownTimeoutMs = INSTALLER_SHUTDOWN_TIMEOUT_MS,
  platform: platformOverride = null,
  inheritedEnv = process.env,
}) {
  if (!app?.isPackaged && !allowDevelopment) return noRuntimePreparation();
  if (app?.isPackaged !== true && app?.isPackaged !== false) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime application mode is invalid.");
  }
  if (!path.isAbsolute(userDataRoot ?? "")) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime data root is invalid.");
  }
  const platform = platformOverride ?? electronPlatform();
  if (platform === "windows-x64"
    && (typeof processSupervisorExecutable !== "string"
      || !path.win32.isAbsolute(processSupervisorExecutable))) {
    throw runtimeIssue(
      "desktop_runtime_configuration_invalid",
      "Windows process supervisor path is invalid.",
    );
  }
  let runtimeRoot = runtimeRootOverride;
  if (runtimeRoot === null) {
    const home = app.getPath("home");
    if (!path.isAbsolute(home ?? "")) {
      throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime home is invalid.");
    }
    runtimeRoot = desktopRuntimeRoot(home, platform);
  } else if (!path.isAbsolute(runtimeRoot)) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime root is invalid.");
  }
  if (
    !app.isPackaged
    && !isContained(userDataRoot, runtimeRoot)
    && !isApprovedDevelopmentRuntimeRoot(app, runtimeRoot, platform)
  ) {
    throw runtimeIssue(
      "desktop_runtime_configuration_invalid",
      "Development Desktop Runtime root must stay inside the isolated data root.",
    );
  }
  const launch = await resolveInstallerLaunch(vendorRoot, platform, {
    allowDevelopment: !app.isPackaged && allowDevelopment,
  });
  const installerLauncher = processTreeLauncher ?? createProcessTreeLauncherImpl({
    platform,
    spawnProcess: spawnImpl,
    killProcess: killProcessImpl,
  });
  for (;;) {
    try {
      const resolution = await runAttempt({
        ...launch,
        runtimeRoot,
        platform,
        signal,
        onEvent,
        processSupervisorExecutable,
        processTreeLauncher: installerLauncher,
        installerShutdownTimeoutMs,
        inheritedEnv,
      });
      validateRuntimeResolutionLayout(resolution, runtimeRoot);
      return preparationResult(resolution, runtimeRoot);
    } catch (error) {
      if (signal?.aborted || error?.supportCode === "desktop_runtime_cancelled") throw error;
      if (error?.supportCode === "desktop_runtime_child_stop_failed") throw error;
      if (typeof onFailure !== "function") throw error;
      const action = await onFailure({ code: safeFailureCode(error), retryable: true });
      if (action === "retry") continue;
      if (action === "quit") {
        throw runtimeIssue("desktop_runtime_quit_requested", "Desktop Runtime preparation was cancelled.");
      }
      throw runtimeIssue("desktop_runtime_recovery_invalid", "Desktop Runtime recovery action is invalid.");
    }
  }
}

function runAttempt({
  localBackendExecutable,
  lockPath,
  runtimeRoot,
  platform,
  signal,
  onEvent,
  processSupervisorExecutable,
  processTreeLauncher,
  installerShutdownTimeoutMs,
  inheritedEnv,
}) {
  if (signal?.aborted) {
    return Promise.reject(runtimeIssue("desktop_runtime_cancelled", "Desktop Runtime preparation was cancelled."));
  }
  const args = [
    "install-desktop-runtime",
    "--platform", platform,
    "--lock", lockPath,
    "--runtime-root", runtimeRoot,
    "--json-lines",
  ];
  const env = { ...inheritedEnv };
  for (const name of [
    "CATALYST_OSS_ACCESS_KEY_ID",
    "CATALYST_OSS_ACCESS_KEY_SECRET",
    "CATALYST_RELEASE_TOKEN",
    "CATALYST_RUNTIME_LOCK",
    "CATALYST_SKILL_LOCK",
  ]) delete env[name];

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = processTreeLauncher.spawnOwnedProcess({
        supervisorExecutable: processSupervisorExecutable,
        targetExecutable: localBackendExecutable,
        targetArgs: args,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw runtimeIssue("desktop_runtime_child_start_failed", "Desktop Runtime installer could not start.", error);
    }
    let settled = false;
    let stderrBytes = 0;
    let pending = Buffer.alloc(0);
    let resolution = null;
    let failureCode = null;
    let terminal = false;
    let installerIssue = null;
    let reapPromise = null;
    let ownerReady = false;
    const deferredEvents = [];

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value);
    };
    const outputIssue = () => runtimeIssue(
      "desktop_runtime_output_invalid",
      "Desktop Runtime installer exceeded its output limit.",
    );
    const failOutput = () => {
      requestStop(outputIssue());
    };
    const deliverEvent = (safe) => {
      try {
        onEvent(safe);
      } catch (error) {
        // error-policy: best-effort Runtime progress rendering cannot replace installation outcome
        recordElectronBestEffortFailure("desktop-runtime.progress.render", error);
      }
    };
    const publish = (event) => {
      if (terminal) throw new Error("progress after terminal event");
      if (event.type === "completed") {
        terminal = true;
        resolution = event.resolution;
        return;
      }
      if (event.type === "failed") {
        terminal = true;
        failureCode = event.code;
        return;
      }
      const safe = event.type === "componentReady"
        ? { type: event.type, component: event.component }
        : event;
      if (!ownerReady) deferredEvents.push(safe);
      else deliverEvent(safe);
    };
    const parseLine = (bytes) => {
      if (bytes.length === 0) return;
      if (bytes.length > MAX_OUTPUT_BYTES) throw outputIssue();
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const event = validateProgressEvent(JSON.parse(raw.endsWith("\r") ? raw.slice(0, -1) : raw), platform);
      publish(event);
    };
    const consume = (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      pending = Buffer.concat([pending, bytes]);
      for (;;) {
        const newline = pending.indexOf(0x0a);
        if (newline < 0) break;
        const line = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        parseLine(line);
      }
      if (pending.length > MAX_OUTPUT_BYTES) failOutput();
    };
    const captureProgressIssue = (operation) => {
      try {
        operation();
        return null;
      } catch (error) {
        if (error?.supportCode === "desktop_runtime_output_invalid") return error;
        return runtimeIssue(
          "desktop_runtime_progress_invalid",
          "Desktop Runtime installer returned invalid progress.",
          error,
        );
      }
    };
    const abort = () => {
      requestStop(runtimeIssue("desktop_runtime_cancelled", "Desktop Runtime preparation was cancelled."));
    };
    const requestStop = (issue) => {
      installerIssue ??= issue;
      if (reapPromise) return reapPromise;
      reapPromise = terminateDesktopRuntimeInstaller(child, {
        processTreeLauncher,
        timeoutMs: installerShutdownTimeoutMs,
      }).then(
        () => finish(installerIssue),
        (error) => {
          return finish(runtimeIssue(
            "desktop_runtime_child_stop_failed",
            "Desktop Runtime installer could not be stopped.",
            new AggregateError([installerIssue, error]),
          ));
        },
      );
      return reapPromise;
    };

    const deferOwnershipIssue = (error) => {
      installerIssue ??= runtimeIssue(
        "desktop_runtime_child_start_failed",
        "Desktop Runtime installer process-tree owner could not become ready.",
        error,
      );
      return error;
    };

    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    void processTreeLauncher.waitForOwnedProcessReady(child).then((outcome) => {
      if (outcome?.status === "terminalFailureEmpty") {
        installerIssue ??= runtimeIssue(
          "desktop_runtime_child_start_failed",
          "Desktop Runtime installer could not start under its process-tree owner.",
        );
        return;
      }
      if (outcome?.status !== "ready" && outcome?.status !== "owned") {
        throw new Error("Desktop Runtime installer returned an invalid ownership readiness outcome.");
      }
      if (settled || installerIssue) return;
      ownerReady = true;
      for (const event of deferredEvents.splice(0)) deliverEvent(event);
    }).catch(deferOwnershipIssue);
    child.stdout?.on("data", (chunk) => {
      if (settled || installerIssue) return;
      const progressIssue = captureProgressIssue(() => consume(chunk));
      if (!progressIssue) return;
      requestStop(progressIssue);
    });
    child.stderr?.on("data", (chunk) => {
      if (settled) return;
      stderrBytes += Buffer.byteLength(chunk);
      if (!installerIssue && stderrBytes > MAX_OUTPUT_BYTES) failOutput();
    });
    child.on("error", (error) => {
      if (settled || installerIssue) return;
      finish(runtimeIssue(
        "desktop_runtime_child_start_failed",
        "Desktop Runtime installer could not start.",
        error,
      ));
    });
    child.on("close", (code) => {
      if (settled) return;
      const finishClose = async () => {
        try {
          await terminateDesktopRuntimeInstaller(child, {
            processTreeLauncher,
            timeoutMs: installerShutdownTimeoutMs,
          });
          if (processTreeLauncher.classifyOwnedTree(child)?.status === "terminalFailureEmpty") {
            installerIssue ??= runtimeIssue(
              "desktop_runtime_child_start_failed",
              "Desktop Runtime installer could not start under its process-tree owner.",
            );
          }
        } catch (error) {
          return finish(runtimeIssue(
            "desktop_runtime_child_stop_failed",
            "Desktop Runtime installer process-tree ownership became terminal without an empty-tree proof.",
            error,
          ));
        }
        if (!installerIssue && pending.length > 0) {
          const progressIssue = captureProgressIssue(() => parseLine(pending));
          if (progressIssue) installerIssue = progressIssue;
        }
        if (installerIssue) return finish(installerIssue);
        if (code === 0 && resolution && !failureCode) return finish(null, resolution);
        const codeName = failureCode ?? "desktop_runtime_child_failed";
        return finish(runtimeIssue(codeName, "Desktop Runtime installer exited before completion."));
      };
      void finishClose();
    });
  });
}

export async function terminateDesktopRuntimeInstaller(child, {
  processTreeLauncher,
  timeoutMs = INSTALLER_SHUTDOWN_TIMEOUT_MS,
} = {}) {
  if (!processTreeLauncher || typeof processTreeLauncher.stopOwnedTree !== "function") {
    throw new TypeError("Desktop Runtime installer process-tree launcher is invalid.");
  }
  return await processTreeLauncher.stopOwnedTree(child, {
    requestGraceful: (owner) => owner.kill?.(),
    timeoutMs,
  });
}

function validateProgressEvent(value, platform) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.type !== "string") {
    throw new Error("invalid event");
  }
  const exact = (...fields) => Object.keys(value).sort().join("\0") === fields.sort().join("\0");
  const component = () => COMPONENTS[platform].has(value.component);
  switch (value.type) {
    case "plan":
      if (!exact("type", "components", "totalBytes")
        || !Array.isArray(value.components)
        || value.components.length < 1
        || value.components.length > COMPONENTS[platform].size
        || new Set(value.components).size !== value.components.length
        || value.components.some((name) => !COMPONENTS[platform].has(name))
        || !safeBytes(value.totalBytes)) throw new Error("invalid plan");
      break;
    case "componentStarted":
    case "componentReady":
      if (!(exact("type", "component") || (value.type === "componentReady" && exact("type", "component", "path")))
        || !component()
        || ("path" in value && (typeof value.path !== "string" || !path.isAbsolute(value.path)))) {
        throw new Error("invalid component event");
      }
      break;
    case "downloadProgress":
      if (!exact("type", "component", "completedBytes", "totalBytes")
        || !component()
        || !safeBytes(value.completedBytes)
        || !safeBytes(value.totalBytes)
        || value.completedBytes > value.totalBytes) throw new Error("invalid download progress");
      break;
    case "completed":
      if (!exact("type", "resolution") || !validResolution(value.resolution, platform)) {
        throw new Error("invalid completion");
      }
      break;
    case "failed":
      if (!exact("type", "code") || !SAFE_FAILURE.test(value.code)) throw new Error("invalid failure");
      break;
    default:
      throw new Error("unknown event");
  }
  return value;
}

function validResolution(value, platform) {
  const names = COMPONENTS[platform];
  return value?.schemaVersion === 2
    && value?.platform === platform
    && /^[0-9a-f]{64}$/u.test(value?.lockDigest ?? "")
    && /^[0-9a-f]{64}$/u.test(value?.componentSetId ?? "")
    && typeof value?.resolutionPath === "string" && path.isAbsolute(value.resolutionPath)
    && typeof value?.leasePath === "string" && path.isAbsolute(value.leasePath)
    && Object.keys(value?.components ?? {}).length === names.size
    && [...names].every((name) => (
      typeof value.components[name] === "string" && path.isAbsolute(value.components[name])
    ));
}

async function resolveInstallerLaunch(vendorRoot, platform, { allowDevelopment = false } = {}) {
  const root = await realpath(vendorRoot);
  const activePath = path.join(root, "active.json");
  const metadata = await lstat(activePath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_ACTIVE_BYTES) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime vendor state is invalid.");
  }
  let active;
  try {
    active = JSON.parse(await readFile(activePath, "utf8"));
  } catch (error) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime vendor state is invalid.", error);
  }
  if (active.platform !== platform
    || (active.schemaVersion !== 4 && !(allowDevelopment && active.schemaVersion === 2))) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime vendor state does not match this platform.");
  }
  if (active.schemaVersion === 2) {
    return {
      localBackendExecutable: await containedPlainFile(root, active.core),
      lockPath: await containedPlainFile(root, "desktop-runtime.lock.json"),
    };
  }
  return {
    localBackendExecutable: await containedPlainFile(root, active.bundled?.paths?.core),
    lockPath: await containedPlainFile(root, active.external?.lockRelativePath),
  };
}

async function containedPlainFile(root, relative) {
  if (typeof relative !== "string" || path.isAbsolute(relative)) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime vendor path is invalid.");
  }
  const candidate = path.resolve(root, ...relative.split("/"));
  if (!candidate.startsWith(`${root}${path.sep}`)) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime vendor path escaped.");
  }
  const canonical = await realpath(candidate);
  const metadata = await lstat(canonical);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw runtimeIssue("desktop_runtime_configuration_invalid", "Desktop Runtime vendor file is invalid.");
  }
  return canonical;
}

function preparationResult(resolution, runtimeRoot) {
  let released = false;
  const leaseHeartbeat = setInterval(async () => {
    try {
      const now = new Date();
      await utimes(resolution.leasePath, now, now);
    } catch (error) {
      // error-policy: best-effort lease heartbeat failure cannot invalidate the caller-owned Runtime lease
      recordElectronBestEffortFailure("desktop-runtime.lease-heartbeat", error);
    }
  }, LEASE_HEARTBEAT_INTERVAL_MS);
  leaseHeartbeat.unref();
  return {
    resolution,
    get released() { return released; },
    async release() {
      if (released) return;
      clearInterval(leaseHeartbeat);
      const lease = resolution.leasePath;
      const leasesRoot = path.join(runtimeRoot, "leases");
      if (!isContained(leasesRoot, lease)) {
        throw runtimeIssue("desktop_runtime_resolution_invalid", "Desktop Runtime lease path is invalid.");
      }
      try {
        const metadata = await lstat(lease);
        if (!metadata.isFile() || metadata.isSymbolicLink()) {
          throw runtimeIssue("desktop_runtime_resolution_invalid", "Desktop Runtime lease is invalid.");
        }
        const canonical = await realpath(lease);
        if (!isContained(leasesRoot, canonical)) {
          throw runtimeIssue("desktop_runtime_resolution_invalid", "Desktop Runtime lease escaped.");
        }
        await unlink(lease);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      released = true;
    },
  };
}

function validateRuntimeResolutionLayout(resolution, runtimeRoot) {
  if (path.relative(
    comparablePath(resolution.resolutionPath),
    comparablePath(path.join(runtimeRoot, "resolution.json")),
  ) !== ""
    || !isContained(path.join(runtimeRoot, "leases"), resolution.leasePath)) {
    throw runtimeIssue("desktop_runtime_resolution_invalid", "Desktop Runtime resolution paths are invalid.");
  }
  for (const [name, componentRoot] of Object.entries(resolution.components)) {
    if (!isContained(path.join(runtimeRoot, "components", name), componentRoot)) {
      throw runtimeIssue("desktop_runtime_resolution_invalid", "Desktop Runtime component path is invalid.");
    }
  }
}

function isContained(root, candidate) {
  const relative = path.relative(comparablePath(root), comparablePath(candidate));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function comparablePath(value) {
  return path.toNamespacedPath(path.resolve(value));
}

export function desktopRuntimePathsEqual(left, right) {
  return path.relative(comparablePath(left), comparablePath(right)) === "";
}

function noRuntimePreparation() {
  return { resolution: null, released: true, async release() {} };
}

export function desktopRuntimeRoot(home, platform) {
  return platform === "windows-x64"
    ? path.join(home, "AppData", "Local", "Catalyst", "runtime-components", platform)
    : path.join(home, "Library", "Application Support", "Catalyst", "runtime-components", platform);
}

export function developmentDesktopRuntimeRoot(home, platform) {
  return platform === "windows-x64"
    ? path.join(home, "AppData", "Local", "CatalystDevelopment", "runtime-components", platform)
    : path.join(home, "Library", "Application Support", "CatalystDevelopment", "runtime-components", platform);
}

function isApprovedDevelopmentRuntimeRoot(app, runtimeRoot, platform) {
  if (typeof app?.getPath !== "function") return false;
  const home = app.getPath("home");
  return path.isAbsolute(home ?? "")
    && desktopRuntimePathsEqual(runtimeRoot, developmentDesktopRuntimeRoot(home, platform));
}

function electronPlatform() {
  if (process.platform === "win32" && process.arch === "x64") return "windows-x64";
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  throw runtimeIssue("desktop_runtime_platform_unsupported", "Desktop Runtime platform is unsupported.");
}

function safeBytes(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function safeFailureCode(error) {
  return SAFE_FAILURE.test(error?.supportCode ?? "")
    ? error.supportCode
    : "desktop_runtime_preparation_failed";
}

function runtimeIssue(supportCode, message, cause = undefined) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { supportCode });
}
