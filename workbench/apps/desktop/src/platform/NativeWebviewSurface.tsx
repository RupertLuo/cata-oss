import { useEffect, useRef, useState } from "react";

import { toAppFailure, type AppFailure } from "../local-backend/app-failure";
import { useNativeSurfaceOccluded } from "../ui/overlay/native-surface-occlusion";
import { ErrorNotice } from "../ui/patterns/error-notice/ErrorNotice";
import {
  allocateNativeWebviewSessionId,
  nativeWebviewBridge,
  type NativeWebviewBounds,
  type NativeWebviewBridge,
  type NativeWebviewOwner,
  type NativeWebviewViewport,
} from "./native-webview-bridge";
import { recordBestEffortFailureHandler, recordFailure } from "./error-diagnostics";
import "./NativeWebviewSurface.css";

interface NativeWebviewLayout {
  bounds: NativeWebviewBounds;
  viewport: NativeWebviewViewport;
}

export function NativeWebviewSurface({
  "aria-label": ariaLabel = "在线原文内容",
  active,
  bridge = nativeWebviewBridge,
  errorMessage = "在线原文无法打开，请检查网络后重试。",
  logicalSessionId,
  owner,
  reloadToken = 0,
  url,
}: {
  "aria-label"?: string;
  active: boolean;
  bridge?: NativeWebviewBridge;
  errorMessage?: string;
  logicalSessionId: string;
  owner: NativeWebviewOwner;
  reloadToken?: number;
  url: string;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const nativeSurfaceOccluded = useNativeSurfaceOccluded();
  const surfaceActive = active && !nativeSurfaceOccluded;

  useEffect(() => {
    if (!surfaceActive) return;
    setFailure(null);
    const viewport = viewportRef.current;
    if (!viewport) return;
    const sessionId = allocateNativeWebviewSessionId(logicalSessionId);
    let disposed = false;
    let shown = false;
    let showPending = false;
    let failureHandled = false;
    const failCurrentSession = (error: unknown, alreadyRecorded = false) => {
      if (failureHandled) return;
      failureHandled = true;
      if (!alreadyRecorded) recordFailure("native-webview.session", error);
      if (disposed) return;
      shown = false;
      setFailure(toAppFailure(error, {
        status: null,
        code: "native_webview_failed",
        message: errorMessage,
        action: "Retry after checking the network.",
        retryable: true,
        diagnostic: null,
      }));
      // error-policy: best-effort failed native-surface cleanup cannot replace the visible load failure
      void bridge.close(owner, sessionId)
        .catch(recordBestEffortFailureHandler("native-webview.close-after-failure"));
    };
    const synchronizeBounds = createSerializedBoundsSynchronizer({
      bridge,
      isDisposed: () => disposed,
      isShown: () => shown,
      measure: () => layoutFor(viewport),
      onFailure: failCurrentSession,
      owner,
      sessionId,
    });
    const synchronizeSurface = () => {
      if (disposed) return;
      const layout = layoutFor(viewport);
      const valid = validLayout(layout);
      if (shown) {
        if (!valid) {
          // Container became invisible (tab switched / navigated to another page → display:none, so the
          // rect collapses to 0). Detach the native view — otherwise it lingers on top of whatever
          // replaced us as an invisible layer that swallows every click.
          shown = false;
          // error-policy: best-effort hidden native-surface cleanup cannot change the inactive tab state
          void bridge.close(owner, sessionId)
            .catch(recordBestEffortFailureHandler("native-webview.close-hidden"));
          return;
        }
        synchronizeBounds();
        return;
      }
      if (showPending || failureHandled || !valid) return;
      showPending = true;
      void bridge.show({ owner, sessionId, url, ...layout }).then(
        () => {
          showPending = false;
          if (disposed) {
            // error-policy: best-effort disposed native-surface cleanup cannot change component ownership
            void bridge.close(owner, sessionId)
              .catch(recordBestEffortFailureHandler("native-webview.close-disposed"));
            return;
          }
          shown = true;
          synchronizeBounds();
        },
        (error) => {
          showPending = false;
          recordFailure("native-webview.session", error);
          failCurrentSession(error, true);
        },
      );
    };
    const observer = new ResizeObserver(synchronizeSurface);
    observer.observe(viewport);
    window.addEventListener("resize", synchronizeSurface);
    window.addEventListener("scroll", synchronizeSurface, true);
    window.visualViewport?.addEventListener("resize", synchronizeSurface);
    window.visualViewport?.addEventListener("scroll", synchronizeSurface);
    synchronizeSurface();
    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener("resize", synchronizeSurface);
      window.removeEventListener("scroll", synchronizeSurface, true);
      window.visualViewport?.removeEventListener("resize", synchronizeSurface);
      window.visualViewport?.removeEventListener("scroll", synchronizeSurface);
      // error-policy: best-effort native-surface cleanup cannot change component disposal
      void bridge.close(owner, sessionId)
        .catch(recordBestEffortFailureHandler("native-webview.close-unmount"));
    };
  }, [bridge, logicalSessionId, owner, reloadToken, surfaceActive, url]);

  return (
    <>
      {failure ? <ErrorNotice compact context="在线原文打开失败" failure={failure} /> : null}
      <div aria-label={ariaLabel} className="native-webview-viewport" data-catalyst-native-surface="true" ref={viewportRef} />
    </>
  );
}

function validLayout(layout: NativeWebviewLayout): boolean {
  const { x, y, width, height } = layout.bounds;
  return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0;
}

function layoutFor(element: HTMLElement): NativeWebviewLayout {
  const rect = element.getBoundingClientRect();
  return {
    bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    viewport: {
      width: document.documentElement.clientWidth,
      height: document.documentElement.clientHeight,
    },
  };
}

function createSerializedBoundsSynchronizer({
  bridge,
  isDisposed,
  isShown,
  measure,
  onFailure,
  owner,
  sessionId,
}: {
  bridge: NativeWebviewBridge;
  isDisposed(): boolean;
  isShown(): boolean;
  measure(): NativeWebviewLayout;
  onFailure(error: unknown): void;
  owner: NativeWebviewOwner;
  sessionId: string;
}): () => void {
  let resizePending = false;
  let resizeQueued = false;
  const synchronize = () => {
    if (isDisposed() || !isShown()) return;
    if (resizePending) {
      resizeQueued = true;
      return;
    }
    resizePending = true;
    const layout = measure();
    void bridge.resize(owner, sessionId, layout.bounds, layout.viewport).catch((error) => {
      onFailure(error);
    }).finally(() => {
      resizePending = false;
      if (!isDisposed() && resizeQueued) {
        resizeQueued = false;
        synchronize();
      }
    });
  };
  return synchronize;
}
