import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import path from "node:path";

export const PROCESS_SUPERVISOR_TOKEN_ENV = "CATALYST_PROCESS_SUPERVISOR_TOKEN";

const PIPE_RANDOM_BYTES = 16;
const TOKEN_BYTES = 32;
const CONTROL_FRAME_LIMIT = 4 * 1024;
const ATTACH_TIMEOUT_MS = 5_000;
const ATTACH_RETRY_MS = 20;
const TREE_EXIT_TIMEOUT_MS = 16_000;
const ATTACHED_ACK = '{"schemaVersion":1,"status":"attached"}\n';
const TREE_EXITED_ACK = '{"schemaVersion":1,"status":"treeExited","activeProcesses":0}\n';

/** Starts a Windows child under a persistent native Job Object owner. */
export function spawnWindowsOwnedProcess({
  supervisorExecutable,
  targetExecutable,
  targetArgs = [],
  env = process.env,
  cwd,
  stdio = ["pipe", "pipe", "pipe"],
  windowsHide = true,
  parentPid = process.pid,
  spawnProcess = spawn,
  createConnectionImpl = createConnection,
  randomBytesImpl = randomBytes,
  attachTimeoutMs = ATTACH_TIMEOUT_MS,
  attachRetryMs = ATTACH_RETRY_MS,
  treeExitTimeoutMs = TREE_EXIT_TIMEOUT_MS,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  validateAbsoluteWindowsExecutable(supervisorExecutable, "Windows process supervisor");
  validateAbsoluteWindowsExecutable(targetExecutable, "supervised target");
  if (!Array.isArray(targetArgs) || targetArgs.some((argument) => typeof argument !== "string")) {
    throw new TypeError("Supervised target arguments must be strings.");
  }
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) {
    throw new TypeError("Windows process supervisor parent PID is invalid.");
  }
  if (!Number.isSafeInteger(attachTimeoutMs) || attachTimeoutMs < 0
      || !Number.isSafeInteger(attachRetryMs) || attachRetryMs < 0
      || !Number.isSafeInteger(treeExitTimeoutMs) || treeExitTimeoutMs < 0) {
    throw new TypeError("Windows process supervisor attach timing is invalid.");
  }

  const pipeName = createPipeName(parentPid, randomBytesImpl);
  const token = randomHex(randomBytesImpl, TOKEN_BYTES, "Windows process supervisor token");
  const runArguments = [
    "run", "--pipe", pipeName, "--parent-pid", String(parentPid), "--",
    targetExecutable, ...targetArgs,
  ];
  let child;
  try {
    child = spawnProcess(supervisorExecutable, runArguments, {
      cwd,
      env: { ...env, [PROCESS_SUPERVISOR_TOKEN_ENV]: token },
      shell: false,
      stdio,
      windowsHide,
    });
  } catch (error) {
    throw new Error("Windows process supervisor could not start.", { cause: error });
  }
  if (!child || typeof child.once !== "function") {
    throw new Error("Windows process supervisor did not return a child process owner.");
  }

  return createWindowsProcessOwner({
    child,
    pipeName,
    token,
    createConnectionImpl,
    attachTimeoutMs,
    attachRetryMs,
    treeExitTimeoutMs,
    setTimeoutImpl,
    clearTimeoutImpl,
  });
}

