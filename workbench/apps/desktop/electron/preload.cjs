// Boundary: Electron preload bridge; exposes only allowlisted desktop-host capabilities to the Renderer.

const { contextBridge, ipcRenderer, webUtils } = require("electron");
const FILE_IMPORT_CHUNK_BYTES = 256 * 1024;

// Sandboxed Electron preloads run in a restricted CommonJS environment that cannot load local
// relative modules from app.asar. Keep this bridge in the preload entry itself so a packaged build
// cannot lose the entire catalystDesktop API while trying to resolve a helper module.
function createDesktopUpdatePreloadBridge(renderer) {
  return {
    status: () => renderer.invoke("update:status"),
    check: () => renderer.invoke("update:check"),
    download: () => renderer.invoke("update:download"),
    requestInstall: () => renderer.invoke("update:request-install"),
    cancelInstall: () => renderer.invoke("update:cancel-install"),
    retryRecovery: () => renderer.invoke("update:retry-recovery"),
    preferences: () => renderer.invoke("update:preferences"),
    setPreferences: (preferences) =>
      renderer.invoke("update:set-preferences", preferences),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      renderer.on("update:state", listener);
      return () => renderer.removeListener("update:state", listener);
    },
  };
}

const RENDERER_OBSERVABILITY_EVENTS = new Set([
  "rendererBootstrap",
  "snapshotHydrate",
  "activeThreadHydrate",
  "eventReplay",
  "businessReady",
  "resync",
  "rendererLongTask",
]);
const RENDERER_OBSERVABILITY_OUTCOMES = new Set([
  "started",
  "succeeded",
  "failed",
  "timeout",
  "resync",
  "stale",
]);
const RENDERER_OBSERVABILITY_KEYS = new Set([
  "schemaVersion",
  "name",
  "outcome",
  "durationMs",
  "count",
]);
const MAX_RENDERER_OBSERVABILITY_DURATION_MS = 24 * 60 * 60 * 1_000;
const MAX_RENDERER_OBSERVABILITY_COUNT = 1_000_000;
const MAX_ATTACHMENT_COUNT = 32;
const ATTACHMENT_FALLBACK_DEFAULTS = Object.freeze({
  maxQueuedCount: 32,
});
const NAVIGATION_TOKEN = /^[A-Za-z0-9._-]{16,128}$/u;

function boundedInteger(value, maximum) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= maximum
  );
}

function attachmentAdmissionFailure(kind) {
  const failures = {
    count: {
      action: "Remove attachments until no more than 32 remain.",
      code: "attachment_count_limit_exceeded",
      message: "No more than 32 attachments can be selected at once.",
    },
    item: {
      action: "Select the file again and retry.",
      code: "attachment_import_invalid",
      message: "The attachment metadata is invalid.",
    },
    overloaded: {
      action: "Wait for current attachment work to finish, then retry.",
      code: "attachment_admission_overloaded",
      message: "Attachment inspection is busy. Try again shortly.",
      retryable: true,
    },
  };
  return { status: "failed", retryable: false, ...failures[kind] };
}

function cancelledAttachmentImport() {
  return Object.assign(new Error("File import cancelled."), { code: "attachment_import_cancelled" });
}

function checkAttachmentImport(control) {
  if (control?.cancelled) throw cancelledAttachmentImport();
}

function createAttachmentFallbackScheduler(limits = ATTACHMENT_FALLBACK_DEFAULTS) {
  let retainedCount = 0;
  let active = false;
  const queue = [];
  const pump = () => {
    if (active || queue.length === 0) return;
    const job = queue.shift();
    active = true;
    if (job.control) job.control.cancelQueued = null;
    const settle = (callback, value) => {
      retainedCount -= job.count;
      active = false;
      callback(value);
      pump();
    };
    Promise.resolve().then(() => {
      checkAttachmentImport(job.control);
      return job.operation();
    }).then((value) => settle(job.resolve, value), (error) => settle(job.reject, error));
  };
  return (files, operation, control) => {
    checkAttachmentImport(control);
    if (retainedCount > limits.maxQueuedCount - files.length) {
      return Promise.reject(attachmentAdmissionFailure("overloaded"));
    }
    retainedCount += files.length;
    return new Promise((resolve, reject) => {
      const job = { count: files.length, operation, control, resolve, reject };
      queue.push(job);
      if (control) control.cancelQueued = () => {
        const index = queue.indexOf(job);
        if (index < 0) return;
        queue.splice(index, 1);
        retainedCount -= job.count;
        reject(cancelledAttachmentImport());
      };
      pump();
    });
  };
}

