import { spawn } from "node:child_process";

const PROCESS_GROUP_POLL_MS = 25;

/** Starts a child as the leader of an owned POSIX process group. */
export function spawnPosixOwnedProcess({
  targetExecutable,
  targetArgs = [],
  env = process.env,
  cwd,
  stdio = ["pipe", "pipe", "pipe"],
  windowsHide = true,
  spawnProcess = spawn,
  killProcess = process.kill,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  pollIntervalMs = PROCESS_GROUP_POLL_MS,
} = {}) {
  if (typeof targetExecutable !== "string" || targetExecutable.length === 0) {
    throw new TypeError("Owned POSIX target executable is invalid.");
  }
  if (!Array.isArray(targetArgs) || targetArgs.some((argument) => typeof argument !== "string")) {
    throw new TypeError("Owned POSIX target arguments must be strings.");
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 0) {
    throw new TypeError("POSIX process-group poll interval is invalid.");
  }

  let child;
  try {
    child = spawnProcess(targetExecutable, targetArgs, {
      cwd,
      env,
      shell: false,
      detached: true,
      stdio,
      windowsHide,
    });
  } catch (error) {
    throw new Error("Owned POSIX process could not start.", { cause: error });
  }
  if (!child || typeof child.once !== "function") {
    throw new Error("Owned POSIX spawn did not return a child process owner.");
  }

  return createPosixProcessGroupOwner({
    child,
    killProcess,
    setTimeoutImpl,
    clearTimeoutImpl,
    pollIntervalMs,
  });
}

/** Waits for both the direct child and its process group to reach a proven terminal state. */
export async function waitForPosixOwnedTree(owner, timeoutMs) {
  validateOwner(owner);
  validateTimeout(timeoutMs);
  if (owner.tree.terminal && owner.tree.emptyConfirmed) return true;
  validateProcessGroupId(owner.processGroupId);

  const deadline = Date.now() + timeoutMs;
  while (inspectPosixProcessGroup(owner.processGroupId, owner.dependencies.killProcess)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await delay(
      Math.min(owner.dependencies.pollIntervalMs, remaining),
      owner.dependencies.setTimeoutImpl,
      owner.dependencies.clearTimeoutImpl,
    );
  }

  const remaining = Math.max(0, deadline - Date.now());
  if (!owner.primary.terminal && !await waitForPrimary(owner, remaining)) return false;
  owner.tree.state = "terminal";
  owner.tree.emptyConfirmed = true;
  owner.tree.terminal = true;
  owner.tree.classification = "processGroupEmpty";
  return true;
}

/** Force-stops an owned POSIX process group and proves that the group is empty. */
export async function forceStopPosixOwnedTree(owner, timeoutMs) {
  validateOwner(owner);
  validateTimeout(timeoutMs);
  if (owner.tree.terminal && owner.tree.emptyConfirmed) return false;
  validateProcessGroupId(owner.processGroupId);

  owner.tree.state = "stopping";
  owner.tree.stopError = null;
  try {
    if (inspectPosixProcessGroup(owner.processGroupId, owner.dependencies.killProcess)) {
      try {
        owner.dependencies.killProcess(-owner.processGroupId, "SIGKILL");
      } catch (error) {
        if (error?.code !== "ESRCH") {
          throw new Error("Owned POSIX process group could not be force-stopped.", { cause: error });
        }
      }
      owner.tree.forced = true;
    }
    if (!await waitForPosixOwnedTree(owner, timeoutMs)) {
      throw new Error("Owned POSIX process group survived its force-stop timeout.");
    }
    return owner.tree.forced;
  } catch (error) {
    owner.tree.state = "fatalQuarantine";
    owner.tree.stopError = error;
    owner.tree.terminalError ??= error;
    owner.tree.classification = "fatalQuarantine";
    throw error;
  }
}

export function inspectPosixProcessGroup(processGroupId, killProcess = process.kill) {
  validateProcessGroupId(processGroupId);
  try {
    killProcess(-processGroupId, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code === "EPERM") return true;
    throw new Error("Owned POSIX process group could not be inspected.", { cause: error });
  }
}

function createPosixProcessGroupOwner({
  child,
  killProcess,
  setTimeoutImpl,
  clearTimeoutImpl,
  pollIntervalMs,
}) {
  const primary = {
    state: hasExited(child) ? "exited" : "running",
    terminal: hasExited(child),
    exitCode: child.exitCode ?? null,
    signalCode: child.signalCode ?? null,
  };
  const tree = {
    state: "owned",
    emptyConfirmed: false,
    terminal: false,
    forced: false,
    stopError: null,
    terminalError: null,
    classification: "unproven",
  };
  let resolvePrimary;
  const primaryTerminal = new Promise((resolve) => { resolvePrimary = resolve; });
  if (primary.terminal) resolvePrimary();

  const markPrimaryTerminal = (exitCode, signalCode, state = "exited") => {
    if (primary.terminal) return;
    primary.state = state;
    primary.terminal = true;
    primary.exitCode = exitCode;
    primary.signalCode = signalCode;
    resolvePrimary();
  };
  child.once("error", (error) => {
    tree.state = "terminal";
    tree.emptyConfirmed = true;
    tree.terminal = true;
    tree.classification = "spawnFailedNoOwner";
    markPrimaryTerminal(null, null, "spawnFailed");
  });
  child.once("exit", (exitCode, signalCode) => {
    markPrimaryTerminal(exitCode, signalCode, exitCode === 0 && signalCode === null ? "exited" : "failed");
  });

  const owner = {
    child,
    primary,
    tree,
    processGroupId: child.pid,
    dependencies: {
      killProcess,
      setTimeoutImpl,
      clearTimeoutImpl,
      pollIntervalMs,
    },
    get pid() { return child.pid; },
    get stdin() { return child.stdin; },
    get stdout() { return child.stdout; },
    get stderr() { return child.stderr; },
    get stdio() { return child.stdio; },
    get exitCode() { return child.exitCode; },
    get signalCode() { return child.signalCode; },
    kill(...args) { return child.kill(...args); },
    on(eventName, listener) { child.on(eventName, listener); return owner; },
    once(eventName, listener) { child.once(eventName, listener); return owner; },
    off(eventName, listener) { child.off?.(eventName, listener); return owner; },
    addListener(eventName, listener) { child.addListener(eventName, listener); return owner; },
    removeListener(eventName, listener) { child.removeListener(eventName, listener); return owner; },
    wait() { return primaryTerminal; },
  };
  return owner;
}

function waitForPrimary(owner, timeoutMs) {
  if (owner.primary.terminal) return Promise.resolve(true);
  let timer = null;
  return Promise.race([
    owner.wait().then(() => true),
    new Promise((resolve) => {
      timer = owner.dependencies.setTimeoutImpl(() => resolve(false), timeoutMs);
      timer?.unref?.();
    }),
  ]).finally(() => {
    if (timer !== null) owner.dependencies.clearTimeoutImpl(timer);
  });
}

function delay(timeoutMs, setTimeoutImpl, clearTimeoutImpl) {
  let timer = null;
  return new Promise((resolve) => {
    timer = setTimeoutImpl(resolve, timeoutMs);
    timer?.unref?.();
  }).finally(() => {
    if (timer !== null) clearTimeoutImpl(timer);
  });
}

function validateOwner(owner) {
  if (!owner || typeof owner !== "object" || owner.child == null) {
    throw new TypeError("POSIX process-group owner is invalid.");
  }
}

function validateProcessGroupId(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("POSIX process group ownership is invalid.");
  }
}

function validateTimeout(timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    throw new TypeError("Process-tree timeout is invalid.");
  }
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode != null;
}
