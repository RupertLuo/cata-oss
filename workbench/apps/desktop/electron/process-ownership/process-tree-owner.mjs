import { spawn } from "node:child_process";

import {
  spawnPosixOwnedProcess,
  forceStopPosixOwnedTree,
  waitForPosixOwnedTree,
} from "./posix-process-group-adapter.mjs";
import { spawnWindowsOwnedProcess } from "./windows-job-adapter.mjs";

const OWNER_ADAPTER = Symbol("CatalystProcessTreeOwnerAdapter");
const OWNER_STOP = new WeakMap();

/**
 * Creates a platform-selecting launcher. Domain timeouts, generation policy, and messages stay
 * with the caller; this facade owns only process-tree launch and terminal proof.
 */
export function createProcessTreeLauncher({
  platform = process.platform,
  spawnProcess = spawn,
  killProcess = process.kill,
  createConnectionImpl,
  randomBytesImpl,
  parentPid,
  attachTimeoutMs,
  attachRetryMs,
  treeExitTimeoutMs,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  pollIntervalMs,
} = {}) {
  const windows = isWindowsPlatform(platform);
  const adapter = windows
    ? {
      kind: "windows-job",
      spawn(options) {
        return spawnWindowsOwnedProcess(compact({
          ...options,
          spawnProcess: options.spawnProcess ?? spawnProcess,
          createConnectionImpl,
          randomBytesImpl,
          parentPid,
          attachTimeoutMs,
          attachRetryMs,
          treeExitTimeoutMs,
          setTimeoutImpl,
          clearTimeoutImpl,
        }));
      },
      wait(owner, timeoutMs) {
        return waitForWindowsOwnedTree(owner, timeoutMs, { setTimeoutImpl, clearTimeoutImpl });
      },
      force: forceStopWindowsOwnedTree,
    }
    : {
      kind: "posix-process-group",
      spawn(options) {
        return spawnPosixOwnedProcess(compact({
          ...options,
          spawnProcess: options.spawnProcess ?? spawnProcess,
          killProcess,
          setTimeoutImpl,
          clearTimeoutImpl,
          pollIntervalMs,
        }));
      },
      wait: waitForPosixOwnedTree,
      force: forceStopPosixOwnedTree,
    };

  return Object.freeze({
    platformKind: adapter.kind,
    spawnOwnedProcess(options = {}) {
      const owner = adapter.spawn(options);
      Object.defineProperty(owner, OWNER_ADAPTER, { value: adapter });
      return owner;
    },
    waitForOwnedTree(owner, timeoutMs) {
      assertLauncherOwner(owner, adapter);
      return adapter.wait(owner, timeoutMs);
    },
    waitForOwnedProcessReady(owner) {
      assertLauncherOwner(owner, adapter);
      return waitForOwnedProcessReady(owner);
    },
    classifyOwnedTree(owner) {
      assertLauncherOwner(owner, adapter);
      return classifyOwnedTree(owner);
    },
    stopOwnedTree(owner, options) {
      assertLauncherOwner(owner, adapter);
      return stopOwnedTree(owner, options);
    },
  });
}

export function spawnOwnedProcess({ platform, ...options } = {}) {
  return createProcessTreeLauncher({ platform }).spawnOwnedProcess(options);
}

export function waitForOwnedTree(owner, timeoutMs) {
  return ownerAdapter(owner).wait(owner, timeoutMs);
}

/** Waits for platform launch ownership without exposing attach or process-group details. */
export async function waitForOwnedProcessReady(owner) {
  const adapter = ownerAdapter(owner);
  if (adapter.kind !== "windows-job") {
    const outcome = classifyOwnedTree(owner);
    if (outcome.status === "terminalFailureEmpty") return outcome;
    if (outcome.status === "fatalUnknown") {
      throw owner.tree?.terminalError ?? new Error("Process-tree ownership is unknown.");
    }
    return Object.freeze({ status: "ready", classification: "processGroupOwned" });
  }
  try {
    await owner.attachPromise;
    return Object.freeze({ status: "ready", classification: "attached" });
  } catch (error) {
    const outcome = classifyOwnedTree(owner);
    if (outcome.status === "terminalFailureEmpty") return outcome;
    throw error;
  }
}

