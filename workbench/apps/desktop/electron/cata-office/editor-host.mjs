import { normalizeEditorOpenOptions } from "./editor-open-options.mjs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";

/**
 * The only Main-process owner of embedded Office BrowserViews.
 *
 * Its public surface intentionally stops at preview leases. It never knows about an Agent, MCP,
 * HTTP, a gateway token, or a workspace path supplied by the editor renderer. File access lives
 * behind the injected `fileSessions` seam and is resolved from the BrowserView's WebContents.
 */
export function createCataOfficeEditorHost({
  mainWindowProvider,
  fileSessions,
  editorFactories,
  closeGuard,
  rendererIdFactory = randomUUID,
  leaseIdFactory = randomUUID,
} = {}) {
  assertFileSessions(fileSessions);
  if (typeof closeGuard !== "function") {
    throw new TypeError("Cata Office editor close guard is invalid.");
  }
  const editors = new Map();
  const leases = new Map();
  const byCanonicalPath = new Map();
  const byWebContents = new Map();
  const openingPaths = new Map();
  const approvedCloseLeases = new Set();
  const pendingCloseRequests = new Map();
  const closingLeaseOperations = new Map();
  let visibleEditorId = null;
  let visibleLeaseId = null;
  const observedRendererContents = new WeakSet();

  async function open(filePath, options, refreshContext) {
    if (refreshContext !== undefined && (typeof refreshContext !== "string" || !refreshContext.length)) {
      throw new TypeError("Cata Office refresh context is invalid.");
    }
    const policy = normalizeEditorOpenOptions(options);
    const openingKey = editorKey(filePath, policy);
    let operation = openingPaths.get(openingKey);
    if (!operation) {
      operation = openEditor(filePath, policy);
      openingPaths.set(openingKey, operation);
    }
    try {
      let editor = await operation;
      // A duplicate preview can be requested while the previous React host is
      // still waiting for a dirty-close dialog. Wait for that lifecycle
      // operation to settle before deciding whether to reuse its detached
      // lease or create a genuinely independent one.
      const closing = closingLeaseOperationFor(editor);
      if (closing) {
        await closing;
        const current = editors.get(editor.id);
        if (!current || current.closed) {
          editor = await openEditor(filePath, policy);
        } else {
          editor = current;
        }
      }
      // A React preview can be unmounted while its format-specific close guard
      // is showing. If the user chooses Cancel, that preview no longer owns a
      // DOM host but Main still owns the unsaved editor. Reclaim the detached
      // lease for the next preview of this canonical file instead of creating
      // a second lease that would make the original dirty editor unreachable.
      const detached = detachedLeaseFor(editor);
      if (detached) return publicLease({ lease: reclaimLease(detached, refreshContext), editor });
      return publicLease(createLease(editor, policy.anchor ?? null, refreshContext));
    } finally {
      if (openingPaths.get(openingKey) === operation) openingPaths.delete(openingKey);
    }
  }

  async function openEditor(filePath, policy) {
    const session = await fileSessions.open(filePath, policy);
    const canonicalKey = editorKey(session.canonicalPath, policy);
    const existingId = byCanonicalPath.get(canonicalKey);
    const existing = existingId === undefined ? undefined : editors.get(existingId);
    if (existing && !existing.closed) {
      fileSessions.close(session.id);
      return existing;
    }

    const factory = editorFactories?.[session.kind];
    if (typeof factory !== "function") {
      fileSessions.close(session.id);
      throw new Error(`${session.kind} editor is unavailable.`);
    }
    const rendererId = rendererIdFactory();
    if (typeof rendererId !== "string" || rendererId.length === 0) {
      fileSessions.close(session.id);
      throw new Error("Cata Office editor renderer id is invalid.");
    }

    let view;
    try {
      view = factory({
        // The document bytes and revisions live in Main's file session. A
        // BrowserView needs an isolated renderer session, but not a durable
        // Chromium profile per file: persistent random partitions accumulate
        // on disk long after their editor has closed.
        partition: `cata-office-${rendererId}`,
        hostMode: "workbench",
        beforeLoad(candidate) {
          const editor = {
            id: rendererId,
            rendererId,
            session,
            policy,
            anchor: policy.anchor ?? null,
            canonicalKey,
            kind: session.kind,
            confirmedRevision: session.revision,
            view: candidate,
            webContentsId: candidate.webContents.id,
            attached: false,
            window: null,
            closed: false,
            leases: new Set(),
          };
          editors.set(editor.id, editor);
          byCanonicalPath.set(canonicalKey, editor.id);
          byWebContents.set(editor.webContentsId, editor.id);
          candidate.webContents.once("destroyed", () => finalize(editor));
        },
      });
      const editor = editors.get(rendererId);
      if (!editor || editor.view !== view) {
        try {
          view?.webContents?.close?.();
        } catch {}
        throw new Error("Cata Office editor did not register before loading.");
      }
      return editor;
    } catch (error) {
      const editor = editors.get(rendererId);
      if (editor) finalize(editor);
      else fileSessions.close(session.id);
      throw error;
    }
  }

  async function show(id, bounds) {
    const { editor, lease } = requireLeasedEditor(id);
    if (editor.policy.readOnly) applyAnchor(editor, lease.anchor);
    if (visibleEditorId !== null && visibleEditorId !== editor.id) {
      const visible = editors.get(visibleEditorId);
      if (visible) hideEditor(visible);
    }
    const window = mainWindowProvider?.();
    if (!window || window.isDestroyed?.()) {
      throw new Error("Cata Office main window is unavailable.");
    }
    if (!editor.attached) {
      detachOnRendererReset(window);
      window.contentView.addChildView(editor.view);
      editor.window = window;
      editor.attached = true;
    }
    editor.view.setBounds(validateBounds(bounds));
    visibleEditorId = editor.id;
    visibleLeaseId = id;
    return true;
  }

  function hide(id) {
    const editor = leasedEditor(id);
    if (!editor) return false;
    // A canonical file can have more than one React preview lease. Once a newer
    // lease has taken over the shared BrowserView, cleanup from the old host must
    // not detach the view that the newer host is displaying.
    if (visibleLeaseId !== id) return false;
    hideEditor(editor);
    return true;
  }

  function resize(id, bounds) {
    const { editor } = requireLeasedEditor(id);
    // BrowserViews are owned by Main, not React. Treat a stale resize from an
    // unmounted/replaced preview as a no-op instead of letting it overwrite the
    // active preview's geometry.
    if (visibleLeaseId !== id || !editor.attached) return false;
    editor.view.setBounds(validateBounds(bounds));
    return true;
  }

  async function requestClose(id, { willDestroy = false } = {}) {
    const lease = leases.get(id);
    const editor = lease ? editors.get(lease.editorId) : undefined;
    if (!editor || editor.closed) return false;
    // A shared native editor remains alive while another preview tab still owns it, so no save
    // decision is necessary yet.
    if (!willDestroy && editor.leases.size > 1) return true;
    if (approvedCloseLeases.has(id)) return true;
    const pending = pendingCloseRequests.get(id);
    if (pending) return pending;
    const decision = Promise.resolve()
      .then(() => editor.policy.readOnly || closeGuard(editor.kind, editor.view.webContents, mainWindowProvider?.()))
      .then((proceed) => {
        if (
          proceed !== true ||
          leases.get(id) !== lease ||
          editors.get(editor.id) !== editor
        ) {
          return false;
        }
        approvedCloseLeases.add(id);
        return true;
      })
      .catch(() => false)
      .finally(() => pendingCloseRequests.delete(id));
    pendingCloseRequests.set(id, decision);
    return decision;
  }

  function close(id, { force = false, retainOnCancel = false } = {}) {
    const pending = closingLeaseOperations.get(id);
    if (pending) return pending;
    const operation = closeLeaseWithGuard(id, { force, retainOnCancel });
    closingLeaseOperations.set(id, operation);
    void operation.finally(() => {
      if (closingLeaseOperations.get(id) === operation) {
        closingLeaseOperations.delete(id);
      }
    });
    return operation;
  }

  async function closeLeaseWithGuard(id, { force, retainOnCancel }) {
    const lease = leases.get(id);
    const editor = lease ? editors.get(lease.editorId) : undefined;
    if (!editor) return false;
    if (
      !force &&
      editor.leases.size === 1 &&
      !approvedCloseLeases.has(id) &&
      !(await requestClose(id))
    ) {
      if (retainOnCancel) detachLease(id);
      return false;
    }
    return closeLease(id);
  }

  /**
   * Atomically preflight and relinquish a set of preview leases.
   *
   * React may render the same canonical file in more than one preview tab. A
   * sequential tab-level close would approve the first shared lease without a
   * prompt, unmount every tab, and only then discover that the final dirty
   * lease must stay open. Grouping here lets Main determine whether a selected
   * set is the final owner before React mutates tab state.
   */
  async function closeMany(ids, { force = false } = {}) {
    const requested = normalizeLeaseIds(ids);
    const groups = new Map();
    for (const id of requested) {
      const lease = leases.get(id);
      const editor = lease ? editors.get(lease.editorId) : undefined;
      if (!editor || editor.closed) return false;
      const group = groups.get(editor.id) ?? { editor, ids: new Set() };
      group.ids.add(id);
      groups.set(editor.id, group);
    }

    const approvalsAdded = [];
    if (!force) {
      for (const { editor, ids: groupIds } of groups.values()) {
        const willDestroy = [...editor.leases].every((leaseId) => groupIds.has(leaseId));
        if (!willDestroy) continue;
        const representative = groupIds.values().next().value;
        const hadApproval = approvedCloseLeases.has(representative);
        if (!(await requestClose(representative, { willDestroy: true }))) {
          for (const approval of approvalsAdded) approvedCloseLeases.delete(approval);
          return false;
        }
        if (!hadApproval) approvalsAdded.push(representative);
      }
    }

    for (const id of requested) closeLease(id);
    return true;
  }

  async function closeAll({ force = false } = {}) {
    return closeMany([...leases.keys()], { force });
  }

  function workspaceForWebContents(webContentsId) {
    const editor = editorForWebContents(webContentsId);
    if (!editor) return null;
    return Object.freeze({
      displayName: displayNameFor(editor.session.canonicalPath),
      sessionId: editor.session.id,
      kind: editor.kind,
      revision: editor.confirmedRevision,
      ...(editor.policy.readOnly ? { readOnly: true, anchor: editor.anchor } : {}),
    });
  }

  async function loadForWebContents(webContentsId) {
    const editor = requireEditorForWebContents(webContentsId);
    const loaded = await fileSessions.load(editor.session.id);
    assertLoadedSession(loaded, editor);
    editor.confirmedRevision = loaded.revision;
    return Object.freeze({
      displayName: displayNameFor(editor.session.canonicalPath),
      sessionId: editor.session.id,
      kind: editor.kind,
      revision: loaded.revision,
      ...(editor.policy.readOnly ? { readOnly: true, anchor: editor.anchor } : {}),
      bytes: Buffer.from(loaded.bytes),
    });
  }

  function navigate(id, anchor) {
    const { editor, lease } = requireLeasedEditor(id);
    if (!editor.policy.readOnly) throw new Error("Source navigation requires a read-only lease");
    const normalized = normalizeEditorOpenOptions({ readOnly: true, ...(anchor == null ? {} : { anchor }) }).anchor ?? null;
    leases.set(id, Object.freeze({ ...lease, anchor: normalized }));
    if (visibleLeaseId === id) applyAnchor(editor, normalized, true);
    return true;
  }

  function applyAnchor(editor, anchor, force = false) {
    if (!force && JSON.stringify(editor.anchor) === JSON.stringify(anchor)) return;
    editor.anchor = anchor;
    editor.view.webContents.send("cata-office:anchor", anchor);
  }

  async function saveForWebContents(webContentsId, request) {
    const editor = requireEditorForWebContents(webContentsId);
    if (editor.policy.readOnly) throw new Error("Office source preview is read-only");
    const input = normalizeSaveRequest(request);
    const window = mainWindowProvider?.();
    // Correlation only: preview context never authorizes file access. Snapshot before
    // persistence so a reclaimed lease cannot redirect an old save notification.
    const refreshContexts = [...new Set([...editor.leases]
      .map(id => leases.get(id)?.refreshContext).filter(context => context !== undefined))];
    const saved = await fileSessions.save(editor.session.id, input);
    assertSavedSession(saved, editor);
    editor.confirmedRevision = saved.revision;
    if (editors.get(editor.id) === editor && window === mainWindowProvider?.()
      && window && !window.isDestroyed() && window.webContents
      && !window.webContents.isDestroyed()) {
      try {
        window.webContents.send("cata-office:file-saved", {
          fileId: editor.session.id,
          filePath: editor.session.canonicalPath,
          revision: saved.revision,
          refreshContexts,
        });
      } catch (error) {
        // error-policy: notification failure must not turn a committed disk save into a failed save.
        recordElectronBestEffortFailure("cata-office.file-saved.notify", error);
      }
    }
    return Object.freeze({ revision: saved.revision, digest: saved.digest });
  }

  return Object.freeze({
    close,
    closeAll,
    closeMany,
    hide,
    loadForWebContents,
    open,
    navigate,
    requestClose,
    resize,
    saveForWebContents,
    show,
    workspaceForWebContents,
  });

  function createLease(editor, anchor = null, refreshContext) {
    const id = leaseIdFactory();
    if (typeof id !== "string" || id.length === 0 || leases.has(id)) {
      throw new Error("Cata Office editor lease is invalid.");
    }
    const lease = Object.freeze({ id, editorId: editor.id, detached: false, anchor, refreshContext });
    leases.set(id, lease);
    editor.leases.add(id);
    return { lease, editor };
  }

  function detachedLeaseFor(editor) {
    for (const id of editor.leases) {
      const lease = leases.get(id);
      if (lease?.detached === true) return lease;
    }
    return null;
  }

  function closingLeaseOperationFor(editor) {
    for (const id of editor.leases) {
      const operation = closingLeaseOperations.get(id);
      if (operation) return operation;
    }
    return null;
  }

  function reclaimLease(lease, refreshContext) {
    const current = leases.get(lease.id);
    if (!current || current.editorId !== lease.editorId || !current.detached) {
      throw new Error("Cata Office detached editor lease is unavailable.");
    }
    const reclaimed = Object.freeze({ ...current, detached: false, refreshContext });
    leases.set(reclaimed.id, reclaimed);
    return reclaimed;
  }

  function detachLease(id) {
    const lease = leases.get(id);
    if (!lease || lease.detached) return false;
    const editor = editors.get(lease.editorId);
    if (!editor || editor.closed) return false;
    // The view was hidden by the React cleanup before it requested a guarded
    // close. Keep the Main-owned session alive, but make the old lease
    // available to the next preview of the same canonical file.
    leases.set(id, Object.freeze({ ...lease, detached: true }));
    return true;
  }

  function closeLease(id) {
    const lease = leases.get(id);
    if (!lease) return false;
    const editor = editors.get(lease.editorId);
    if (!editor) return false;
    // `close()` is also callable outside React cleanup. Always detach the
    // currently visible native surface before relinquishing its final visible
    // lease, otherwise an orphan BrowserView could cover the Workbench UI.
    if (visibleLeaseId === id) hideEditor(editor);
    leases.delete(id);
    approvedCloseLeases.delete(id);
    pendingCloseRequests.delete(id);
    closingLeaseOperations.delete(id);
    editor.leases.delete(id);
    if (editor.leases.size > 0) return true;
    finalize(editor);
    try {
      if (!editor.view.webContents.isDestroyed?.()) editor.view.webContents.close();
    } catch {}
    return true;
  }

  function finalize(editor) {
    if (editor.closed) return;
    editor.closed = true;
    for (const leaseId of editor.leases) {
      leases.delete(leaseId);
      approvedCloseLeases.delete(leaseId);
      pendingCloseRequests.delete(leaseId);
      closingLeaseOperations.delete(leaseId);
    }
    editor.leases.clear();
    editors.delete(editor.id);
    if (byCanonicalPath.get(editor.canonicalKey) === editor.id) {
      byCanonicalPath.delete(editor.canonicalKey);
    }
    if (byWebContents.get(editor.webContentsId) === editor.id) {
      byWebContents.delete(editor.webContentsId);
    }
    if (visibleEditorId === editor.id) {
      visibleEditorId = null;
      visibleLeaseId = null;
    }
    if (editor.attached) {
      try {
        editor.window?.contentView.removeChildView(editor.view);
      } catch {}
      editor.attached = false;
      editor.window = null;
    }
    fileSessions.close(editor.session.id);
  }

  /**
   * React preview cleanup is the only renderer-side path that hides a view, and it never runs
   * when the Workbench renderer reloads or crashes. The replacement renderer cannot reach the old
   * lease, so Main must detach the visible view itself or it stays over the new Workbench UI.
   * The editor stays alive: a dirty document is retained and the next preview reuses it.
   */
  function detachOnRendererReset(window) {
    const contents = window.webContents;
    if (observedRendererContents.has(contents)) return;
    observedRendererContents.add(contents);
    const detachVisible = () => {
      const visible = visibleEditorId === null ? undefined : editors.get(visibleEditorId);
      if (visible) hideEditor(visible);
    };
    contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) detachVisible();
    });
    contents.on("render-process-gone", detachVisible);
  }

  function hideEditor(editor) {
    if (editor.attached) {
      try {
        editor.window?.contentView.removeChildView(editor.view);
      } catch {}
      editor.attached = false;
      editor.window = null;
    }
    if (visibleEditorId === editor.id) {
      visibleEditorId = null;
      visibleLeaseId = null;
    }
  }

  function leasedEditor(id) {
    const lease = leases.get(id);
    return lease ? editors.get(lease.editorId) ?? null : null;
  }

  function requireLeasedEditor(id) {
    const lease = leases.get(id);
    const editor = lease ? editors.get(lease.editorId) : undefined;
    if (!lease || !editor || editor.closed) {
      throw new Error("Cata Office editor is not open.");
    }
    return { lease, editor };
  }

  function editorForWebContents(webContentsId) {
    const editorId = byWebContents.get(webContentsId);
    const editor = editorId === undefined ? undefined : editors.get(editorId);
    return editor && !editor.closed ? editor : null;
  }

  function requireEditorForWebContents(webContentsId) {
    const editor = editorForWebContents(webContentsId);
    if (!editor) throw new Error("Cata Office editor renderer is unavailable.");
    return editor;
  }
}

