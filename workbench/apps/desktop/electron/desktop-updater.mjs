const ACCOUNT_USER_ID = /^[A-Za-z0-9._:@-]{1,128}$/u;
const TRUSTED_UPDATE_HOSTS = new Set([
  "download.wisetokenai.com",
  "updates-api.wisetokenai.com",
]);
const UPDATE_WORK_CATEGORIES = new Set([
  "visibleTurn",
  "meetingCapture",
  "meetingJob",
  "automationRun",
  "transferWork",
  "hostFileWriter",
  "hostToolOperation",
  "unknown",
]);
const NATIVE_HANDOFF_TIMEOUT_MS = 10_000;

export async function readLocalBackendAccountSnapshot(requestLocalBackend) {
  try {
    const response = await requestLocalBackend({
      method: "GET",
      path: "/v1/snapshot",
      headers: [["accept", "application/json"]],
    });
    if (!response || response.status < 200 || response.status >= 300) return null;
    const value = JSON.parse(Buffer.from(response.body, "base64").toString("utf8"));
    const account = value?.account;
    const userId = account?.user?.id;
    if (
      account?.authenticated !== true
      || account?.access !== "active"
      || typeof userId !== "string"
      || !ACCOUNT_USER_ID.test(userId)
    ) return null;
    return userId;
  } catch (error) {
    // error-policy: best-effort account probing falls back to the public stable update channel
    recordElectronBestEffortFailure("desktop-update.account.read", error);
    return null;
  }
}

export async function resolveDesktopUpdateChannel({
  userId,
  audienceUrl,
  fetchImpl = fetch,
  timeoutMs = 5_000,
}) {
  if (typeof userId !== "string" || !ACCOUNT_USER_ID.test(userId)) return "stable";
  let url;
  try {
    url = new URL(audienceUrl);
    if (
      url.protocol !== "https:"
      || url.hostname !== "updates-api.wisetokenai.com"
      || url.pathname !== "/catalyst/desktop-update-audience"
      || url.username
      || url.password
      || url.search
      || url.hash
    ) return "stable";
    url.searchParams.set("user_id", userId);
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return "stable";
    const body = await response.json();
    if (
      !body
      || typeof body !== "object"
      || Array.isArray(body)
      || Object.keys(body).length !== 1
      || body.channel !== "internal"
    ) return "stable";
    return "internal";
  } catch (error) {
    // error-policy: best-effort audience lookup falls back to the public stable update channel
    recordElectronBestEffortFailure("desktop-update.audience.resolve", error);
    return "stable";
  }
}

export function electronBuilderFeedDirectory(updateResponse) {
  const packages = Array.isArray(updateResponse?.packageUrls)
    ? updateResponse.packageUrls
    : [];
  const yamlPackage = packages.find((entry) => (
    entry
    && typeof entry.package === "string"
    && entry.package.toLowerCase() === "yml"
    && typeof entry.url === "string"
  ));
  let url;
  try {
    url = new URL(yamlPackage?.url);
  } catch {
    throw new Error("FaynoSync returned an invalid Electron Builder YAML feed.");
  }
  if (
    url.protocol !== "https:"
    || !TRUSTED_UPDATE_HOSTS.has(url.hostname)
    || url.username
    || url.password
    || !url.pathname.toLowerCase().endsWith(".yml")
  ) {
    throw new Error("FaynoSync returned an invalid Electron Builder YAML feed.");
  }
  const directory = new URL(".", url);
  directory.search = "";
  directory.hash = "";
  return directory.toString();
}

