import { randomUUID } from "node:crypto";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const QCC_SESSION = "followed-companies-qcc";
const QCC_SURFACE = "user-browser";
const QCC_WINDOW_MODE = "background";
const QCC_COMMAND_TIMEOUT_MS = 18_000;
const OWNER_NAMESPACE = /^[A-Za-z0-9_-]{1,128}$/u;
export const BROWSER_MACHINE_PARTITION = "persist:catalyst-opencli-machine-v2";
const PRODUCT_ACCOUNT_AUTHORITY_MUTATIONS = new Set([
  "/v1/account/login",
  "/v1/account/logout",
  "/v1/account/redeem",
  "/v1/account/refresh",
  "/v1/account/register",
]);

export function isProductAccountAuthorityMutation(descriptor) {
  if (String(descriptor?.method || "").toUpperCase() !== "POST"
      || typeof descriptor?.path !== "string") return false;
  try {
    const url = new URL(descriptor.path, "http://local-backend.invalid");
    return url.origin === "http://local-backend.invalid"
      && PRODUCT_ACCOUNT_AUTHORITY_MUTATIONS.has(url.pathname);
  } catch {
    return false;
  }
}

export function qccPartitionName(ownerNamespaceId) {
  if (typeof ownerNamespaceId !== "string" || !OWNER_NAMESPACE.test(ownerNamespaceId)) return null;
  return `persist:catalyst-qcc-${ownerNamespaceId}`;
}

export function createScopedBrowserCommandDispatcher({ qccManagerProvider, defaultHostProvider }) {
  return (command) => command?.session === QCC_SESSION
    ? qccManagerProvider().dispatch(command)
    : defaultHostProvider().dispatchCommand(command);
}

export async function readQccBrowserAuthority(requestDesktopLocalBackend) {
  try {
    const response = await requestDesktopLocalBackend({
      method: "GET",
      path: "/v1/desktop/qcc-browser/authority",
      headers: [["accept", "application/json"]],
    });
    if (!response || response.status < 200 || response.status >= 300) return null;
    const value = JSON.parse(Buffer.from(response.body, "base64").toString("utf8"));
    return exactAuthority(value);
  } catch {
    // error-policy: expected-failure unavailable or malformed authority keeps QCC fail-closed
    return null;
  }
}