const attachmentImports = new Map();
async function cancelAttachmentImport(key) {
  const control = attachmentImports.get(key);
  if (!control) return { status: "aborted" };
  control.cancelled = true;
  control.cancelQueued?.();
  control.rejectRead?.(cancelledAttachmentImport());
  try {
    if (control.sessionId) return await ipcRenderer.invoke("file-import:abort", { id: control.sessionId });
    return { status: "aborted" };
  } finally {
    if (control.ready) attachmentImports.delete(key);
  }
}
async function finishAttachmentImport(key, retain) {
  const control = attachmentImports.get(key);
  if (!control || control.cancelled) throw cancelledAttachmentImport();
  if (!control.ready) throw new Error("File import is not ready.");
  if (retain !== true) return cancelAttachmentImport(key);
  try {
    const result = control.sessionId
      ? await ipcRenderer.invoke("file-import:retain", { id: control.sessionId })
      : { status: "retained" };
    if (isAttachmentFailure(result)) {
      await cancelAttachmentImport(key);
      return result;
    }
    if (result?.status !== "retained") throw new Error("File import receipt is invalid.");
    return result;
  } catch (error) {
    try { await cancelAttachmentImport(key); }
    catch { /* Main timeout/navigation cleanup still owns unaccepted staging. */ }
    throw error;
  } finally { attachmentImports.delete(key); }
}
function readAttachmentChunk(file, start, end, control) {
  checkAttachmentImport(control);
  if (!control) return file.slice(start, end).arrayBuffer();
  return new Promise((resolve, reject) => {
    control.rejectRead = reject;
    Promise.resolve().then(() => {
      checkAttachmentImport(control);
      return file.slice(start, end).arrayBuffer();
    }).then(resolve, reject).finally(() => {
      if (control.rejectRead === reject) control.rejectRead = null;
    });
  });
}

const scheduleAttachmentFallback = createAttachmentFallbackScheduler(
  ATTACHMENT_FALLBACK_DEFAULTS,
);

// The renderer cannot distinguish disk paths from pathless files. Both use the same
// metadata admission; payload memory is bounded by one acknowledged chunk at a time.
function admitAttachmentEntries(entries) {
  for (const { file } of entries) {
    if (!file || !Number.isSafeInteger(file.size) || file.size < 0) {
      return attachmentAdmissionFailure("item");
    }
  }
  return null;
}

function isAttachmentFailure(value) {
  return value && typeof value === "object" && value.status === "failed";
}

async function persistPathlessFiles(files, purpose = "attachments", kind, control) {
  checkAttachmentImport(control);
  const started = await ipcRenderer.invoke("file-import:begin", {
    purpose, kind,
    files: files.map((file) => ({ name: file.name, size: file.size, mimeType: file.type || "" })),
  });
  if (isAttachmentFailure(started)) return started;
  if (!started || typeof started.id !== "string") throw new Error("File import could not start.");
  if (control) control.sessionId = started.id;
  let complete = false;
  try {
    checkAttachmentImport(control);
    const chunkBytes = started.chunkBytes;
    if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > FILE_IMPORT_CHUNK_BYTES) {
      throw new Error("Invalid file import chunk budget.");
    }
    for (const [index, file] of files.entries()) {
      for (let offset = 0; offset < file.size;) {
        const end = Math.min(file.size, offset + chunkBytes);
        const bytes = Buffer.from(await readAttachmentChunk(file, offset, end, control));
        checkAttachmentImport(control);
        if (bytes.length !== end - offset) throw new Error("File changed while being imported.");
        const result = await ipcRenderer.invoke("file-import:append", {
          id: started.id, index, offset, contentBase64: bytes.toString("base64"),
        });
        if (isAttachmentFailure(result)) return result;
        if (result?.received !== end) throw new Error("File import acknowledgement is invalid.");
        offset = end;
      }
    }
    checkAttachmentImport(control);
    const result = await ipcRenderer.invoke("file-import:complete", { id: started.id });
    checkAttachmentImport(control);
    if (isAttachmentFailure(result)) return result;
    if (!result || (purpose === "attachments" && (!Array.isArray(result) || result.length !== files.length))) {
      throw new Error("File import did not complete.");
    }
    if (purpose === "attachments" && !control) {
      const retained = await ipcRenderer.invoke("file-import:retain", { id: started.id });
      if (isAttachmentFailure(retained)) return retained;
    }
    complete = true;
    return result;
  } finally {
    if (!complete) {
      try { await ipcRenderer.invoke("file-import:abort", { id: started.id }); }
      catch { /* Main also cleans sessions on timeout, navigation and renderer destruction. */ }
    }
  }
}