export function createDesktopUpdaterCoordinator({
  updater,
  nativeUpdater,
  faynoClient,
  requestLocalBackend,
  fetchImpl = fetch,
  shutdownLocalBackend,
  deviceId,
  currentVersion,
  platform,
  arch,
  packaged,
  audienceUrl,
  initialPreferences = { automaticChecks: true, backgroundDownloads: true },
  getInstallReadiness = async () => ({ schemaVersion: 1, categories: [], complete: true }),
  confirmInstall = null,
  savePreferences = async (preferences) => preferences,
  recordEvent = () => {},
  now = () => performance.now(),
  beforeInstallShutdown = () => {},
  beforeQuitAndInstall = () => {},
  beforeNativeHandoff = () => {},
  onNativeHandoffUnknown = () => {},
  afterQuitAndInstallFailure = () => {},
  nativeHandoffTimeoutMs = NATIVE_HANDOFF_TIMEOUT_MS,
  owner = "updates",
  appName = "desktop",
}) {
  let state = { state: "idle" };
  let preferences = normalizePreferences(initialPreferences);
  let offeredVersion = null;
  let offeredReleaseNotes = null;
  let checkPromise = null;
  let confirmationPromise = null;
  let installPromise = null;
  let recoveryError = null;
  let nativeUpdateDownloaded = platform !== "darwin";
  let nativeUpdateRequested = false;
  let updaterDownloadCompleted = false;
  const listeners = new Set();

  updater.autoDownload = preferences.backgroundDownloads;
  updater.autoInstallOnAppQuit = false;
  updater.allowDowngrade = false;
  updater.disableDifferentialDownload = false;

  const publish = (next) => {
    state = Object.freeze({ ...next });
    for (const listener of listeners) listener({ ...state });
  };

  const resetDownloadReadiness = () => {
    nativeUpdateDownloaded = platform !== "darwin";
    nativeUpdateRequested = false;
    updaterDownloadCompleted = false;
  };
  updater.on("checking-for-update", () => {
    resetDownloadReadiness();
    publish({ state: "checking" });
  });
  updater.on("update-not-available", () => {
    resetDownloadReadiness();
    publish({ state: "idle" });
  });
  updater.on("update-available", (info) => {
    offeredVersion = safeVersion(info?.version, currentVersion);
    offeredReleaseNotes = safeReleaseNotes(info?.releaseNotes) ?? offeredReleaseNotes;
    resetDownloadReadiness();
    publish(updateVersionState("available", offeredVersion, offeredReleaseNotes));
  });
  updater.on("download-progress", (progress) => {
    const percent = Number.isFinite(progress?.percent)
      ? Math.max(0, Math.min(100, Math.floor(progress.percent)))
      : 0;
    publish({
      state: "downloading",
      ...updateVersionState("downloading", offeredVersion ?? currentVersion, offeredReleaseNotes),
      progressPercent: percent,
    });
  });
  updater.on("update-downloaded", (info) => {
    offeredVersion = safeVersion(info?.version, offeredVersion ?? currentVersion);
    updaterDownloadCompleted = true;
    if (platform === "darwin" && !nativeUpdateDownloaded && !nativeUpdateRequested) {
      nativeUpdateRequested = true;
      try {
        nativeUpdater.checkForUpdates();
      } catch {
        nativeUpdateRequested = false;
        publish({ state: "failed", retryable: true });
        return;
      }
    }
    // MacUpdater publishes this after opening its local ZIP proxy, before Squirrel has fetched it.
    // Waiting for Electron's native event keeps quitAndInstall on its immediate, cancellable-error path.
    if (nativeUpdateDownloaded) publish(updateVersionState("ready", offeredVersion, offeredReleaseNotes));
    else publish({
      ...updateVersionState("downloading", offeredVersion, offeredReleaseNotes),
      progressPercent: 100,
    });
  });
  nativeUpdater.on("update-downloaded", () => {
    nativeUpdateDownloaded = true;
    if (updaterDownloadCompleted) {
      publish(updateVersionState("ready", offeredVersion ?? currentVersion, offeredReleaseNotes));
    }
  });
  updater.on("error", () => {
    updaterDownloadCompleted = false;
    if (["ready", "confirming", "installing", "recovering", "handoffUnknown"].includes(state.state)) return;
    publish({ state: "failed", retryable: true });
  });

  const runCheck = async () => {
    if (!packaged) {
      publish({ state: "idle" });
      return;
    }
    try {
      publish({ state: "checking" });
      const userId = await readLocalBackendAccountSnapshot(requestLocalBackend);
      const channel = await resolveDesktopUpdateChannel({
        userId,
        audienceUrl,
        fetchImpl,
      });
      const result = await faynoClient.checkForUpdates({
        owner,
        appName,
        version: currentVersion,
        channel,
        platform,
        arch,
        deviceId,
      });
      if (result?.updateAvailable !== true) {
        publish({ state: "idle" });
        return;
      }
      offeredReleaseNotes = safeReleaseNotes(result.changelog);
      const feedUrl = electronBuilderFeedDirectory(result);
      updater.setFeedURL({ provider: "generic", url: feedUrl });
      await updater.checkForUpdates();
    } catch {
      publish({ state: "failed", retryable: true });
    }
  };

  return {
    status() {
      return { ...state };
    },
    preferences() {
      return { ...preferences };
    },
    async setPreferences(value) {
      if (installPromise || ["installing", "recovering", "handoffUnknown"].includes(state.state)) {
        throw new Error("Desktop update preferences are frozen during installation.");
      }
      const next = normalizePreferences(value);
      const saved = await savePreferences(next);
      preferences = normalizePreferences(saved);
      updater.autoDownload = preferences.backgroundDownloads;
      return { ...preferences };
    },
    checkAutomatically() {
      if (!preferences.automaticChecks) return Promise.resolve();
      return this.check();
    },
    check() {
      if (state.state === "available") return this.download();
      if (installPromise || [
        "downloading",
        "ready",
        "confirming",
        "installing",
        "recovering",
        "handoffUnknown",
      ].includes(state.state)) {
        return Promise.resolve();
      }
      if (checkPromise) return checkPromise;
      checkPromise = runCheck().finally(() => { checkPromise = null; });
      return checkPromise;
    },
    download() {
      if (state.state !== "available") {
        return Promise.reject(new Error("Desktop update is not available to download."));
      }
      publish({
        ...updateVersionState("downloading", offeredVersion ?? currentVersion, offeredReleaseNotes),
        progressPercent: 0,
      });
      return updater.downloadUpdate().catch((error) => {
        publish({ state: "failed", retryable: true });
        throw error;
      });
    },
    requestInstall() {
      if (confirmationPromise) return confirmationPromise;
      confirmationPromise = Promise.resolve().then(async () => {
        if (state.state !== "ready") {
          throw new Error("Desktop update is not ready to install.");
        }
        const readiness = normalizeReadiness(await getInstallReadiness());
        if (readiness.categories.length === 0) {
          recordEvent("updateReadiness", "succeeded", { code: "idle", count: 0 });
        } else {
          for (const entry of readiness.categories) {
            recordEvent("updateReadiness", "succeeded", {
              code: updateWorkCode(entry.category),
              count: entry.count,
            });
          }
        }
        publish({
          ...updateVersionState("confirming", offeredVersion ?? currentVersion, offeredReleaseNotes),
          readiness,
        });
        if (typeof confirmInstall === "function") {
          const accepted = await confirmInstall({ ...state, readiness });
          if (!accepted) {
            this.cancelInstall();
            return { ...state };
          }
          return this.restartAndInstall();
        }
        return { ...state, readiness: { ...readiness, categories: [...readiness.categories] } };
      }).finally(() => {
        confirmationPromise = null;
      });
      return confirmationPromise;
    },
    cancelInstall() {
      if (state.state !== "confirming") return false;
      recordEvent("updateConfirmation", "cancelled", { count: 1 });
      publish(updateVersionState("ready", offeredVersion ?? currentVersion, offeredReleaseNotes));
      return true;
    },
    onState(listener) {
      if (typeof listener !== "function") throw new Error("Update state listener is required.");
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    restartAndInstall() {
      if (installPromise) return installPromise;
      if (state.state !== "confirming") {
        return Promise.reject(new Error("Desktop update installation is not confirmed."));
      }
      recordEvent("updateConfirmation", "succeeded", { count: 1 });
      publish(updateVersionState("installing", offeredVersion ?? currentVersion, offeredReleaseNotes));
      const freezeStartedAt = safeNow(now);
      let installStage = "freeze";
      recordEvent("updateFreeze", "started", { count: 1 });
      installPromise = Promise.resolve()
        .then(() => beforeInstallShutdown())
        .then(() => {
          recordEvent("updateFreeze", "succeeded", {
            count: 1,
            durationMs: elapsedMs(freezeStartedAt, safeNow(now)),
          });
          installStage = "drain";
          recordEvent("updateDrain", "started", { count: 1 });
        })
        .then(() => shutdownLocalBackend())
        .then(() => {
          recordEvent("updateDrain", "succeeded", { count: 1 });
          installStage = "shutdown";
        })
        .then(() => beforeQuitAndInstall())
        .then(() => {
          recordEvent("updateShutdown", "succeeded", { count: 1 });
          installStage = "handoff";
        })
        .then(() => beforeNativeHandoff())
        .then(() => waitForNativeQuitHandoff({
          nativeUpdater,
          platform,
          updater,
          timeoutMs: nativeHandoffTimeoutMs,
        }))
        .then((handoff) => {
          if (handoff !== "handoffUnknown") return;
          recordEvent("updateShutdown", "failed", {
            code: "install_handoff_unknown",
            count: 1,
          });
          publish(updateVersionState(
            "handoffUnknown",
            offeredVersion ?? currentVersion,
            offeredReleaseNotes,
          ));
          try {
            onNativeHandoffUnknown();
          } catch (error) {
            // error-policy: best-effort handoff diagnostics cannot make an unknowable native quit safe to retry
            recordElectronBestEffortFailure("desktop-update.handoff-unknown", error);
          }
        })
        .catch(async (error) => {
          const eventName = installStage === "freeze"
            ? "updateFreeze"
            : installStage === "drain" ? "updateDrain" : "updateShutdown";
          recordEvent(eventName, "failed", {
            code: installStage === "handoff" ? "install_handoff_failed" : "operation_failed",
            count: 1,
          });
          recoveryError = error;
          publish(updateVersionState("recovering", offeredVersion ?? currentVersion, offeredReleaseNotes));
          try {
            await afterQuitAndInstallFailure(error);
            recoveryError = null;
            publish(updateVersionState("ready", offeredVersion ?? currentVersion, offeredReleaseNotes));
          } catch (recoveryError) {
            publish({ state: "failed", retryable: true, recoveryRequired: true });
            throw new AggregateError(
              [error, recoveryError],
              "Desktop update installation and recovery both failed.",
            );
          } finally {
            installPromise = null;
          }
          throw error;
        })
        .finally(() => {
          installPromise = null;
        });
      return installPromise;
    },
    async retryRecovery() {
      if (state.state !== "failed" || state.recoveryRequired !== true || !recoveryError) {
        throw new Error("Desktop update recovery is not available.");
      }
      publish(updateVersionState("recovering", offeredVersion ?? currentVersion, offeredReleaseNotes));
      try {
        await afterQuitAndInstallFailure(recoveryError);
        recoveryError = null;
        publish(updateVersionState("ready", offeredVersion ?? currentVersion, offeredReleaseNotes));
      } catch (error) {
        publish({ state: "failed", retryable: true, recoveryRequired: true });
        throw error;
      }
    },
  };
}

function waitForNativeQuitHandoff({ nativeUpdater, platform, updater, timeoutMs }) {
  // quitAndInstall returns void. Only Electron's native handoff proves that the app may remain frozen;
  // an updater error means the host is still alive and must run the caller's recovery transaction.
  return new Promise((resolve, reject) => {
    let settled = false;
    let quitCallReturned = false;
    let timer = null;
    const cleanup = () => {
      nativeUpdater.off("before-quit-for-update", onHandoff);
      updater.off("error", onError);
      if (timer !== null) clearTimeout(timer);
    };
    const settle = (operation, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      operation(value);
    };
    const onHandoff = () => settle(resolve, "handoff");
    const onError = (error) => {
      // NSIS starts the installer asynchronously, then BaseUpdater schedules a synthetic handoff.
      // Once quitAndInstall has returned, that handoff cannot be cancelled safely in this process.
      if (platform === "win32" && quitCallReturned) return;
      settle(
        reject,
        error instanceof Error ? error : new Error("Desktop update installation failed."),
      );
    };
    nativeUpdater.once("before-quit-for-update", onHandoff);
    updater.once("error", onError);
    try {
      updater.quitAndInstall(false, true);
      quitCallReturned = true;
    } catch (error) {
      return onError(error);
    }
    timer = setTimeout(() => {
      if (platform === "win32" && quitCallReturned) {
        settle(resolve, "handoffUnknown");
        return;
      }
      settle(reject, new Error("Desktop update native quit handoff timed out."));
    }, timeoutMs);
    timer.unref?.();
  });
}

function safeVersion(value, fallback) {
  return typeof value === "string" && /^[0-9A-Za-z.+-]{1,64}$/u.test(value)
    ? value
    : fallback;
}

function updateVersionState(state, version, releaseNotes) {
  return {
    state,
    version,
    ...(releaseNotes ? { releaseNotes } : {}),
  };
}

function safeReleaseNotes(value) {
  const text = typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.map((entry) => entry?.note).filter((entry) => typeof entry === "string").join("\n")
      : "";
  if (!text || /[<>]/u.test(text) || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) return null;
  const normalized = text.replace(/\r\n?/gu, "\n").trim();
  return normalized ? normalized.slice(0, 4_000) : null;
}

function normalizePreferences(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid desktop update preferences.");
  }
  if (typeof value.automaticChecks !== "boolean" || typeof value.backgroundDownloads !== "boolean") {
    throw new TypeError("Invalid desktop update preferences.");
  }
  return {
    automaticChecks: value.automaticChecks,
    backgroundDownloads: value.backgroundDownloads,
  };
}