function createWindowsProcessOwner({
  child,
  pipeName,
  token,
  createConnectionImpl,
  attachTimeoutMs,
  attachRetryMs,
  treeExitTimeoutMs,
  setTimeoutImpl,
  clearTimeoutImpl,
}) {
  const primary = { state: "running", exitCode: null, signalCode: null };
  const tree = {
    state: "attaching",
    emptyConfirmed: false,
    terminal: false,
    forced: false,
    stopError: null,
    terminalError: null,
    attachError: null,
    classification: "unproven",
  };
  const control = connectPersistentControl({
    pipeName,
    token,
    createConnectionImpl,
    attachTimeoutMs,
    attachRetryMs,
    setTimeoutImpl,
    clearTimeoutImpl,
  });
  let runSpawnError = null;
  let stopPromise = null;
  let fatalStopPromise = null;
  let resolveRunClose;
  let rejectRunClose;
  const runClose = new Promise((resolve, reject) => {
    resolveRunClose = resolve;
    rejectRunClose = reject;
  });
  const markFatal = (error) => {
    if (tree.terminal) return;
    tree.state = "fatalQuarantine";
    tree.emptyConfirmed = false;
    tree.terminal = false;
    tree.terminalError ??= error;
    tree.classification = "fatalQuarantine";
  };
  const attachPromise = control.attached.then(() => {
    if (!tree.terminalError) tree.state = "owned";
  }).catch((error) => {
    tree.attachError = error;
    markFatal(error);
    throw error;
  });
  const treeExited = control.treeExited.then(() => {
    tree.emptyConfirmed = true;
    if (!tree.terminal) tree.state = "closing";
  }).catch((error) => {
    markFatal(error);
    throw error;
  });
  observeRejection(attachPromise);
  observeRejection(treeExited);

  const setPrimaryTerminal = (exitCode, signalCode) => {
    primary.state = exitCode === 0 && signalCode === null ? "exited" : "failed";
    primary.exitCode = exitCode;
    primary.signalCode = signalCode;
  };
  child.once("error", (error) => {
    runSpawnError = error;
    primary.state = "spawnFailed";
    tree.state = "terminal";
    tree.emptyConfirmed = true;
    tree.terminal = true;
    tree.classification = "spawnFailedNoOwner";
    const failure = new Error("Windows process supervisor could not start.", { cause: error });
    control.close(failure);
    rejectRunClose(failure);
  });
  child.once("exit", (exitCode, signalCode) => {
    setPrimaryTerminal(exitCode, signalCode);
    if (!tree.terminalError) tree.state = "closing";
  });
  child.once("close", (exitCode, signalCode) => {
    if (runSpawnError) return;
    setPrimaryTerminal(exitCode, signalCode);
    if (isTrustedTerminalCode(exitCode, signalCode)) {
      resolveRunClose({ exitCode, signalCode, treeTerminal: true });
      return;
    }
    const error = new Error(
      `Windows process supervisor entered fatal quarantine without proving its process tree (code=${exitCode ?? "none"} signal=${signalCode ?? "none"}).`,
    );
    markFatal(error);
    rejectRunClose(error);
  });

  const attachOutcome = attachPromise.then(
    () => ({ attached: true, error: null }),
    (error) => ({ attached: false, error }),
  );
  const runClosed = Promise.all([attachOutcome, runClose]).then(async ([attach, result]) => {
    if (isHandledFailureTerminal(result.exitCode, result.signalCode)) {
      // Exit 65 is emitted only by the trusted wrapper after its Job is empty. This includes
      // failures before attachment and ambiguous attachment failures where no ACK can be trusted.
      tree.state = "terminal";
      tree.terminal = true;
      tree.emptyConfirmed = true;
      tree.terminalError = null;
      tree.stopError = null;
      tree.classification = "handledFailureEmpty";
      control.close();
      return result;
    }
    if (!attach.attached) throw attach.error;
    await treeExited;
    tree.state = "terminal";
    tree.terminal = true;
    tree.emptyConfirmed = true;
    tree.classification = "treeExitedAck";
    control.close();
    return result;
  }).catch((error) => {
    if (!tree.terminal && primary.state !== "spawnFailed") markFatal(error);
    throw error;
  });
  observeRejection(runClosed);

  const owner = {
    child,
    primary,
    tree,
    attachPromise,
    get pid() { return child.pid; },
    get stdin() { return child.stdin; },
    get stdout() { return child.stdout; },
    get stderr() { return child.stderr; },
    get stdio() { return child.stdio; },
    get exitCode() { return child.exitCode; },
    get signalCode() { return child.signalCode; },
    on(eventName, listener) { child.on(eventName, listener); return owner; },
    once(eventName, listener) { child.once(eventName, listener); return owner; },
    off(eventName, listener) { child.off(eventName, listener); return owner; },
    addListener(eventName, listener) { child.addListener(eventName, listener); return owner; },
    removeListener(eventName, listener) { child.removeListener(eventName, listener); return owner; },
    wait() { return runClosed; },
    stopTree,
  };

  function stopTree() {
    if (tree.terminal) return runClosed;
    if (stopPromise) return stopPromise;
    if (isHandledFailureTerminal(primary.exitCode, primary.signalCode)) return runClosed;
    if (tree.terminalError) {
      fatalStopPromise ??= Promise.reject(tree.terminalError);
      observeRejection(fatalStopPromise);
      return fatalStopPromise;
    }
    tree.state = "stopping";
    tree.stopError = null;
    stopPromise = attachPromise
      .then(() => waitForTreeExit(control, treeExitTimeoutMs, setTimeoutImpl, clearTimeoutImpl))
      .then(() => {
        tree.forced = true;
        return runClosed;
      })
      .catch((error) => {
        tree.stopError = error;
        markFatal(error);
        throw error;
      });
    return stopPromise;
  }

  return owner;
}

function observeRejection(operation) {
  // The returned observer is always fulfilled; the original operation remains available to its owner.
  void operation.catch((error) => { return error; });
}