function assertFileSessions(value) {
  if (
    !value ||
    typeof value.open !== "function" ||
    typeof value.load !== "function" ||
    typeof value.save !== "function" ||
    typeof value.close !== "function"
  ) {
    throw new TypeError("Cata Office file session host is invalid.");
  }
}

function normalizePathKey(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new TypeError("Cata Office editor path is invalid.");
  }
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

// The embedded renderer may show a file label, but must never receive the
// canonical path that Main uses for authorization and atomic persistence.
function displayNameFor(canonicalPath) {
  const displayName = path.basename(canonicalPath.replaceAll("\\", "/"));
  if (
    displayName.length === 0 ||
    displayName === "." ||
    displayName === ".." ||
    displayName.includes("\0") ||
    /[\\/]/u.test(displayName)
  ) {
    throw new Error("Cata Office editor display name is invalid.");
  }
  return displayName;
}

function normalizeSaveRequest(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Reflect.ownKeys(value).length !== 2 ||
    !Object.hasOwn(value, "expectedRevision") ||
    !Object.hasOwn(value, "bytes")
  ) {
    throw new TypeError("Cata Office editor save request is invalid.");
  }
  return { expectedRevision: value.expectedRevision, bytes: value.bytes };
}

function assertLoadedSession(value, editor) {
  if (
    !value ||
    value.id !== editor.session.id ||
    value.kind !== editor.kind ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !(Buffer.isBuffer(value.bytes) || value.bytes instanceof Uint8Array)
  ) {
    throw new TypeError("Cata Office editor file session load is invalid.");
  }
}