async function importAttachmentFiles(files, source = "drop", key) {
  if (key === undefined) return loadAttachmentFiles(files, source);
  if (typeof key !== "string" || key.length === 0 || key.length > 128
    || attachmentImports.has(key) || attachmentImports.size >= MAX_ATTACHMENT_COUNT) {
    throw new Error("Invalid or busy file import request.");
  }
  const control = { cancelled: false, sessionId: null, ready: false };
  attachmentImports.set(key, control);
  try {
    const result = await loadAttachmentFiles(files, source, control);
    checkAttachmentImport(control);
    control.ready = !isAttachmentFailure(result);
    return result;
  } finally {
    if (!control.ready) attachmentImports.delete(key);
  }
}
async function loadAttachmentFiles(files, source, control) {
  checkAttachmentImport(control);
  // Count needs no path information, so it stays ahead of resolution: an oversized batch
  // is refused without touching the filesystem at all.
  if (!Array.isArray(files) || files.length > MAX_ATTACHMENT_COUNT) {
    return attachmentAdmissionFailure("count");
  }
  // Resolve real paths before choosing in-place inspection or chunk staging.
  const entries = files.map((file, index) => ({
    file,
    index,
    // Paste images as a snapshot, even when the clipboard also names a source file.
    path: file && !(source === "paste" && (file.type?.startsWith("image/")
      || /\.(png|jpe?g|gif|webp|bmp|svg|heic|avif)$/i.test(file.name)))
      ? webUtils.getPathForFile(file) : "",
  }));
  const admissionFailure = admitAttachmentEntries(entries);
  if (admissionFailure) return admissionFailure;

  const pathEntries = entries.filter((entry) => entry.path);
  const attachments = new Array(files.length);
  if (pathEntries.length > 0) {
    const inspected = await ipcRenderer.invoke("attachment:inspect-batch", {
      paths: pathEntries.map((entry) => entry.path),
    });
    if (isAttachmentFailure(inspected)) return inspected;
    if (!Array.isArray(inspected) || inspected.length !== pathEntries.length) {
      return {
        status: "failed",
        code: "attachment_inspect_failed",
        message: "The selected attachments could not be inspected.",
        retryable: true,
      };
    }
    pathEntries.forEach((entry, index) => {
      attachments[entry.index] = inspected[index];
    });
  }

  const pathlessEntries = entries.filter((entry) => !entry.path);
  if (pathlessEntries.length > 0) {
    let persisted;
    try {
      persisted = await scheduleAttachmentFallback(
        pathlessEntries.map((entry) => entry.file),
        () => persistPathlessFiles(pathlessEntries.map((entry) => entry.file), "attachments", undefined, control),
        control,
      );
    } catch (error) {
      if (isAttachmentFailure(error)) return error;
      throw error;
    }
    if (isAttachmentFailure(persisted)) return persisted;
    pathlessEntries.forEach((entry, index) => {
      attachments[entry.index] = persisted[index];
    });
  }
  return attachments;
}