function connectPersistentControl({
  pipeName,
  token,
  createConnectionImpl,
  attachTimeoutMs,
  attachRetryMs,
  setTimeoutImpl,
  clearTimeoutImpl,
}) {
  let socket = null;
  let connected = false;
  let closed = false;
  let attached = false;
  let treeExited = false;
  let buffer = "";
  let retryTimer = null;
  let deadlineTimer = null;
  let resolveAttached;
  let rejectAttached;
  let resolveTreeExited;
  let rejectTreeExited;
  const attachedPromise = new Promise((resolve, reject) => {
    resolveAttached = resolve;
    rejectAttached = reject;
  });
  const treeExitedPromise = new Promise((resolve, reject) => {
    resolveTreeExited = resolve;
    rejectTreeExited = reject;
  });
  const clearTimers = () => {
    if (retryTimer !== null) clearTimeoutImpl(retryTimer);
    if (deadlineTimer !== null) clearTimeoutImpl(deadlineTimer);
    retryTimer = null;
    deadlineTimer = null;
  };
  const fail = (error) => {
    if (closed || treeExited) return;
    closed = true;
    clearTimers();
    rejectAttached(error);
    rejectTreeExited(error);
  };
  const acceptFrame = (frame, candidate) => {
    if (!attached && frame === ATTACHED_ACK) {
      attached = true;
      if (deadlineTimer !== null) clearTimeoutImpl(deadlineTimer);
      deadlineTimer = null;
      resolveAttached();
      return true;
    }
    if (attached && !treeExited && frame === TREE_EXITED_ACK) {
      treeExited = true;
      clearTimers();
      resolveTreeExited();
      return true;
    }
    fail(new Error("Windows process supervisor returned an invalid control acknowledgement."));
    candidate.destroy();
    return false;
  };
  const tryConnect = () => {
    if (closed) return;
    const candidate = createConnectionImpl(pipeName);
    socket = candidate;
    connected = false;
    candidate.once("connect", () => {
      if (closed || candidate !== socket) return;
      connected = true;
      candidate.write(attachFrame(token));
    });
    candidate.on("data", (chunk) => {
      if (closed || candidate !== socket) return;
      buffer += Buffer.from(chunk).toString("utf8");
      if (Buffer.byteLength(buffer) > CONTROL_FRAME_LIMIT && !buffer.includes("\n")) {
        fail(new Error("Windows process supervisor returned an oversized control frame."));
        candidate.destroy();
        return;
      }
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = buffer.slice(0, newline + 1);
        buffer = buffer.slice(newline + 1);
        if (Buffer.byteLength(frame) > CONTROL_FRAME_LIMIT) {
          fail(new Error("Windows process supervisor returned an oversized control frame."));
          candidate.destroy();
          return;
        }
        if (!acceptFrame(frame, candidate)) return;
      }
    });
    candidate.once("error", (cause) => {
      if (closed || candidate !== socket) return;
      if (!connected && !attached) {
        candidate.destroy();
        retryTimer = setTimeoutImpl(tryConnect, attachRetryMs);
        return;
      }
      fail(new Error("Windows process supervisor control channel failed.", { cause }));
    });
    candidate.once("close", () => {
      if (closed || candidate !== socket || treeExited) return;
      if (!connected && !attached) return;
      fail(new Error("Windows process supervisor control channel closed before tree exit."));
    });
  };

  deadlineTimer = setTimeoutImpl(() => {
    fail(new Error("Windows process supervisor attach timed out."));
    socket?.destroy();
  }, attachTimeoutMs);
  tryConnect();

  return {
    attached: attachedPromise,
    treeExited: treeExitedPromise,
    forceTree() {
      if (treeExited) return Promise.resolve();
      if (closed || !attached || !socket) {
        return Promise.reject(new Error("Windows process supervisor has no attached control owner."));
      }
      socket.write(forceTreeFrame(token));
      return treeExitedPromise;
    },
    close(error = new Error("Windows process supervisor control owner closed.")) {
      if (treeExited) {
        closed = true;
        clearTimers();
        socket?.end();
        return;
      }
      fail(error);
      socket?.destroy();
    },
  };
}

function attachFrame(token) {
  return `{"schemaVersion":1,"token":"${token}","command":"attach"}\n`;
}

function forceTreeFrame(token) {
  return `{"schemaVersion":1,"token":"${token}","command":"forceTree"}\n`;
}

function isTrustedTerminalCode(exitCode, signalCode) {
  return signalCode === null && (exitCode === 0 || exitCode === 64 || exitCode === 65);
}

function isHandledFailureTerminal(exitCode, signalCode) {
  return signalCode === null && exitCode === 65;
}

function waitForTreeExit(control, timeoutMs, setTimeoutImpl, clearTimeoutImpl) {
  const acknowledgement = control.forceTree();
  let timer = null;
  return Promise.race([
    acknowledgement,
    new Promise((_, reject) => {
      timer = setTimeoutImpl(() => {
        const error = new Error("Windows process supervisor tree-exit acknowledgement timed out.");
        control.close(error);
        reject(error);
      }, timeoutMs);
      timer?.unref?.();
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeoutImpl(timer);
  });
}

function createPipeName(parentPid, randomBytesImpl) {
  const suffix = randomHex(randomBytesImpl, PIPE_RANDOM_BYTES, "Windows process supervisor pipe name");
  return `\\\\.\\pipe\\catalyst-process-supervisor-${parentPid}-${suffix}`;
}

function randomHex(randomBytesImpl, byteLength, label) {
  const bytes = randomBytesImpl(byteLength);
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new TypeError(`${label} source did not return bytes.`);
  }
  if (bytes.byteLength !== byteLength) {
    throw new TypeError(`${label} must contain exactly ${byteLength} random bytes.`);
  }
  return Buffer.from(bytes).toString("hex");
}

function validateAbsoluteWindowsExecutable(value, label) {
  if (typeof value !== "string" || !path.win32.isAbsolute(value)) {
    throw new TypeError(`${label} path must be absolute.`);
  }
}