function assertSavedSession(value, editor) {
  if (
    !value ||
    value.id !== editor.session.id ||
    value.kind !== editor.kind ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < editor.confirmedRevision ||
    typeof value.digest !== "string"
  ) {
    throw new TypeError("Cata Office editor file session save is invalid.");
  }
}

function validateBounds(value) {
  if (
    !value ||
    !Number.isSafeInteger(value.x) ||
    !Number.isSafeInteger(value.y) ||
    !Number.isSafeInteger(value.width) ||
    !Number.isSafeInteger(value.height) ||
    value.width <= 0 ||
    value.height <= 0
  ) {
    throw new Error("Cata Office bounds are invalid.");
  }
  return { x: value.x, y: value.y, width: value.width, height: value.height };
}

function normalizeLeaseIds(value) {
  if (!Array.isArray(value)) {
    throw new TypeError("Cata Office editor lease list is invalid.");
  }
  const ids = [];
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== "string" || id.length === 0) {
      throw new TypeError("Cata Office editor lease id is invalid.");
    }
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function publicLease({ lease, editor }) {
  return Object.freeze({
    id: lease.id,
    fileId: editor.session.id,
    rendererId: editor.rendererId,
    kind: editor.kind,
    webContentsId: editor.webContentsId,
    ...(editor.policy.readOnly ? { readOnly: true } : {}),
  });
}

function editorKey(filePath, policy) {
  return policy.readOnly
    ? `${normalizePathKey(filePath)}\0readonly:${policy.expectedDigest ?? ""}`
    : normalizePathKey(filePath);
}