function validRendererObservabilityEvent(record) {
  if (!record || typeof record !== "object" || Array.isArray(record))
    return false;
  try {
    const keys = Object.keys(record);
    return (
      keys.length === RENDERER_OBSERVABILITY_KEYS.size &&
      keys.every((key) => RENDERER_OBSERVABILITY_KEYS.has(key)) &&
      record.schemaVersion === 1 &&
      RENDERER_OBSERVABILITY_EVENTS.has(record.name) &&
      RENDERER_OBSERVABILITY_OUTCOMES.has(record.outcome) &&
      boundedInteger(
        record.durationMs,
        MAX_RENDERER_OBSERVABILITY_DURATION_MS,
      ) &&
      boundedInteger(record.count, MAX_RENDERER_OBSERVABILITY_COUNT)
    );
  } catch {
    return false;
  }
}

function navigationTokenFrom(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    if (
      Object.keys(value).length !== 2 ||
      value.schemaVersion !== 1 ||
      !Object.hasOwn(value, "navigationId")
    )
      return null;
    return typeof value.navigationId === "string" &&
      NAVIGATION_TOKEN.test(value.navigationId)
      ? value.navigationId
      : null;
  } catch {
    return null;
  }
}

const navigationTokenPromise = (async () => {
  try {
    return navigationTokenFrom(
      await ipcRenderer.invoke("diagnostics:navigation-context"),
    );
  } catch {
    // error-policy: expected-failure missing navigation context rejects business readiness safely
    return null;
  }
})();

function publishBusinessReady(proof) {
  return navigationTokenPromise.then(async (navigationId) => {
    if (navigationId === null) {
      throw new Error("Renderer navigation context is unavailable.");
    }
    const accepted = await ipcRenderer.invoke("local-backend:business-ready", {
      ...proof,
      navigationId,
    });
    if (accepted !== true)
      throw new Error("Renderer business-ready proof was rejected.");
  });
}

function publishRendererObservabilityEvent(record) {
  if (!validRendererObservabilityEvent(record)) {
    return Promise.reject(
      new TypeError("Invalid Renderer observability event."),
    );
  }
  return navigationTokenPromise.then((navigationId) => {
    if (navigationId === null) {
      throw new Error("Renderer navigation context is unavailable.");
    }
    return ipcRenderer.invoke("diagnostics:event", { navigationId, record });
  });
}

