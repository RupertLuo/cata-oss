import { constants } from "node:fs";
import { lstat, mkdir, open as openFile, realpath } from "node:fs/promises";
import path from "node:path";

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";
import { localStoreRecoveryDomain } from "./local-backend-data-paths.mjs";
import { createEvidenceLossCounter } from "./observability-contract.mjs";

// Diagnostics own buffering and file handles; the process owner controls activation and close.
const EARLY_DIAGNOSTIC_CAPACITY = 128;

export function createDeferredDiagnosticDelivery(
  deliver,
  capacity = EARLY_DIAGNOSTIC_CAPACITY,
) {
  let active = false;
  let activationDrained = false;
  const pending = [];
  const loss = createEvidenceLossCounter();
  const safeDeliver = (frame) => {
    if (typeof deliver !== "function") {
      loss.drop();
      return false;
    }
    try {
      deliver(frame);
      loss.forward();
      return true;
    } catch (error) {
      loss.drop();
      // error-policy: best-effort diagnostic delivery cannot change process ownership
      recordElectronBestEffortFailure("observability.backend-delivery", error);
      return false;
    }
  };
  return {
    accept(frame) {
      if (active) {
        loss.accept();
        safeDeliver(frame);
        return true;
      }
      if (pending.length >= capacity) {
        loss.reject();
        return false;
      }
      pending.push(frame);
      loss.accept();
      return true;
    },
    activate() {
      if (active) return false;
      active = true;
      for (const frame of pending.splice(0)) safeDeliver(frame);
      activationDrained = true;
      return true;
    },
    lossSnapshot() {
      return loss.snapshot(activationDrained ? "exact" : "lower_bound");
    },
  };
}

export function mergeDiagnosticLoss(left, right) {
  if (right === null) return { ...left };
  return {
    accepted: Math.min(Number.MAX_SAFE_INTEGER, left.accepted + right.accepted),
    forwarded: Math.min(
      Number.MAX_SAFE_INTEGER,
      left.forwarded + right.forwarded,
    ),
    persisted: null,
    dropped: Math.min(Number.MAX_SAFE_INTEGER, left.dropped + right.dropped),
    rejected: Math.min(Number.MAX_SAFE_INTEGER, left.rejected + right.rejected),
    completeness:
      left.completeness === "exact" && right.completeness === "exact"
        ? "exact"
        : "lower_bound",
  };
}

export async function emitStartupStage(onStage, stage, facts = {}) {
  try {
    await onStage?.(stage, facts);
  } catch (error) {
    // error-policy: best-effort startup-stage transport cannot replace the Local Backend startup outcome
    recordElectronBestEffortFailure("core.startup-stage.publish", error);
  }
}

const CORE_LOG_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A rolling file for the Local Backend's stderr.
 *
 * Until this existed a packaged build attached no stderr listener at all once startup succeeded, so
 * everything the Local Backend reported about a refused command — the `thread start blocked: ...` lines, the
 * model gate's provider summary — was discarded. Diagnosing PPT Pro's "操作未完成" meant reading the
 * source rather than reading a log.
 *
 * Writes stop at the capacity. Node cannot rotate a validated pathname without a replacement race,
 * so preserving the bounded active generation takes precedence over retaining newer stderr.
 */
