import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export const WINDOW_ROLES = Object.freeze({
  MAIN_WORKBENCH: "main-workbench",
  OFFICE_BROWSER_RENDERER: "office-browser-renderer",
});

export const WINDOW_CAPABILITIES = Object.freeze({
  LOCAL_BACKEND_CUSTOMER_EVENT: "local-backend-customer-event",
  MODEL_PREPARATION_STATE: "model-preparation-state",
  RELOAD_ON_BACKEND_EXIT: "reload-on-backend-exit",
  STARTUP_PROGRESS: "startup-progress",
  UPDATE_STATE: "update-state",
});

const VALID_ROLES = new Set(Object.values(WINDOW_ROLES));
const VALID_CAPABILITIES = new Set(Object.values(WINDOW_CAPABILITIES));

export function createWindowCapabilityRegistry() {
  const registrations = new Map();

  const unregister = (window, registration) => {
    if (registrations.get(window) !== registration) return false;
    registrations.delete(window);
    window.off?.("closed", registration.onClosed);
    return true;
  };

  const liveRegistration = (window) => {
    const registration = registrations.get(window);
    if (!registration) return null;
    if (typeof window.isDestroyed === "function" && window.isDestroyed()) {
      unregister(window, registration);
      return null;
    }
    return registration;
  };

  return {
    register(window, { role, capabilities }) {
      if (!window || typeof window.once !== "function" || typeof window.isDestroyed !== "function") {
        throw new TypeError("Window registration requires a lifecycle-aware window.");
      }
      if (window.isDestroyed()) throw new Error("Destroyed windows cannot be registered.");
      if (!VALID_ROLES.has(role)) throw new Error("Unknown window role.");
      if (!Array.isArray(capabilities)) throw new TypeError("Window capabilities must be explicit.");
      const capabilitySet = new Set();
      for (const capability of capabilities) {
        if (!VALID_CAPABILITIES.has(capability)) throw new Error("Unknown window capability.");
        capabilitySet.add(capability);
      }
      if (registrations.has(window)) throw new Error("Window is already registered.");
      const registration = {
        role,
        capabilities: capabilitySet,
        onClosed: null,
      };
      registration.onClosed = () => unregister(window, registration);
      registrations.set(window, registration);
      window.once("closed", registration.onClosed);
      return () => unregister(window, registration);
    },
    roleOf(window) {
      return liveRegistration(window)?.role ?? null;
    },
    hasCapability(window, capability) {
      if (!VALID_CAPABILITIES.has(capability)) return false;
      return liveRegistration(window)?.capabilities.has(capability) ?? false;
    },
    windowsWithCapability(capability) {
      if (!VALID_CAPABILITIES.has(capability)) return [];
      const windows = [];
      for (const window of registrations.keys()) {
        if (liveRegistration(window)?.capabilities.has(capability)) windows.push(window);
      }
      return windows;
    },
  };
}

export function reloadLiveCapabilityWindows({
  registry,
  capability,
  reloadWindow,
}) {
  for (const window of registry.windowsWithCapability(capability)) {
    if (window.isDestroyed()) continue;
    try {
      reloadWindow(window);
    } catch (error) {
      // error-policy: best-effort failed window reload cannot block recovery of other live windows
      recordElectronBestEffortFailure("core.crash.reload", error);
    }
  }
}