contextBridge.exposeInMainWorld("catalystDesktop", {
  platform: process.platform,
  ...(process.platform === "darwin" && process.argv?.includes("--cata-share-inbox") ? {
    shareInbox: {
      list: () => ipcRenderer.invoke("share-inbox:list"),
      attachments: (id) => ipcRenderer.invoke("share-inbox:attachments", id),
      acknowledge: (id) => ipcRenderer.invoke("share-inbox:acknowledge", id),
      reveal: () => ipcRenderer.invoke("share-inbox:reveal"),
      settings: () => ipcRenderer.invoke("share-inbox:settings"),
      onChange: (callback) => {
        const listener = () => callback();
        ipcRenderer.on("share-inbox:changed", listener);
        return () => ipcRenderer.removeListener("share-inbox:changed", listener);
      },
    },
  } : {}),
  evidence: {
    resolve: (threadId, reference) =>
      ipcRenderer.invoke("evidence:resolve", threadId, reference),
    status: (threadId, reference) =>
      ipcRenderer.invoke("evidence:status", threadId, reference),
    setReviewed: (threadId, reference, request) =>
      ipcRenderer.invoke("evidence:set-reviewed", threadId, reference, request),
  },
  visualizations: {
    open: (request) => ipcRenderer.invoke("visualizations:open", request),
    close: (id) => ipcRenderer.invoke("visualizations:close", id),
    theme: (id, theme) => ipcRenderer.invoke("visualizations:theme", id, theme),
  },
  getVersion: () => ipcRenderer.invoke("app:get-version"),
  setWorkbenchTheme: (theme) =>
    ipcRenderer.invoke("window:set-workbench-theme", theme),
  onCataOfficeFileSaved: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("cata-office:file-saved", listener);
    return () => ipcRenderer.removeListener("cata-office:file-saved", listener);
  },
  getWindowActivity: () => ipcRenderer.invoke("window:get-activity"),
  onWindowActivityChanged: (callback) => {
    const listener = (_event, activity) => callback(activity);
    ipcRenderer.on("window:activity-changed", listener);
    return () => ipcRenderer.removeListener("window:activity-changed", listener);
  },
  startLocalBackend: () => ipcRenderer.invoke("local-backend:start"),
  shutdownLocalBackend: () => ipcRenderer.invoke("local-backend:shutdown"),
  recoverLocalBackend: () => ipcRenderer.invoke("local-backend:recover"),
  onLocalBackendStartupProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("local-backend:startup-progress", listener);
    return () =>
      ipcRenderer.removeListener("local-backend:startup-progress", listener);
  },
  localBackend: {
    request: (descriptor) =>
      ipcRenderer.invoke("local-backend:request", descriptor),
    subscribe: (after) => ipcRenderer.invoke("local-backend:subscribe", after),
    businessReady: publishBusinessReady,
    onEvent: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("local-backend:event", listener);
      return () => ipcRenderer.removeListener("local-backend:event", listener);
    },
  },
  desktopUpdate: createDesktopUpdatePreloadBridge(ipcRenderer),
  desktopModels: {
    status: () => ipcRenderer.invoke("desktop-models:status"),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("desktop-models:state", listener);
      return () => ipcRenderer.removeListener("desktop-models:state", listener);
    },
  },
  requestMicrophoneAccess: () =>
    ipcRenderer.invoke("microphone:request-access"),
  openMicrophoneSettings: () => ipcRenderer.invoke("microphone:open-settings"),
  pickProjectDirectory: () => ipcRenderer.invoke("dialog:pick-directory"),
  createEmptyProject: (name) =>
    ipcRenderer.invoke("project:create-empty", { name }),
  inspectProjectRoot: (root) =>
    ipcRenderer.invoke("project:inspect-root", { root }),
  createProjectDirectory: () =>
    ipcRenderer.invoke("dialog:create-project-directory"),
  showProjectInFolder: (root) =>
    ipcRenderer.invoke("project:show-in-folder", { root }),
  pickTurnAttachments: () => ipcRenderer.invoke("dialog:pick-turn-attachments"),
  pickTurnAttachmentDirectories: () =>
    ipcRenderer.invoke("dialog:pick-turn-attachment-directories"),
  inspectTurnAttachment: (path) =>
    ipcRenderer.invoke("attachment:inspect", { path }),
  inspectTurnAttachments: (paths) =>
    ipcRenderer.invoke("attachment:inspect-batch", { paths }),
  inspectConversationImageThumbnail: (path) =>
    ipcRenderer.invoke("attachment:thumbnail", { path }),
  openTurnAttachment: (path) => ipcRenderer.invoke("attachment:open", { path }),
  revealTurnAttachment: (path) =>
    ipcRenderer.invoke("attachment:reveal", { path }),
  copyImage: (path) => ipcRenderer.invoke("attachment:copy-image", { path }),
  importTurnAttachment: async (file) => {
    const result = await importAttachmentFiles([file]);
    return Array.isArray(result) ? (result[0] ?? null) : result;
  },
  importTurnAttachments: importAttachmentFiles,
  cancelAttachmentImport,
  finishAttachmentImport,
  pickPptProFiles: (kind) =>
    ipcRenderer.invoke("dialog:pick-ppt-pro-files", { kind }),
  importPptProFile: async (file, kind) => {
    if (!Number.isSafeInteger(file?.size) || file.size <= 0) {
      throw new Error("ppt_pro_file_invalid");
    }
    const filePath = webUtils.getPathForFile(file);
    if (filePath) {
      // Only the path crosses IPC and Main opens the file in place, so the size of the
      // document on disk is not a cost this side pays and must not gate the import.
      return ipcRenderer.invoke("ppt-pro:import-local-file", {
        kind,
        filePath,
      });
    }
    const result = await scheduleAttachmentFallback([file], () => persistPathlessFiles([file], "ppt-pro", kind));
    if (isAttachmentFailure(result)) throw new Error(result.message || "File import failed.");
    return result;
  },
  releasePptProFile: (fileId) =>
    ipcRenderer.invoke("ppt-pro:release-file", { fileId }),
  readProjectFilePreview: (root, relativePath) =>
    ipcRenderer.invoke("project-file:preview", { root, relativePath }),
  openProjectFile: (root, relativePath) =>
    ipcRenderer.invoke("project-file:open", { root, relativePath }),
  openProjectFileWith: (root, relativePath) =>
    ipcRenderer.invoke("project-file:open-with", { root, relativePath }),
  renameProjectFile: (root, relativePath, name) =>
    ipcRenderer.invoke("project-file:rename", { root, relativePath, name }),
  deleteProjectFile: (root, relativePath) =>
    ipcRenderer.invoke("project-file:delete", { root, relativePath }),
  readWorkspaceFileBytes: (target, relativePath) =>
    ipcRenderer.invoke("workspace-file:read-bytes", { target, relativePath }),
  openWorkspaceFile: (target, relativePath) =>
    ipcRenderer.invoke("workspace-file:open", { target, relativePath }),
  openWorkspaceFileWith: (target, relativePath) =>
    ipcRenderer.invoke("workspace-file:open-with", { target, relativePath }),
  renameWorkspaceFile: (target, relativePath, name) =>
    ipcRenderer.invoke("workspace-file:rename", { target, relativePath, name }),
  deleteWorkspaceFile: (target, relativePath) =>
    ipcRenderer.invoke("workspace-file:delete", { target, relativePath }),
  saveArtifact: (artifactId, name) =>
    ipcRenderer.invoke("artifact:save", { artifactId, name }),
  saveArtifactBytes: (name, contentBase64) =>
    ipcRenderer.invoke("dialog:save-artifact", { name, contentBase64 }),
  saveRecording: (sourcePath, name) =>
    ipcRenderer.invoke("dialog:save-recording", { sourcePath, name }),
  openArtifact: (materializedPath) =>
    ipcRenderer.invoke("artifact:open", { materializedPath }),
  openInDefaultBrowser: (url) =>
    ipcRenderer.invoke("browser:open-external", url),
  readFileBytes: (filePath) =>
    ipcRenderer.invoke("file:read-bytes", { path: filePath }),
  copyFilePath: (filePath) =>
    ipcRenderer.invoke("file:copy-path", { path: filePath }),
  copyFileContent: (filePath) =>
    ipcRenderer.invoke("file:copy-content", { path: filePath }),
  openFileWith: (filePath) =>
    ipcRenderer.invoke("file:open-with", { path: filePath }),
  notifications: {
    turnComplete: (payload) =>
      ipcRenderer.invoke("notify:turn-complete", payload),
    approval: () => ipcRenderer.invoke("notify:approval"),
  },
  diagnostics: {
    record: (record) => ipcRenderer.invoke("diagnostics:record", record),
    event: publishRendererObservabilityEvent,
    exportBundle: () => ipcRenderer.invoke("diagnostics:export"),
    exportLocalDiagnosis: () => ipcRenderer.invoke("diagnostics:export-local"),
    copySupportSummary: () =>
      ipcRenderer.invoke("diagnostics:copy-support-summary"),
    copyLocalGuidance: () =>
      ipcRenderer.invoke("diagnostics:copy-local-guidance"),
  },
  browserHost: {
    tabs: (request) => ipcRenderer.invoke("browser-host:tabs", request),
    onActivity: (callback) => {
      const listener = (_event, activity) => callback(activity);
      ipcRenderer.on("browser-host:activity", listener);
      return () =>
        ipcRenderer.removeListener("browser-host:activity", listener);
    },
    status: (request) => ipcRenderer.invoke("browser-host:status", request),
    show: (request) => ipcRenderer.invoke("browser-host:show", request),
    hide: (request) => ipcRenderer.invoke("browser-host:hide", request),
    setBounds: (request) =>
      ipcRenderer.invoke("browser-host:set-bounds", request),
    open: (request) => ipcRenderer.invoke("browser-host:open", request),
    back: (request) => ipcRenderer.invoke("browser-host:back", request),
    forward: (request) => ipcRenderer.invoke("browser-host:forward", request),
    reload: (request) => ipcRenderer.invoke("browser-host:reload", request),
    setZoom: (request) => ipcRenderer.invoke("browser-host:set-zoom", request),
  },
  browserSurface: {
    show: (request) => ipcRenderer.invoke("browser-surface:show", request),
    resize: (request) => ipcRenderer.invoke("browser-surface:resize", request),
    close: (request) => ipcRenderer.invoke("browser-surface:close", request),
  },
  qccBrowserSurface: {
    show: (bounds) => ipcRenderer.invoke("qcc-browser-surface:show", bounds),
    resize: (handle, bounds) =>
      ipcRenderer.invoke("qcc-browser-surface:resize", { handle, bounds }),
    hide: (handle) =>
      ipcRenderer.invoke("qcc-browser-surface:hide", { handle }),
    setZoom: (handle, factor) =>
      ipcRenderer.invoke("qcc-browser-surface:set-zoom", { handle, factor }),
  },
  cataOffice: {
    readOnlyPreviewV1: true,
    navigate: (id, anchor) => ipcRenderer.invoke("cata-office:navigate", { id, anchor }),
    open: (filePath, options, refreshContext) => ipcRenderer.invoke("cata-office:open", { filePath, ...(options === undefined ? {} : { options }), ...(refreshContext === undefined ? {} : { refreshContext }) }),
    show: (id, bounds) =>
      ipcRenderer.invoke("cata-office:show", { id, bounds }),
    hide: (id) => ipcRenderer.invoke("cata-office:hide", { id }),
    resize: (id, bounds) =>
      ipcRenderer.invoke("cata-office:resize", { id, bounds }),
    close: (id, { retainOnCancel = false } = {}) =>
      ipcRenderer.invoke("cata-office:close", { id, retainOnCancel }),
    closeMany: (ids) => ipcRenderer.invoke("cata-office:close-many", { ids }),
    requestClose: (id) =>
      ipcRenderer.invoke("cata-office:request-close", { id }),
  },
  dataRoot: {
    get: () => ipcRenderer.invoke("data-root:get"),
    pick: () => ipcRenderer.invoke("data-root:pick"),
    inspect: (root) => ipcRenderer.invoke("data-root:inspect", { root }),
    set: (root, moveData) =>
      ipcRenderer.invoke("data-root:set", { root, moveData }),
    clear: () => ipcRenderer.invoke("data-root:clear"),
    relaunch: () => ipcRenderer.invoke("app:relaunch"),
    onProgress: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("data-root:progress", listener);
      return () => ipcRenderer.removeListener("data-root:progress", listener);
    },
  },
  dataRecovery: {
    recover: (domain) =>
      ipcRenderer.invoke("data-recovery:recover", { domain }),
  },
  migration: {
    detect: (legacyRoot) =>
      ipcRenderer.invoke("migration:detect", { legacyRoot }),
    run: (legacyRoot) => ipcRenderer.invoke("migration:run", { legacyRoot }),
    describeDeletion: (legacyRoot) =>
      ipcRenderer.invoke("migration:describe-deletion", { legacyRoot }),
    deleteLegacy: (legacyRoot) =>
      ipcRenderer.invoke("migration:delete-legacy", { legacyRoot }),
    onProgress: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("migration:progress", listener);
      return () => ipcRenderer.removeListener("migration:progress", listener);
    },
  },
  storage: {
    scan: () => ipcRenderer.invoke("storage:scan"),
    clean: (moduleIds) => ipcRenderer.invoke("storage:clean", { moduleIds }),
    reveal: (moduleId) => ipcRenderer.invoke("storage:reveal", { moduleId }),
    onScanProgress: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("storage:scan-progress", listener);
      return () =>
        ipcRenderer.removeListener("storage:scan-progress", listener);
    },
  },
});
