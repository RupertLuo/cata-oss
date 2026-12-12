import { randomUUID } from "node:crypto";

const FALLBACK_PREFERENCES = Object.freeze({
  automaticChecks: false,
  backgroundDownloads: false,
});

export async function loadUpdateStartupConfig({
  load,
  timeoutMs = 5_000,
  randomId = randomUUID,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onDegraded = () => undefined,
} = {}) {
  if (
    typeof load !== "function"
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 1
  ) {
    throw new TypeError("Update startup configuration is invalid.");
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimer(
      () => reject(new Error("Update startup configuration timed out.")),
      timeoutMs,
    );
    timer?.unref?.();
  });
  try {
    const value = await Promise.race([Promise.resolve().then(load), timeout]);
    if (
      !value
      || typeof value.deviceId !== "string"
      || typeof value.preferencesStore?.read !== "function"
      || typeof value.preferencesStore?.write !== "function"
    ) {
      throw new Error("Update startup configuration is incomplete.");
    }
    return { ...value, status: "configured" };
  } catch (error) {
    try {
      onDegraded(error);
    } catch {
      /* diagnostics cannot block Workbench startup */
    }
    const preferencesStore = {
      read: () => ({ ...FALLBACK_PREFERENCES }),
      write: (preferences) => ({ ...preferences }),
    };
    return {
      deviceId: randomId(),
      preferencesStore,
      status: "degraded",
    };
  } finally {
    clearTimer(timer);
  }
}

export function createUnavailableDesktopUpdater({ preferencesStore }) {
  if (
    typeof preferencesStore?.read !== "function"
    || typeof preferencesStore?.write !== "function"
  ) {
    throw new TypeError("Unavailable updater preferences store is invalid.");
  }
  const state = Object.freeze({ state: "failed", retryable: true });
  const unavailable = async () => {
    throw new Error("Desktop updater is unavailable for this session.");
  };
  return {
    status: () => ({ ...state }),
    check: async () => ({ ...state }),
    checkAutomatically: async () => ({ ...state }),
    download: unavailable,
    requestInstall: unavailable,
    cancelInstall: async () => ({ ...state }),
    retryRecovery: unavailable,
    preferences: () => preferencesStore.read(),
    setPreferences: (preferences) => preferencesStore.write(preferences),
    onState: () => () => undefined,
    installOnQuit: () => false,
  };
}
