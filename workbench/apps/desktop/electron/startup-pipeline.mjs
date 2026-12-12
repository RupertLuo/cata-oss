export const STARTUP_PHASES = Object.freeze([
  "preAppInit",
  "appConfig",
  "windowBringup",
  "backendBringup",
  "rendererReady",
  "postReady",
]);

const PHASE_INDEX = new Map(
  STARTUP_PHASES.map((phase, index) => [phase, index]),
);

export class StartupStepTimeoutError extends Error {
  constructor(stepId, phase, timeoutMs) {
    super(`Startup step ${stepId} timed out after ${timeoutMs} ms.`);
    this.name = "StartupStepTimeoutError";
    this.phase = phase;
    this.stepId = stepId;
    this.supportCode = "CAT-STARTUP-STEP-TIMEOUT";
    this.timeoutMs = timeoutMs;
  }
}

export function createStartupPipeline({
  onEvent = () => undefined,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const completed = new Set();
  const running = new Map();
  let highestPhase = -1;
  let failed = false;

  function runStep({
    id,
    phase,
    dependsOn = [],
    critical = false,
    timeoutMs,
    run,
  }) {
    validateStep({ id, phase, dependsOn, critical, timeoutMs, run });
    if (failed) throw new Error("Startup pipeline is already failed.");
    if (completed.has(id))
      throw new Error(`Startup step ${id} already completed.`);
    if (running.has(id)) return running.get(id);
    for (const dependency of dependsOn) {
      if (!completed.has(dependency)) {
        throw new Error(
          `Startup step ${id} is missing dependency ${dependency}.`,
        );
      }
    }
    const phaseIndex = PHASE_INDEX.get(phase);
    if (phaseIndex < highestPhase) {
      throw new Error(`Startup phase ${phase} cannot run after a later phase.`);
    }
    highestPhase = phaseIndex;
    onEvent({
      type: "started",
      id,
      phase,
      critical,
      timeoutMs: timeoutMs ?? null,
    });

    const operation = Promise.resolve().then(run);
    const timed =
      timeoutMs === undefined
        ? operation
        : withTimeout(
            operation,
            timeoutMs,
            () => new StartupStepTimeoutError(id, phase, timeoutMs),
            {
              setTimer,
              clearTimer,
            },
          );
    const settled = timed
      .then(
        (value) => {
          completed.add(id);
          onEvent({
            type: "completed",
            id,
            phase,
            critical,
            timeoutMs: timeoutMs ?? null,
          });
          return value;
        },
        (error) => {
          if (critical) failed = true;
          onEvent({
            type: "failed",
            id,
            phase,
            critical,
            timeoutMs: timeoutMs ?? null,
            code: error?.supportCode ?? "CAT-STARTUP-STEP-FAILED",
          });
          throw error;
        },
      )
      .finally(() => running.delete(id));
    running.set(id, settled);
    return settled;
  }

  return {
    completed: (id) => completed.has(id),
    failed: () => failed,
    runStep,
    waitFor(id) {
      if (completed.has(id)) return Promise.resolve();
      const operation = running.get(id);
      if (operation) return operation;
      return Promise.reject(new Error(`Startup step ${id} has not started.`));
    },
  };
}

function validateStep({ id, phase, dependsOn, critical, timeoutMs, run }) {
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(id)) {
    throw new TypeError("Startup step ID is invalid.");
  }
  if (!PHASE_INDEX.has(phase)) throw new TypeError("Startup phase is invalid.");
  if (
    !Array.isArray(dependsOn)
    || dependsOn.some((dependency) => typeof dependency !== "string")
  ) {
    throw new TypeError("Startup step dependencies are invalid.");
  }
  if (typeof run !== "function")
    throw new TypeError("Startup step operation is invalid.");
  if (critical && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
    throw new TypeError("Critical startup steps require a positive timeout.");
  }
  if (
    timeoutMs !== undefined
    && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
  ) {
    throw new TypeError("Startup step timeout is invalid.");
  }
}

function withTimeout(
  operation,
  timeoutMs,
  createError,
  { setTimer, clearTimer },
) {
  return new Promise((resolve, reject) => {
    const timer = setTimer(() => reject(createError()), timeoutMs);
    operation.then(
      (value) => {
        clearTimer(timer);
        resolve(value);
      },
      (error) => {
        clearTimer(timer);
        reject(error);
      },
    );
  });
}
