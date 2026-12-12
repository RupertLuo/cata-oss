// Owns native browser visibility and controls. Tabs and status have one controller owner.
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Minus,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { useNativeSurfaceOccluded } from "../../../ui/overlay/native-surface-occlusion";
import { canOpenInDefaultBrowser, openInDefaultBrowser } from "../../../platform/browser-host";
import {
  useBrowserController,
  steppedZoom,
  ZOOM_STEPS,
  type BrowserController,
} from "./useBrowserController";
const MINIMUM_NATIVE_SURFACE_SIZE = 80;

export function BrowserHostSurface({
  conversationId,
}: {
  conversationId: string | null;
}) {
  const controller = useBrowserController(conversationId);
  return <BrowserViewport controller={controller} />;
}

export function BrowserViewport({
  controller,
  active = true,
  showTabs = true,
}: {
  controller: BrowserController;
  active?: boolean;
  showTabs?: boolean;
}) {
  const {
    browser,
    url,
    addressDraft,
    setAddressDraft,
    zoom,
    tabs,
    pageId,
    error,
    showFailure,
    receiveStatus,
    currentBrowser,
    changeTab,
    navigate,
    applyZoom,
  } = controller;
  const viewportRef = useRef<HTMLDivElement>(null);
  const nativeSurfaceOccluded = useNativeSurfaceOccluded();
  useLayoutEffect(() => {
    if (!browser) return;
    if (!active || nativeSurfaceOccluded) {
      void browser.hide();
      return;
    }
    const viewport = viewportRef.current;
    if (!viewport) return;
    let disposed = false;
    let synchronizationPending = false;
    let synchronizationQueued = false;
    const syncBounds = () => {
      if (disposed) return;
      if (synchronizationPending) {
        synchronizationQueued = true;
        return;
      }
      const bounds = clippedBoundsFor(viewport);
      if (!bounds) {
        void browser.hide();
        return;
      }
      synchronizationPending = true;
      void browser
        .show(bounds)
        .then((next) => {
          if (!disposed) receiveStatus(next);
        })
        .catch((error: unknown) => {
          if (!disposed) showFailure("browser_operation_failed", error);
        })
        .finally(() => {
          synchronizationPending = false;
          if (!disposed && synchronizationQueued) {
            synchronizationQueued = false;
            syncBounds();
          }
        });
    };
    syncBounds();
    const observer = new ResizeObserver(syncBounds);
    const mutations = new MutationObserver(syncBounds);
    observer.observe(viewport);
    for (
      let ancestor: HTMLElement | null = viewport;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      // Switching compact overlays changes visibility without changing bounds.
      mutations.observe(ancestor, {
        attributes: true,
        attributeFilter: ["hidden", "data-catalyst-native-surface-hidden"],
      });
      if (
        ancestor.hasAttribute("data-catalyst-docked-side-panel") ||
        ancestor.hasAttribute("data-catalyst-docked-layout")
      ) {
        observer.observe(ancestor);
      }
    }
    window.addEventListener("resize", syncBounds);
    window.addEventListener("scroll", syncBounds, true);
    window.visualViewport?.addEventListener("resize", syncBounds);
    window.visualViewport?.addEventListener("scroll", syncBounds);
    return () => {
      disposed = true;
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", syncBounds);
      window.removeEventListener("scroll", syncBounds, true);
      window.visualViewport?.removeEventListener("resize", syncBounds);
      window.visualViewport?.removeEventListener("scroll", syncBounds);
      void browser.hide();
    };
  }, [
    active,
    browser,
    nativeSurfaceOccluded,
    pageId,
    receiveStatus,
    showFailure,
  ]);

  return (
    <section className="right-browser-surface">
      {showTabs ? (
        <div className="browser-tabs" role="tablist" aria-label="浏览器标签页">
          {tabs.map((tab) => (
            <div className="browser-tab" key={tab.page}>
              <button
                type="button"
                role="tab"
                aria-selected={tab.active}
                title={tab.url}
                onClick={() => void changeTab("select", tab.page)}
              >
                {tab.title || tab.url || "新标签页"}
              </button>
              <button
                type="button"
                aria-label={`关闭标签页 ${tab.title || tab.url || "新标签页"}`}
                onClick={() => void changeTab("close", tab.page)}
              >
                <X size={12} />
              </button>
            </div>
          ))}
          <button
            type="button"
            aria-label="新建标签页"
            onClick={() => void changeTab("new")}
          >
            <Plus size={15} />
          </button>
        </div>
      ) : null}
      {error && (
        <div className="browser-error">
          <ErrorNotice compact context="浏览器" failure={error} />
        </div>
      )}
      <form className="browser-toolbar" onSubmit={navigate}>
        <button
          aria-label="在默认浏览器中打开"
          title="在默认浏览器中打开"
          disabled={
            !/^https?:\/\//i.test(url) ||
            !canOpenInDefaultBrowser()
          }
          onClick={() => {
            void openInDefaultBrowser(url)
              .then((result) => {
                if (
                  currentBrowser.current === browser &&
                  result.status === "failed"
                )
                  showFailure(
                    "browser_operation_failed",
                    "Default browser open failed.",
                  );
              })
              .catch(() => {
                if (currentBrowser.current === browser)
                  showFailure(
                    "browser_operation_failed",
                    "Default browser open failed.",
                  );
              });
          }}
          type="button"
        >
          <ExternalLink aria-hidden="true" size={14} />
        </button>
        <button
          aria-label="后退"
          onClick={() => void browser?.back()}
          type="button"
        >
          <ArrowLeft aria-hidden="true" size={15} />
        </button>
        <button
          aria-label="前进"
          onClick={() => void browser?.forward()}
          type="button"
        >
          <ArrowRight aria-hidden="true" size={15} />
        </button>
        <button
          aria-label="刷新"
          onClick={() => void browser?.reload()}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={14} />
        </button>
        <input
          aria-label="浏览器地址"
          onChange={(event) => setAddressDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setAddressDraft(null);
            }
          }}
          spellCheck={false}
          value={addressDraft ?? url}
        />
        <div className="browser-zoom">
          <button
            aria-label="缩小"
            disabled={zoom <= ZOOM_STEPS[0]}
            onClick={() => applyZoom(steppedZoom(zoom, -1))}
            type="button"
          >
            <Minus aria-hidden="true" size={14} />
          </button>
          <button
            aria-label={`缩放 ${Math.round(zoom * 100)}%，点击恢复 100%`}
            className="browser-zoom-level"
            onClick={() => applyZoom(1)}
            type="button"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            aria-label="放大"
            disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
            onClick={() => applyZoom(steppedZoom(zoom, 1))}
            type="button"
          >
            <Plus aria-hidden="true" size={14} />
          </button>
        </div>
      </form>
      <div
        aria-label="Cata 浏览器视图"
        className="browser-native-viewport"
        data-catalyst-native-surface="true"
        ref={viewportRef}
      />
    </section>
  );
}

function clippedBoundsFor(viewport: HTMLElement) {
  if (
    viewport.closest('[hidden], [data-catalyst-native-surface-hidden="true"]')
  ) {
    return null;
  }
  if (viewport.offsetParent === null) return null;
  const rect = viewport.getBoundingClientRect();
  const panel = viewport.closest<HTMLElement>(
    "[data-catalyst-docked-side-panel]",
  );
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
  if (![left, top, right, bottom].every(Number.isFinite)) {
    return null;
  }
  const x = Math.round(left);
  const y = Math.round(top);
  const width = Math.round(right) - x;
  const height = Math.round(bottom) - y;
  if (
    width < MINIMUM_NATIVE_SURFACE_SIZE ||
    height < MINIMUM_NATIVE_SURFACE_SIZE
  ) {
    return null;
  }
  return {
    x,
    y,
    width,
    height,
    dpr: window.devicePixelRatio || 1,
  };
}
