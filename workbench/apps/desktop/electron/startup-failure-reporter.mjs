import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const STRUCTURED_DIAGNOSTIC = Symbol("catalyst.structuredStartupDiagnostic");
const CHILD_REASONS = new Set([
  "abnormal-exit",
  "clean-exit",
  "crashed",
  "integrity-failure",
  "killed",
  "launch-failed",
  "oom",
]);

// Fatal hooks precede data-root resolution. Main injects persistence only after the authoritative
// root exists; earlier failures show a native support code without creating a second diagnostics
// store that could mix evidence from different customer roots.
export function installEarlyFailureGuards({
  process: processTarget = globalThis.process,
  report = async () => false,
  notifyFailure = () => undefined,
  terminate = (code) => processTarget.exit(code),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let handling = null;
  let terminating = false;
  let terminated = false;
  const terminateOnce = () => {
    if (terminated) return;
    terminated = true;
    terminate(1);
  };
  const handle = (error, phase) => {
    if (handling) return handling;
    handling = (async () => {
      let persisted = false;
      try {
        persisted = (await report(error, phase)) === true;
      } catch (reportError) {
        // error-policy: best-effort failure persistence cannot replace the original failure
        recordElectronBestEffortFailure("startup.failure.persist", reportError);
      }
      try {
        await notifyFailure({ error, persisted, phase });
      } catch (notificationError) {
        // error-policy: best-effort native notification cannot replace the original failure
        recordElectronBestEffortFailure(
          "startup.failure.notify",
          notificationError,
        );
      }
    })();
    return handling;
  };
  const onFatal = (error, phase) => {
    if (terminating) return;
    terminating = true;
    const deadline = setTimer(terminateOnce, 5_000);
    deadline?.unref?.();
    void handle(error, phase).finally(() => {
      clearTimer(deadline);
      terminateOnce();
    });
  };
  const onException = (error) => onFatal(error, "uncaughtException");
  const onRejection = (reason) => onFatal(reason, "unhandledRejection");
  processTarget.on("uncaughtException", onException);
  processTarget.on("unhandledRejection", onRejection);
  return {
    dispose() {
      processTarget.off("uncaughtException", onException);
      processTarget.off("unhandledRejection", onRejection);
    },
    handle,
  };
}

export function isBlockingChildProcessLoss(details) {
  return (
    details?.reason === "launch-failed"
    || details?.reason === "integrity-failure"
  );
}

export function createStartupDiagnosticError(message, facts = {}) {
  const error = new Error(message);
  const reason =
    typeof facts?.reason === "string" && CHILD_REASONS.has(facts.reason)
      ? facts.reason
      : undefined;
  const exitCode = safeIntegerFact(facts?.exitCode);
  const signal =
    typeof facts?.signal === "string"
    && /^[A-Z][A-Z0-9_-]{0,31}$/u.test(facts.signal)
      ? facts.signal
      : undefined;
  const code = safeSystemCode(facts?.code ?? facts?.errno);
  const supportCode = validSupportCode(facts?.supportCode)
    ? facts.supportCode
    : undefined;
  if (reason) error.reason = reason;
  if (exitCode !== undefined) error.exitCode = exitCode;
  if (signal) error.signal = signal;
  if (code !== undefined) error.code = code;
  if (supportCode) error.supportCode = supportCode;
  Object.defineProperty(error, STRUCTURED_DIAGNOSTIC, { value: true });
  return error;
}

function validSupportCode(value) {
  return typeof value === "string" && /^CAT-[A-Z0-9-]{1,60}$/u.test(value);
}

function safeIntegerFact(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d{1,20}$/u.test(value)) return value;
  return undefined;
}

function safeSystemCode(value) {
  const integer = safeIntegerFact(value);
  if (integer !== undefined) return integer;
  return typeof value === "string" && /^[A-Z][A-Z0-9_-]{0,63}$/u.test(value)
    ? value
    : undefined;
}