export function openLocalBackendLog(
  appLocalDataDir,
  redact = redactLocalBackendStartupMessage,
  hooks = {},
) {
  const requestedDataDirectory = path.resolve(appLocalDataDir);
  const requestedLogDirectory = path.join(requestedDataDirectory, "logs");
  let dataDirectory = null;
  let logDirectory = null;
  let dataDirectoryHandle = null;
  let logDirectoryHandle = null;
  let dataDirectoryIdentity = null;
  let logDirectoryIdentity = null;
  let file = path.join(requestedLogDirectory, "catalyst-core.log");
  let openedFile = null;
  let openedIdentity = null;
  let written = 0;
  let pendingBytes = 0;
  let accepting = true;

  const sameIdentity = (left, right) =>
    left.dev === right.dev && left.ino === right.ino;

  const inspectIdentity = (metadata) => ({
    dev: metadata.dev,
    ino: metadata.ino,
  });

  const requirePlatformGuarantees = () => {
    if (
      !Number.isInteger(constants.O_NOFOLLOW) ||
      constants.O_NOFOLLOW === 0 ||
      !Number.isInteger(constants.O_DIRECTORY) ||
      constants.O_DIRECTORY === 0
    ) {
      throw new Error(
        "Secure Local Backend log file operations are unavailable on this platform.",
      );
    }
  };

  const rejectSymlinkAncestors = async (candidate) => {
    const parsed = path.parse(candidate);
    let current = parsed.root;
    for (const segment of candidate
      .slice(parsed.root.length)
      .split(path.sep)
      .filter(Boolean)) {
      current = path.join(current, segment);
      const metadata = await lstat(current, { bigint: true });
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error("Unsafe Local Backend log directory ancestor.");
      }
    }
  };

  const openBoundDirectory = async (candidate) => {
    const handle = await openFile(
      candidate,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const [opened, named, canonical] = await Promise.all([
        handle.stat({ bigint: true }),
        lstat(candidate, { bigint: true }),
        realpath(candidate),
      ]);
      const ownedByCurrentUser =
        typeof process.getuid !== "function" ||
        opened.uid === BigInt(process.getuid());
      if (
        !opened.isDirectory() ||
        !named.isDirectory() ||
        named.isSymbolicLink() ||
        !ownedByCurrentUser ||
        !sameIdentity(opened, named) ||
        canonical !== candidate
      ) {
        throw new Error("Unsafe Local Backend log directory.");
      }
      return { handle, identity: inspectIdentity(opened) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  };

  const verifyBoundDirectory = async (
    candidate,
    handle,
    identity,
    requirePrivate = false,
  ) => {
    const [opened, named, canonical] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(candidate, { bigint: true }),
      realpath(candidate),
    ]);
    const ownedByCurrentUser =
      typeof process.getuid !== "function" ||
      opened.uid === BigInt(process.getuid());
    if (
      !opened.isDirectory() ||
      !named.isDirectory() ||
      named.isSymbolicLink() ||
      !ownedByCurrentUser ||
      !sameIdentity(identity, opened) ||
      !sameIdentity(identity, named) ||
      canonical !== candidate ||
      (requirePrivate &&
        process.platform !== "win32" &&
        (opened.mode & 0o077n) !== 0n)
    ) {
      throw new Error("Local Backend log parent directory identity changed.");
    }
  };

  const verifyParents = async () => {
    if (!dataDirectoryHandle || !logDirectoryHandle) {
      throw new Error("Local Backend log parent directories are not bound.");
    }
    await verifyBoundDirectory(
      dataDirectory,
      dataDirectoryHandle,
      dataDirectoryIdentity,
    );
    await verifyBoundDirectory(
      logDirectory,
      logDirectoryHandle,
      logDirectoryIdentity,
      true,
    );
  };

  const prepare = async () => {
    requirePlatformGuarantees();
    if (
      typeof appLocalDataDir !== "string" ||
      !path.isAbsolute(appLocalDataDir)
    ) {
      throw new Error("Local Backend app data directory must be absolute.");
    }
    dataDirectory = await realpath(requestedDataDirectory);
    if (dataDirectory !== requestedDataDirectory) {
      throw new Error(
        "Local Backend app data directory contains a symlink or reparse point.",
      );
    }
    await rejectSymlinkAncestors(dataDirectory);
    const boundData = await openBoundDirectory(dataDirectory);
    dataDirectoryHandle = boundData.handle;
    dataDirectoryIdentity = boundData.identity;
    await verifyBoundDirectory(
      dataDirectory,
      dataDirectoryHandle,
      dataDirectoryIdentity,
    );
    logDirectory = path.join(dataDirectory, "logs");
    try {
      await mkdir(logDirectory, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    await rejectSymlinkAncestors(logDirectory);
    const boundLogs = await openBoundDirectory(logDirectory);
    logDirectoryHandle = boundLogs.handle;
    logDirectoryIdentity = boundLogs.identity;
    await logDirectoryHandle.chmod(0o700);
    file = path.join(logDirectory, "catalyst-core.log");
    await verifyParents();
  };

  const inspectOwnedFile = async (candidate) => {
    await verifyParents();
    try {
      const inspected = await lstat(candidate, { bigint: true });
      const ownedByCurrentUser =
        typeof process.getuid !== "function" ||
        inspected.uid === BigInt(process.getuid());
      const result = {
        dev: inspected.dev,
        exists: true,
        ino: inspected.ino,
        valid:
          inspected.isFile() &&
          !inspected.isSymbolicLink() &&
          inspected.nlink === 1n &&
          ownedByCurrentUser,
      };
      await verifyParents();
      return result;
    } catch (error) {
      if (error?.code === "ENOENT") {
        await verifyParents();
        return { exists: false, valid: true };
      }
      throw error;
    }
  };

  const inspectOpenedFile = async (handle) => {
    await verifyParents();
    const [opened, named] = await Promise.all([
      handle.stat({ bigint: true }),
      inspectOwnedFile(file),
    ]);
    const ownedByCurrentUser =
      typeof process.getuid !== "function" ||
      opened.uid === BigInt(process.getuid());
    if (
      !named.exists ||
      !named.valid ||
      !opened.isFile() ||
      opened.nlink !== 1n ||
      !ownedByCurrentUser ||
      !sameIdentity(opened, named)
    ) {
      throw new Error("Unsafe Local Backend active log.");
    }
    await verifyParents();
    return { ...inspectIdentity(opened), size: Number(opened.size) };
  };

  const open = async () => {
    await hooks.beforeOpen?.();
    await verifyParents();
    const flags =
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_WRONLY |
      constants.O_NOFOLLOW;
    const handle = await openFile(file, flags, 0o600);
    let identity;
    try {
      identity = await inspectOpenedFile(handle);
    } catch (error) {
      await handle.close();
      throw error;
    }
    written = identity.size;
    if (written >= CORE_LOG_MAX_BYTES) {
      await handle.close();
      return false;
    }
    openedFile = handle;
    openedIdentity = identity;
    return true;
  };

  const closeFile = async () => {
    const closing = openedFile;
    openedFile = null;
    openedIdentity = null;
    if (!closing) return;
    await closing.close();
  };

  const append = async (line) => {
    if (!openedFile || !openedIdentity) return;
    const bytes = Buffer.byteLength(line);
    if (written + bytes > CORE_LOG_MAX_BYTES) {
      await closeFile();
      return;
    }
    if (!openedFile || !openedIdentity) return;
    await hooks.beforeAppend?.();
    let identity;
    try {
      identity = await inspectOpenedFile(openedFile);
    } catch (error) {
      await closeFile();
      throw error;
    }
    if (!sameIdentity(identity, openedIdentity)) {
      await closeFile();
      throw new Error(
        "Local Backend active log generation changed before append.",
      );
    }
    if (identity.size !== written) {
      await closeFile();
      throw new Error("Local Backend active log size changed before append.");
    }
    await verifyParents();
    const result = await openedFile.write(line);
    const after = await inspectOpenedFile(openedFile);
    if (
      !sameIdentity(after, openedIdentity) ||
      result.bytesWritten !== bytes ||
      after.size !== written + bytes
    ) {
      await closeFile();
      throw new Error("Local Backend active log changed during append.");
    }
    written += bytes;
  };

  const closeDirectories = async () => {
    const handles = [logDirectoryHandle, dataDirectoryHandle];
    logDirectoryHandle = null;
    dataDirectoryHandle = null;
    await Promise.all(handles.filter(Boolean).map((handle) => handle.close()));
  };

  const closeLogResources = async () => {
    const outcomes = await Promise.allSettled([
      closeFile(),
      closeDirectories(),
    ]);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        // error-policy: best-effort descriptor close cannot replace the original Local Backend log failure
        recordElectronBestEffortFailure("core-log.close", outcome.reason);
      }
    }
  };

  let operation = prepare()
    .then(open)
    .catch(async (error) => {
      await closeLogResources();
      // error-policy: best-effort Local Backend stderr persistence cannot prevent Local Backend startup
      recordElectronBestEffortFailure("core-log.open", error);
    });

  return {
    path: file,
    write(chunk) {
      if (!accepting) return;
      let line;
      let bytes;
      try {
        const message = redact(String(chunk).trimEnd());
        if (!message) return;
        line = `${new Date().toISOString()} ${message}\n`;
        bytes = Buffer.byteLength(line);
      } catch (error) {
        // error-policy: best-effort Local Backend stderr redaction failure drops only that diagnostic
        recordElectronBestEffortFailure("core-log.redact", error);
        return;
      }
      if (
        bytes > CORE_LOG_MAX_BYTES ||
        pendingBytes + bytes > CORE_LOG_MAX_BYTES
      )
        return;
      pendingBytes += bytes;
      operation = operation
        .then(() => append(line))
        .catch(async (error) => {
          await closeLogResources();
          // error-policy: best-effort Local Backend stderr persistence cannot terminate the live Local Backend session
          recordElectronBestEffortFailure("core-log.stream", error);
        })
        .finally(() => {
          pendingBytes -= bytes;
        });
    },
    close() {
      accepting = false;
      operation = operation
        .then(async () => {
          await closeFile();
          await closeDirectories();
        })
        .catch((error) => {
          // error-policy: best-effort Local Backend log close cannot replace shutdown completion
          recordElectronBestEffortFailure("core-log.close", error);
        });
      return operation;
    },
  };
}

