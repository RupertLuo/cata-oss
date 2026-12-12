import { useEffect, useLayoutEffect, useRef } from "react";
import { recordBestEffortFailureHandler, recordFailure } from "./error-diagnostics";
import "./QccLoginSurface.css";

export function QccLoginSurface({ active, zoom = 1 }: { active: boolean; zoom?: number }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const leaseRef = useRef<{ generation: symbol; handle: string } | null>(null);
  const generationRef = useRef<symbol | null>(null);
  const synchronizeRef = useRef<() => void>(() => {});
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!active || !viewport) return;
    const generation = Symbol("qcc-surface-generation");
    generationRef.current = generation;
    let disposed = false;
    let opening = false;
    let staleRetries = 0;
    const measure = () => {
      const rect = viewport.getBoundingClientRect();
      return {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    };
    const clearLease = (handle: string) => {
      const lease = leaseRef.current;
      if (lease?.generation !== generation || lease.handle !== handle) return false;
      leaseRef.current = null;
      return true;
    };
    const retryAfterStaleLease = () => {
      if (staleRetries >= 1) return;
      staleRetries += 1;
      queueMicrotask(() => {
        if (!disposed && generationRef.current === generation) synchronizeRef.current();
      });
    };
    const synchronize = () => {
      const bounds = measure();
      if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
          || bounds.width <= 0 || bounds.height <= 0) return;
      const lease = leaseRef.current;
      if (lease?.generation === generation) {
        const handle = lease.handle;
        void window.catalystDesktop.qccBrowserSurface.resize(handle, bounds).then((result) => {
          if (result.ready) staleRetries = 0;
          if (!result.ready && clearLease(handle)) {
            // error-policy: best-effort stale resize cleanup cannot make the invalid lease current
            void window.catalystDesktop.qccBrowserSurface.hide(handle)
              .catch(recordBestEffortFailureHandler("qcc-browser.hide-stale-resize"));
            retryAfterStaleLease();
          }
        }, (error) => {
          recordFailure("qcc-browser.resize", error);
          if (clearLease(handle)) {
            // error-policy: best-effort failed resize cleanup cannot replace the reported resize failure
            void window.catalystDesktop.qccBrowserSurface.hide(handle)
              .catch(recordBestEffortFailureHandler("qcc-browser.hide-failed-resize"));
            retryAfterStaleLease();
          }
        });
        return;
      }
      if (opening) return;
      opening = true;
      void window.catalystDesktop.qccBrowserSurface.show(bounds).then((result) => {
        opening = false;
        if (!result.ready || !validSurfaceHandle(result.handle)) return;
        if (disposed || generationRef.current !== generation) {
          // error-policy: best-effort stale show cleanup cannot attach the expired Renderer generation
          void window.catalystDesktop.qccBrowserSurface.hide(result.handle)
            .catch(recordBestEffortFailureHandler("qcc-browser.hide-stale-show"));
          return;
        }
        leaseRef.current = { generation, handle: result.handle };
        // error-policy: best-effort initial zoom failure cannot change the QCC authority lease
        void window.catalystDesktop.qccBrowserSurface.setZoom(result.handle, zoomRef.current)
          .then((zoomResult) => {
            if (zoomResult.ready) staleRetries = 0;
            if (!zoomResult.ready && clearLease(result.handle)) {
              // error-policy: best-effort invalid zoom cleanup cannot make the rejected lease current
              void window.catalystDesktop.qccBrowserSurface.hide(result.handle)
                .catch(recordBestEffortFailureHandler("qcc-browser.hide-invalid-zoom"));
              retryAfterStaleLease();
            }
          })
          .catch(recordBestEffortFailureHandler("qcc-browser.zoom-initial"));
      }, (error) => {
        opening = false;
        recordFailure("qcc-browser.show", error);
      });
    };
    synchronizeRef.current = synchronize;
    synchronize();
    const observer = new ResizeObserver(synchronize);
    observer.observe(viewport);
    return () => {
      disposed = true;
      observer.disconnect();
      if (generationRef.current === generation) generationRef.current = null;
      if (synchronizeRef.current === synchronize) synchronizeRef.current = () => {};
      const lease = leaseRef.current;
      if (lease?.generation === generation) {
        leaseRef.current = null;
        // error-policy: best-effort unmount cleanup cannot restore the disposed QCC surface
        void window.catalystDesktop.qccBrowserSurface.hide(lease.handle)
          .catch(recordBestEffortFailureHandler("qcc-browser.hide-unmount"));
      }
    };
  }, [active]);

  useEffect(() => {
    const lease = leaseRef.current;
    if (!active || !lease) return;
    // error-policy: best-effort QCC zoom failure cannot change Product Account authority
    void window.catalystDesktop.qccBrowserSurface.setZoom(lease.handle, zoom)
      .then((result) => {
        if (!result.ready && leaseRef.current === lease) {
          leaseRef.current = null;
          // error-policy: best-effort stale zoom cleanup cannot restore the invalid QCC handle
          void window.catalystDesktop.qccBrowserSurface.hide(lease.handle)
            .catch(recordBestEffortFailureHandler("qcc-browser.hide-stale-zoom"));
          queueMicrotask(() => synchronizeRef.current());
        }
      })
      .catch(recordBestEffortFailureHandler("qcc-browser.zoom"));
  }, [active, zoom]);

  return (
    <div
      aria-label="企查查登录页面"
      className="qcc-login-viewport"
      ref={viewportRef}
    />
  );
}

function validSurfaceHandle(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 16
    && value.length <= 128
    && !value.includes("\0");
}