/** Normalizes platform evidence for domain retry/replacement decisions. */
export function classifyOwnedTree(owner) {
  ownerAdapter(owner);
  const classification = owner?.tree?.classification ?? "unproven";
  if (classification === "handledFailureEmpty" || classification === "spawnFailedNoOwner") {
    return Object.freeze({ status: "terminalFailureEmpty", classification });
  }
  if (classification === "fatalQuarantine"
    || (owner?.tree?.terminalError && !isProvenTerminal(owner))) {
    return Object.freeze({ status: "fatalUnknown", classification });
  }
  if (isProvenTerminal(owner)) {
    return Object.freeze({ status: "terminal", classification });
  }
  return Object.freeze({ status: "owned", classification });
}

/** Requests domain-specific graceful shutdown, waits, then force-stops only the owned tree. */
export function stopOwnedTree(owner, {
  requestGraceful = null,
  timeoutMs,
} = {}) {
  validateTimeout(timeoutMs);
  if (requestGraceful !== null && typeof requestGraceful !== "function") {
    throw new TypeError("Process-tree graceful shutdown request must be a function.");
  }

  const adapter = ownerAdapter(owner);
  const existing = OWNER_STOP.get(owner);
  if (existing) return existing;
  const operation = performStop(owner, adapter, requestGraceful, timeoutMs);
  OWNER_STOP.set(owner, operation);
  const releaseStopOwner = () => {
    if (OWNER_STOP.get(owner) === operation) OWNER_STOP.delete(owner);
  };
  void operation.then(
    releaseStopOwner,
    (error) => {
      releaseStopOwner();
      return error;
    },
  );
  return operation;
}

export function isOwnedTreeTerminal(owner) {
  return isProvenTerminal(owner);
}

async function performStop(owner, adapter, requestGraceful, timeoutMs) {
  if (isProvenTerminal(owner)) return false;
  if (adapter.kind === "windows-job") await waitForWindowsAttach(owner);
  await requestGraceful?.(owner);
  if (await adapter.wait(owner, timeoutMs)) return false;
  return await adapter.force(owner, timeoutMs);
}

async function waitForWindowsOwnedTree(owner, timeoutMs, {
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  validateTimeout(timeoutMs);
  if (isProvenTerminal(owner)) return true;
  let timer = null;
  return await Promise.race([
    owner.wait().then(() => {
      if (!isProvenTerminal(owner)) {
        throw owner.tree?.terminalError
          ?? new Error("Windows Job owner closed without an empty-tree proof.");
      }
      return true;
    }),
    new Promise((resolve) => {
      timer = setTimeoutImpl(() => resolve(false), timeoutMs);
      timer?.unref?.();
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeoutImpl(timer);
  });
}

async function forceStopWindowsOwnedTree(owner) {
  if (isProvenTerminal(owner)) return false;
  await owner.stopTree();
  if (!isProvenTerminal(owner)) {
    throw owner.tree?.terminalError
      ?? new Error("Windows Job owner did not prove an empty process tree.");
  }
  return Boolean(owner.tree?.forced ?? true);
}

async function waitForWindowsAttach(owner) {
  if (typeof owner?.attachPromise !== "object" || typeof owner.attachPromise?.then !== "function") {
    throw new Error("Windows process tree is missing its Job attachment proof.");
  }
  try {
    await owner.attachPromise;
  } catch (error) {
    if (!isProvenTerminal(owner)) throw error;
  }
}

function ownerAdapter(owner) {
  const adapter = owner?.[OWNER_ADAPTER];
  if (!adapter) throw new TypeError("Process tree was not created by this ownership facade.");
  return adapter;
}

function assertLauncherOwner(owner, adapter) {
  if (ownerAdapter(owner) !== adapter) {
    throw new TypeError("Process tree belongs to a different platform launcher.");
  }
}

function isProvenTerminal(owner) {
  return owner?.tree?.terminal === true && owner?.tree?.emptyConfirmed === true;
}

function validateTimeout(timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    throw new TypeError("Process-tree timeout is invalid.");
  }
}

function isWindowsPlatform(platform) {
  return platform === "win32" || platform === "windows-x64";
}

function compact(record) {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}
