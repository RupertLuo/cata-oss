import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export const LOCAL_HTML_PREVIEW_PARTITION = "persist:local-html-preview";

const VIOLATION_CODES = Object.freeze({
  navigationBlocked: "guest_webview_navigation_blocked",
  unpairedAttach: "guest_webview_unpaired_attach",
  unsafePreferences: "guest_webview_unsafe_preferences",
  untrustedPartition: "guest_webview_untrusted_partition",
  untrustedUrl: "guest_webview_untrusted_url",
});

const UNSAFE_PARAM_NAMES = new Set([
  "allowpopups",
  "disablewebsecurity",
  "nodeintegration",
  "nodeintegrationinsubframes",
  "plugins",
  "preload",
  "webpreferences",
]);

export function createLocalHtmlGuestWebviewRules() {
  return Object.freeze([
    Object.freeze({
      id: "local-html-preview-file",
      partition: LOCAL_HTML_PREVIEW_PARTITION,
      allowsUrl: isFileHtmlUrl,
    }),
  ]);
}

export const DEFAULT_GUEST_WEBVIEW_RULES = createLocalHtmlGuestWebviewRules();

/**
 * Installs the main-process policy for Renderer-created Electron webview guests.
 * The caller must install it on the owning BrowserWindow webContents before loading the Renderer.
 */
export function installGuestWebviewPolicy({
  embedder,
  reportViolation = () => undefined,
  rules = DEFAULT_GUEST_WEBVIEW_RULES,
}) {
  if (!embedder?.on || !embedder?.removeListener) {
    throw new TypeError("A webContents-like embedder is required.");
  }
  const policyRules = normalizeRules(rules);
  const pendingRules = [];
  const bindings = new Map();

  const report = (code) => {
    try {
      reportViolation(code);
    } catch (error) {
      // error-policy: best-effort violation diagnostics cannot replace the authoritative guest rejection
      recordElectronBestEffortFailure("guest-webview.violation-report", error);
    }
  };

  const onWillAttach = (event, webPreferences = {}, params = {}) => {
    const requestedPartition = String(
      params.partition ?? webPreferences.partition ?? "",
    );
    const requestedUrl = String(params.src ?? "");
    const rule = policyRules.find(
      (candidate) =>
        candidate.partition === requestedPartition &&
        candidate.allowsUrl(requestedUrl),
    );

    const unsafePreferences = hasUnsafePreferenceRequest(params);
    hardenWebPreferences(webPreferences, rule?.partition ?? requestedPartition);
    // Optional Main-owned bridge. Renderer-supplied preload remains an unsafe request below.
    if (rule?.preload) webPreferences.preload = rule.preload;

    let violation = null;
    if (
      !policyRules.some(
        (candidate) => candidate.partition === requestedPartition,
      )
    ) {
      violation = VIOLATION_CODES.untrustedPartition;
    } else if (unsafePreferences) {
      violation = VIOLATION_CODES.unsafePreferences;
    } else if (!rule) {
      violation = VIOLATION_CODES.untrustedUrl;
    }

    if (violation) {
      event.preventDefault();
      report(violation);
      return;
    }
    pendingRules.push(rule);
  };

  const onDidAttach = (_event, guest) => {
    const rule = pendingRules.shift();
    if (!rule || !guest?.on || !guest?.removeListener) {
      report(VIOLATION_CODES.unpairedAttach);
      closeGuest(guest, rule);
      return;
    }

    let rejected = false;
    const rejectNavigation = (event) => {
      event?.preventDefault?.();
      if (rejected) return;
      rejected = true;
      report(VIOLATION_CODES.navigationBlocked);
      closeGuest(guest, rule);
    };
    const guardNavigation = (event) => {
      if (event?.isMainFrame === false) return;
      if (!rule.allowsUrl(event?.url)) rejectNavigation(event);
    };
    const onDestroyed = () => removeBinding(guest);

    guest.setWindowOpenHandler?.(() => ({ action: "deny" }));
    guest.on("will-frame-navigate", guardNavigation);
    guest.on("will-redirect", guardNavigation);
    guest.on("did-start-navigation", guardNavigation);
    guest.once?.("destroyed", onDestroyed);
    bindings.set(guest, { guardNavigation, onDestroyed });
  };

  const removeBinding = (guest) => {
    const binding = bindings.get(guest);
    if (!binding) return;
    bindings.delete(guest);
    guest.removeListener("will-frame-navigate", binding.guardNavigation);
    guest.removeListener("will-redirect", binding.guardNavigation);
    guest.removeListener("did-start-navigation", binding.guardNavigation);
    guest.removeListener("destroyed", binding.onDestroyed);
  };

  embedder.on("will-attach-webview", onWillAttach);
  embedder.on("did-attach-webview", onDidAttach);

  return {
    dispose() {
      embedder.removeListener("will-attach-webview", onWillAttach);
      embedder.removeListener("did-attach-webview", onDidAttach);
      pendingRules.length = 0;
      for (const guest of [...bindings.keys()]) removeBinding(guest);
    },
  };
}

function normalizeRules(rules) {
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new TypeError("At least one guest webview rule is required.");
  }
  return rules.map((rule) => {
    if (
      !rule ||
      typeof rule.id !== "string" ||
      !rule.id ||
      typeof rule.partition !== "string" ||
      !rule.partition ||
      typeof rule.allowsUrl !== "function"
    ) {
      throw new TypeError(
        "Guest webview rules require id, partition, and allowsUrl.",
      );
    }
    return rule;
  });
}

function hasUnsafePreferenceRequest(params) {
  for (const [rawName, value] of Object.entries(params)) {
    const name = rawName.toLowerCase();
    if (!UNSAFE_PARAM_NAMES.has(name)) continue;
    if (name === "preload" || name === "webpreferences") {
      if (typeof value !== "string" || value.trim() !== "") return true;
      continue;
    }
    if (value !== false && value !== "false" && value !== "" && value != null) {
      return true;
    }
  }
  return false;
}

function hardenWebPreferences(webPreferences, partition) {
  delete webPreferences.preload;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.nodeIntegrationInWorker = false;
  webPreferences.contextIsolation = true;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  webPreferences.plugins = false;
  if (partition) webPreferences.partition = partition;
}

function isFileHtmlUrl(value) {
  const url = parseUrl(value);
  if (
    !url ||
    url.protocol !== "file:" ||
    url.host ||
    url.username ||
    url.password
  )
    return false;
  try {
    return /\.html?$/iu.test(decodeURIComponent(url.pathname));
  } catch {
    return false;
  }
}

function parseUrl(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function closeGuest(guest, rule) {
  try {
    if (rule?.terminate) {
      if (guest && !guest.isDestroyed?.()) rule.terminate(guest);
      return;
    }
    if (guest && !guest.isDestroyed?.())
      guest.close?.({ waitForBeforeUnload: false });
  } catch (error) {
    // error-policy: best-effort guest shutdown cannot restore trust after the authoritative denial
    recordElectronBestEffortFailure("guest-webview.close", error);
  }
}