function normalizeReadiness(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1) {
    return { schemaVersion: 1, complete: false, categories: [{ category: "unknown", count: 1 }] };
  }
  const categories = Array.isArray(value.categories)
    ? value.categories.flatMap((entry) => (
        entry
        && typeof entry === "object"
        && UPDATE_WORK_CATEGORIES.has(entry.category)
        && Number.isSafeInteger(entry.count)
        && entry.count > 0
        && entry.count <= 1_000_000
          ? [{ category: entry.category, count: entry.count }]
          : []
      )).slice(0, 16)
    : [];
  if (categories.length !== value.categories?.length) {
    return { schemaVersion: 1, complete: false, categories: [{ category: "unknown", count: 1 }] };
  }
  return { schemaVersion: 1, complete: value.complete === true, categories };
}

function updateWorkCode(category) {
  return ({
    visibleTurn: "visible_turn",
    meetingCapture: "meeting_capture",
    meetingJob: "meeting_job",
    automationRun: "automation_run",
    transferWork: "transfer_work",
    hostFileWriter: "host_file_writer",
    hostToolOperation: "host_tool_operation",
    unknown: "unknown",
  })[category] ?? "unknown";
}

function safeNow(now) {
  try {
    const value = now();
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function elapsedMs(startedAt, finishedAt) {
  if (startedAt === null || finishedAt === null) return null;
  return Math.max(0, Math.min(86_400_000, Math.floor(finishedAt - startedAt)));
}
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";
