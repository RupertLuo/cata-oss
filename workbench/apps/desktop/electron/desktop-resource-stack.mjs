// Boundary: one Electron Host generation's acquired resources and reverse-order cleanup.

export function createDesktopResourceStack({
  generation,
  onReleaseError = () => {},
} = {}) {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error("Desktop resource generation must be a positive safe integer.");
  }

  const resources = [];
  let phase = "accepting";
  let shutdownPromise = null;

  const notifyReleaseError = (name, error) => {
    try {
      onReleaseError(name, error);
      return null;
    } catch (reportingError) {
      return reportingError;
    }
  };

  const releaseEntry = async (entry, reason) => {
    if (!entry.active) return;
    entry.active = false;
    try {
      await entry.release(reason);
    } catch (error) {
      entry.active = true;
      // The reporting callback is explicitly non-authoritative: the resource rejection below
      // remains the only terminal result even when the callback itself cannot accept it.
      notifyReleaseError(entry.name, error);
      throw error;
    }
  };

  return {
    generation,
    accepting() {
      return phase === "accepting";
    },
    phase() {
      return phase;
    },
    assertAccepting(operation) {
      if (phase !== "accepting") {
        throw new Error(`Desktop Host generation is unavailable during shutdown: ${operation}.`);
      }
    },
    seal() {
      if (phase === "accepting") phase = "closing";
    },
    register(name, release) {
      if (phase !== "accepting") {
        throw new Error(`Desktop resource cannot be acquired after shutdown started: ${name}.`);
      }
      if (typeof name !== "string" || name.length === 0 || typeof release !== "function") {
        throw new Error("Desktop resource registration is invalid.");
      }
      const entry = { active: true, name, release };
      resources.push(entry);
      return {
        async release(reason = "released") {
          await releaseEntry(entry, reason);
        },
      };
    },
    shutdown(reason = "shutdown") {
      if (shutdownPromise) return shutdownPromise;
      if (phase === "accepting") phase = "closing";
      const owned = [...resources].reverse();
      shutdownPromise = (async () => {
        const failures = [];
        for (const entry of owned) {
          const outcome = await releaseEntry(entry, reason).then(
            () => ({ ok: true }),
            (error) => { return { ok: false, error }; },
          );
          if (!outcome.ok) failures.push(outcome.error);
        }
        if (failures.length > 0) {
          throw new AggregateError(failures, "Desktop resource cleanup was incomplete.");
        }
        phase = "closed";
      })().catch((error) => {
        shutdownPromise = null;
        throw error;
      });
      return shutdownPromise;
    },
  };
}