export function captureStartupStderr(stream) {
  const chunks = [];
  let length = 0;
  const limit = 64 * 1024;
  const onData = (chunk) => {
    if (length >= limit) return;
    const remaining = limit - length;
    const bounded = chunk.subarray(0, remaining);
    chunks.push(bounded);
    length += bounded.length;
  };
  stream.on("data", onData);
  stream.resume();
  return {
    discard() {
      stream.off("data", onData);
    },
    report(log) {
      stream.off("data", onData);
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      // A Local Backend that never reached bootstrap leaves nothing else behind, so this goes to the file
      // as well — it is the only record of why the app would not start.
      log?.write(raw);
      const message = redactLocalBackendStartupMessage(raw);
      if (message) console.error(`[catalyst-core] ${message}`);
      return message;
    },
  };
}

export function emitStartupProgress(onProgress, payload) {
  try {
    onProgress?.(payload);
  } catch (error) {
    // error-policy: best-effort renderer progress cannot replace the Local Backend startup outcome
    recordElectronBestEffortFailure("core.startup-progress.publish", error);
  }
}

export function createLocalBackendStartupFailure(cause, stderr) {
  const message = cause instanceof Error ? cause.message : String(cause);
  const diagnostic = redactLocalBackendStartupMessage(stderr).trim();
  const failure = new Error(
    diagnostic ? `${message}\n${diagnostic}` : message,
    {
      cause,
    },
  );
  failure.localStoreRecoveryDomain = localStoreRecoveryDomain(diagnostic);
  return failure;
}

export function redactLocalBackendStartupMessage(value) {
  return String(value)
    .replace(
      /\b(authorization|desktopHostCapabilityToken|capability[_-]?token|token|api[_-]?key|secret|password)\s*([:=])\s*(?:Bearer\s+)?\S+/giu,
      "$1$2[REDACTED]",
    )
    .replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}
