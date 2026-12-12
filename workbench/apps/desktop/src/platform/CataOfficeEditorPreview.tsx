import { useEffect, useLayoutEffect, useRef } from "react";

import "./CataOfficeEditorPreview.css";

import { useNativeSurfaceOccluded } from "../ui/overlay/native-surface-occlusion";

/**
 * A close capability, not a bare callback. Tabs may share one native editor
 * lease for the same canonical file, so the tab strip needs to preflight all
 * selected leases together before it removes any React owner.
 */
export type CataOfficeCloseRequest = {
  closeMany(leaseIds: readonly string[]): Promise<boolean>;
  leaseId: string;
};

type EditorBounds = {
  height: number;
  width: number;
  x: number;
  y: number;
};

const MINIMUM_EMBEDDED_EDITOR_SIZE = 80;

function isHiddenByOwningLayout(host: HTMLElement): boolean {
  return host.closest('[data-catalyst-native-surface-hidden="true"]') !== null;
}

function sameBounds(left: EditorBounds | null, right: EditorBounds): boolean {
  return (
    left !== null &&
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

/**
 * BrowserViews are children of the window, not of their React host. Clamp the
 * native view to the preview's docked panel so it cannot outlive a collapsed
 * or resized pane and cover nearby Workbench UI.
 */
function clippedEditorBounds(host: HTMLElement): EditorBounds | null {
  if (!host.isConnected) return null;
  const rect = host.getBoundingClientRect();
  const panel = host.closest<HTMLElement>("[data-catalyst-docked-side-panel]");
  const panelRect = panel?.getBoundingClientRect();
  const viewportWidth =
    document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight =
    document.documentElement.clientHeight || window.innerHeight;
  const left = Math.max(0, rect.left, panelRect?.left ?? 0);
  const top = Math.max(0, rect.top, panelRect?.top ?? 0);
  const right = Math.min(
    viewportWidth,
    rect.right,
    panelRect?.right ?? viewportWidth,
  );
  const bottom = Math.min(
    viewportHeight,
    rect.bottom,
    panelRect?.bottom ?? viewportHeight,
  );
  if (![left, top, right, bottom].every(Number.isFinite)) return null;

  const x = Math.round(left);
  const y = Math.round(top);
  const width = Math.round(right) - x;
  const height = Math.round(bottom) - y;
  if (
    width < MINIMUM_EMBEDDED_EDITOR_SIZE ||
    height < MINIMUM_EMBEDDED_EDITOR_SIZE
  ) {
    return null;
  }
  return { x, y, width, height };
}

export function CataOfficeEditorPreview({
  path,
  refreshContext,
  active = true,
  source,
  locationRevision,
  onCloseRequestChange,
  onFailure,
}: {
  path: string;
  refreshContext?: string;
  source?: {
    digest: string;
    table?: { sheet?: string; row: number; column?: number };
    page?: number;
    quote?: string;
  };
  active?: boolean;
  locationRevision?: number;
  onCloseRequestChange?(request: CataOfficeCloseRequest | null): void;
  onFailure(error: unknown): void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const anchor = source ? { ...source.table, ...(source.page ? { page: source.page } : {}), ...(source.quote ? { quote: source.quote } : {}) } : null;
  const anchorKey = JSON.stringify([anchor, locationRevision]);
  const latestAnchorRef = useRef({ anchor, key: anchorKey });
  latestAnchorRef.current = { anchor, key: anchorKey };
  const synchronizeAnchorRef = useRef<(() => void) | null>(null);
  useEffect(() => synchronizeAnchorRef.current?.(), [anchorKey]);
  const nativeSurfaceOccluded = useNativeSurfaceOccluded();
  const activeRef = useRef(active);
  const occludedRef = useRef(nativeSurfaceOccluded);
  const onFailureRef = useRef(onFailure);
  const closeRequestChangeRef = useRef(onCloseRequestChange);
  const syncVisibilityRef = useRef<(() => void) | null>(null);
  activeRef.current = active;
  occludedRef.current = nativeSurfaceOccluded;
  onFailureRef.current = onFailure;
  closeRequestChangeRef.current = onCloseRequestChange;

  useEffect(() => {
    syncVisibilityRef.current?.();
  }, [active, nativeSurfaceOccluded]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    const api = window.catalystDesktop?.cataOffice;
    if (!host || !api) {
      onFailureRef.current(new Error("Cata Office editor host is unavailable"));
      return;
    }
    let disposed = false;
    let editorId: string | null = null;
    let appliedAnchorKey = latestAnchorRef.current.key;
    const synchronizeAnchor = () => {
      if (disposed || editorId === null || appliedAnchorKey === latestAnchorRef.current.key || !source) return;
      appliedAnchorKey = latestAnchorRef.current.key;
      void api.navigate(editorId, latestAnchorRef.current.anchor).catch(error => {
        if (!disposed) onFailureRef.current(error);
      });
    };
    synchronizeAnchorRef.current = synchronizeAnchor;
    let resizeFrame = 0;
    let lastShownBounds: EditorBounds | null = null;
    let shown = false;
    let synchronizationPending = false;
    let synchronizationQueued = false;

    const synchronize = () => {
      if (disposed || editorId === null) return;
      if (synchronizationPending) {
        synchronizationQueued = true;
        return;
      }

      const currentEditorId = editorId;
      const bounds =
        activeRef.current &&
        !occludedRef.current &&
        !isHiddenByOwningLayout(host)
          ? clippedEditorBounds(host)
          : null;
      if (bounds === null) {
        lastShownBounds = null;
        if (!shown) return;
        synchronizationPending = true;
        void (async () => api.hide(currentEditorId))()
          .catch((error) => {
            if (!disposed && editorId === currentEditorId)
              onFailureRef.current(error);
          })
          .finally(() => {
            if (disposed || editorId !== currentEditorId) return;
            shown = false;
            synchronizationPending = false;
            if (synchronizationQueued) {
              synchronizationQueued = false;
              synchronize();
            }
          });
        return;
      }

      if (shown && sameBounds(lastShownBounds, bounds)) return;
      lastShownBounds = bounds;
      synchronizationPending = true;
      const updateBounds = shown ? api.resize : api.show;
      void (async () => updateBounds(currentEditorId, bounds))()
        .then(() => {
          if (!disposed && editorId === currentEditorId) shown = true;
        })
        .catch((error) => {
          if (disposed || editorId !== currentEditorId) return;
          lastShownBounds = null;
          // A failed resize may mean the native view was disposed while the
          // Workbench layout was changing. Re-attach on the next layout pass
          // instead of assuming this lease is still visible.
          shown = false;
          onFailureRef.current(error);
        })
        .finally(() => {
          if (disposed || editorId !== currentEditorId) return;
          synchronizationPending = false;
          if (synchronizationQueued) {
            synchronizationQueued = false;
            synchronize();
          }
        });
    };

    const requestLayout = () => {
      if (disposed || editorId === null) return;
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(synchronize);
    };
    syncVisibilityRef.current = requestLayout;

    const observer = new ResizeObserver(requestLayout);
    const mutations = new MutationObserver(requestLayout);
    // The editor is an Electron BrowserView rather than a child of this DOM
    // node. A sibling panel can therefore move this host without changing its
    // own size (for example, when the file tree closes). Observe the layout
    // chain too so the BrowserView always receives the host's current bounds.
    for (
      let layoutAncestor: Element | null = host;
      layoutAncestor;
      layoutAncestor = layoutAncestor.parentElement
    ) {
      observer.observe(layoutAncestor);
      mutations.observe(layoutAncestor, {
        attributeFilter: [
          "class",
          "hidden",
          "style",
          "data-catalyst-native-surface-hidden",
        ],
        attributes: true,
        childList: true,
        subtree: false,
      });
    }
    window.addEventListener("resize", requestLayout);
    window.addEventListener("scroll", requestLayout, true);
    window.addEventListener("transitionend", requestLayout, true);
    window.visualViewport?.addEventListener("resize", requestLayout);
    window.visualViewport?.addEventListener("scroll", requestLayout);
    window.addEventListener("cata-office:layout", requestLayout);
    const requiresReadOnly = !!source || /\.(?:tsv|xls|xlsm)$/i.test(path);
    const options = source
      ? {
          readOnly: true,
          expectedDigest: source.digest,
          anchor: {
            ...source.table,
            ...(source.page ? { page: source.page } : {}), ...(source.quote ? { quote: source.quote } : {}),
          },
        }
      : requiresReadOnly ? { readOnly: true } : undefined;
    const opening = refreshContext !== undefined
      ? api.open(path, options, refreshContext)
      : options ? api.open(path, options) : api.open(path);
    void opening
      .then((opened) => {
        if (disposed) {
          void api.close(opened.id);
          return;
        }
        if (requiresReadOnly && opened.readOnly !== true) {
          void api.close(opened.id, { retainOnCancel: true });
          throw new Error("Office 宿主尚未支持只读预览，请重新启动开发版。");
        }
        editorId = opened.id;
        synchronizeAnchor();
        closeRequestChangeRef.current?.({
          leaseId: opened.id,
          closeMany: (leaseIds) => api.closeMany(leaseIds),
        });
        requestLayout();
      })
      .catch((error) => onFailureRef.current(error));
    return () => {
      disposed = true;
      synchronizeAnchorRef.current = null;
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", requestLayout);
      window.removeEventListener("scroll", requestLayout, true);
      window.removeEventListener("transitionend", requestLayout, true);
      window.visualViewport?.removeEventListener("resize", requestLayout);
      window.visualViewport?.removeEventListener("scroll", requestLayout);
      window.removeEventListener("cata-office:layout", requestLayout);
      cancelAnimationFrame(resizeFrame);
      if (syncVisibilityRef.current === requestLayout) {
        syncVisibilityRef.current = null;
      }
      closeRequestChangeRef.current?.(null);
      if (editorId !== null) {
        const closingEditorId = editorId;
        // React can dispose this host for reasons other than an explicit tab
        // close (for example, a preview replacement). A guarded close may
        // deliberately return false for dirty content, so hide first: a native
        // BrowserView must never remain over a React surface that no longer
        // owns its geometry.
        void (async () => api.hide(closingEditorId))()
          .catch(() => undefined)
          .then(() => api.close(closingEditorId, { retainOnCancel: true }));
      }
    };
  }, [path, source?.digest, refreshContext]);

  return <div className="cata-office-editor-preview" data-catalyst-native-surface="true" ref={hostRef} />;
}