export function createQccBrowserPartitionManager({
  authorityProvider,
  createBrowserHost,
  fromPartition,
  hideDefaultSurface = () => {},
  createHandle = randomUUID,
  commandTimeoutMs = QCC_COMMAND_TIMEOUT_MS,
} = {}) {
  if (typeof authorityProvider !== "function"
      || typeof createBrowserHost !== "function"
      || typeof fromPartition !== "function"
      || !Number.isFinite(commandTimeoutMs)
      || commandTimeoutMs < 1) {
    throw new TypeError("QCC browser partition manager dependencies are required.");
  }
  const owners = new Map();
  const retired = new Set();
  let active = null;
  let currentAuthority = null;
  let generation = 0;
  let showSequence = 0;
  let stopped = false;
  let surfaceHandle = null;

  function suspendActive() {
    surfaceHandle = null;
    if (!active) return;
    if (active.inFlight > 0) {
      active.host.close({ session: QCC_SESSION });
    } else {
      active.host.suspend(QCC_SESSION);
    }
    active = null;
  }

  function invalidate() {
    if (stopped) return;
    generation += 1;
    showSequence += 1;
    surfaceHandle = null;
    active = null;
    currentAuthority = null;
    for (const entry of owners.values()) {
      entry.host.stop();
      if (entry.inFlight > 0) retired.add(entry);
    }
    owners.clear();
  }

  function ownerHost(authority) {
    if (stopped) return null;
    let entry = owners.get(authority.ownerNamespaceId);
    if (!entry) {
      const partition = qccPartitionName(authority.ownerNamespaceId);
      if (!partition) return null;
      entry = {
        host: createBrowserHost({ electronSession: fromPartition(partition) }),
        inFlight: 0,
        ownerNamespaceId: authority.ownerNamespaceId,
        partition,
      };
      owners.set(authority.ownerNamespaceId, entry);
    }
    return entry;
  }

  function activate(authority) {
    if (currentAuthority && !sameAuthority(currentAuthority, authority)) {
      invalidate();
      return null;
    }
    if (active && sameAuthority(active.authority, authority)) return active;
    suspendActive();
    const entry = ownerHost(authority);
    if (!entry) return null;
    entry.authority = authority;
    active = entry;
    currentAuthority = authority;
    return active;
  }

  async function show(bounds) {
    if (stopped) return { ready: false };
    const expectedGeneration = generation;
    const expectedShowSequence = ++showSequence;
    const authority = await authorityProvider();
    if (!authority
        || expectedGeneration !== generation
        || expectedShowSequence !== showSequence) return { ready: false };
    const entry = activate(authority);
    if (!entry
        || expectedGeneration !== generation
        || expectedShowSequence !== showSequence) return { ready: false };
    const confirmed = await authorityProvider();
    if (expectedShowSequence !== showSequence) return { ready: false };
    if (!sameAuthority(authority, confirmed)) {
      if (expectedGeneration === generation) invalidate();
      return { ready: false };
    }
    if (expectedGeneration !== generation) {
      if (active === entry) suspendActive();
      return { ready: false };
    }
    hideDefaultSurface();
    entry.host.show({
      bounds,
      session: QCC_SESSION,
      surface: QCC_SURFACE,
      windowMode: QCC_WINDOW_MODE,
    });
    if (expectedGeneration !== generation
        || expectedShowSequence !== showSequence
        || active !== entry) {
      return { ready: false };
    }
    const handle = createHandle();
    if (!validHandle(handle)) {
      entry.host.hide(QCC_SESSION, { force: true });
      surfaceHandle = null;
      return { ready: false };
    }
    surfaceHandle = handle;
    return { ready: true, handle };
  }

  function resize(handle, bounds) {
    if (!activeHandle(handle)) return { ready: false };
    active.host.resize(QCC_SESSION, bounds);
    return { ready: true, handle };
  }

  function hide(handle) {
    if (!activeHandle(handle)) return { ready: false };
    active.host.hide(QCC_SESSION, { force: true });
    surfaceHandle = null;
    return { ready: true };
  }

  function hideVisible() {
    showSequence += 1;
    surfaceHandle = null;
    if (active) active.host.hide(QCC_SESSION, { force: true });
  }

  function setZoom(handle, factor) {
    if (!activeHandle(handle)) return { ready: false };
    active.host.setZoom(QCC_SESSION, factor);
    return { ready: true, handle };
  }

  async function dispatch(command) {
    const requestedScope = exactAuthority(command?.browserScope);
    if (!qccCommand(command) || !requestedScope) return scopedFailure(command, requestedScope);
    const expectedGeneration = generation;
    const authority = await authorityProvider();
    if (!sameAuthority(requestedScope, authority) || expectedGeneration !== generation) {
      return scopedFailure(command, requestedScope);
    }
    const entry = activate(authority);
    if (!entry || expectedGeneration !== generation) return scopedFailure(command, requestedScope);
    entry.inFlight += 1;
    try {
      return await withTimeout((async () => {
        let result = null;
        try {
          result = await entry.host.dispatchCommand(command);
        } catch (error) {
          // error-policy: best-effort closed stale-page diagnostics accompany a scope-bound failure
          recordElectronBestEffortFailure("qcc.browser.dispatch", error);
        }
        const confirmed = await authorityProvider();
        if (!sameAuthority(requestedScope, confirmed)) {
          if (expectedGeneration === generation) invalidate();
          return scopedFailure(command, requestedScope);
        }
        if (expectedGeneration !== generation || active !== entry || !result) {
          return scopedFailure(command, requestedScope);
        }
        return { ...result, browserScope: requestedScope };
      })(), commandTimeoutMs);
    } catch (error) {
      // error-policy: best-effort timeout diagnostics accompany the authoritative scope-bound failure
      recordElectronBestEffortFailure("qcc.browser.timeout", error);
      if (expectedGeneration === generation) invalidate();
      return scopedFailure(command, requestedScope);
    } finally {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      if (entry.inFlight === 0) retired.delete(entry);
    }
  }

  function stop() {
    if (stopped) return;
    invalidate();
    stopped = true;
  }

  function activeWorkCount() {
    return (surfaceHandle ? 1 : 0)
      + [...owners.values(), ...retired].reduce((count, entry) => count + entry.inFlight, 0);
  }

  function activeHandle(handle) {
    return active && validHandle(handle) && handle === surfaceHandle;
  }

  return {
    activeWorkCount,
    dispatch,
    hide,
    hideVisible,
    invalidate,
    resize,
    setZoom,
    show,
    stop,
  };
}

function exactAuthority(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== [
    "accountEpoch",
    "ownerNamespaceId",
    "serviceInstanceId",
  ].join(",")) return null;
  if (typeof value.serviceInstanceId !== "string"
      || !value.serviceInstanceId
      || value.serviceInstanceId.length > 128
      || value.serviceInstanceId.includes("\0")
      || !Number.isSafeInteger(value.accountEpoch)
      || value.accountEpoch <= 0
      || typeof value.ownerNamespaceId !== "string"
      || !OWNER_NAMESPACE.test(value.ownerNamespaceId)) return null;
  return {
    serviceInstanceId: value.serviceInstanceId,
    accountEpoch: value.accountEpoch,
    ownerNamespaceId: value.ownerNamespaceId,
  };
}

function sameAuthority(left, right) {
  return Boolean(left && right
    && left.serviceInstanceId === right.serviceInstanceId
    && left.accountEpoch === right.accountEpoch
    && left.ownerNamespaceId === right.ownerNamespaceId);
}

function qccCommand(command) {
  return command
    && typeof command === "object"
    && !["accountId", "ownerNamespaceId", "partition"].some((key) => Object.hasOwn(command, key))
    && command.session === QCC_SESSION
    && command.surface === QCC_SURFACE
    && command.windowMode === QCC_WINDOW_MODE;
}

function scopedFailure(command, browserScope) {
  return {
    id: command?.id,
    ok: false,
    error: "QCC browser authority is unavailable.",
    session: QCC_SESSION,
    surface: QCC_SURFACE,
    window_mode: QCC_WINDOW_MODE,
    ...(browserScope ? { browserScope } : {}),
  };
}

function validHandle(value) {
  return typeof value === "string" && value.length >= 16 && value.length <= 128 && !value.includes("\0");
}

function withTimeout(operation, timeoutMs) {
  let timer;
  return Promise.race([
    operation,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("QCC browser command timed out.")), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}
