import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";

const DEFAULT_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 };

export class VisibleBrowserSurface {
  #attachedView = null;
  #bounds = null;
  #session = null;
  #windowProvider;
  #lifecycle;

  constructor(windowProvider, initialBounds = DEFAULT_BOUNDS, lifecycle = {}) {
    this.#windowProvider = windowProvider;
    this.#lifecycle = lifecycle;
    this.#bounds = normalizeBounds(initialBounds);
  }

  show(session, bounds, view) {
    this.#session = session;
    if (bounds) this.#bounds = normalizeBounds(bounds) || this.#bounds;
    this.#attach(view);
  }

  resize(session, bounds, view) {
    if (session !== this.#session) return false;
    const nextBounds = normalizeBounds(bounds);
    if (!nextBounds) return false;
    this.#bounds = nextBounds;
    this.#attach(view);
    return true;
  }

  hide(session, options = {}) {
    // The session guard stops one logical session from tearing down another's view. But a UI-driven hide
    // (panel unmounted / user navigated away) must detach whatever is on screen — otherwise, if the agent
    // pushed a page under a different session after the panel last showed, the hardcoded "catalyst-agent-
    // browser" hide no-ops and the view lingers as an invisible click-swallowing layer over the new page.
    if (!options.force && session && session !== this.#session) return false;
    this.#detach();
    this.#session = null;
    return true;
  }

  close(session, options) {
    return this.hide(session, options);
  }

  snapshot() {
    return { visible: this.#attachedView !== null, session: this.#session };
  }

  #attach(view) {
    const win = this.#windowProvider();
    if (!win || win.isDestroyed?.() || !this.#bounds) return;
    if (this.#attachedView && this.#attachedView !== view) {
      safeRemoveBrowserView(win, this.#attachedView);
      this.#lifecycle.detached?.(this.#attachedView);
    }
    if (!win.getBrowserViews?.().includes(view)) {
      this.#lifecycle.attached?.(view);
      win.addBrowserView(view);
    }
    // The renderer reports bounds from getBoundingClientRect() in CSS px. Chromium defines 1 CSS px === 1
    // DIP, and BrowserView.setBounds() takes DIP — so the container rect maps to the view 1:1 with NO
    // scale conversion. (A prior dpr/scaleFactor "conversion" wrongly shrank the view on some displays.)
    // No setAutoResize — it fights the explicit setBounds the ResizeObserver already issues.
    // Clamp to the window content area so the view never spills past the window edge. The renderer's
    // container can measure wider than the viewport (a flex ancestor without min-width:0 overflows),
    // which would push the embedded page's right side off-screen (e.g. a login button becomes
    // unclickable). getContentBounds() is DIP == CSS px, matching the renderer's bounds 1:1.
    const content = win.getContentBounds?.() ?? { width: this.#bounds.x + this.#bounds.width, height: this.#bounds.y + this.#bounds.height };
    const x = Math.max(0, this.#bounds.x);
    const y = Math.max(0, this.#bounds.y);
    view.setBounds({
      x,
      y,
      width: Math.max(1, Math.min(this.#bounds.width, content.width - x)),
      height: Math.max(1, Math.min(this.#bounds.height, content.height - y)),
    });
    win.setTopBrowserView?.(view);
    this.#attachedView = view;
  }

  #detach() {
    const win = this.#windowProvider();
    if (win && this.#attachedView) safeRemoveBrowserView(win, this.#attachedView);
    if (this.#attachedView) this.#lifecycle.detached?.(this.#attachedView);
    this.#attachedView = null;
  }
}

function safeRemoveBrowserView(win, view) {
  try {
    if (win.getBrowserViews?.().includes(view)) win.removeBrowserView(view);
  } catch (error) {
    // error-policy: best-effort native view detach cannot change the hidden Browser surface state
    recordElectronBestEffortFailure("browser.surface.detach", error);
  }
}

function normalizeBounds(bounds = {}) {
  const x = Math.max(0, Math.round(Number(bounds.x) || 0));
  const y = Math.max(0, Math.round(Number(bounds.y) || 0));
  const width = Math.round(Number(bounds.width) || 0);
  const height = Math.round(Number(bounds.height) || 0);
  if (width < 80 || height < 80) return null;
  // Preserve the renderer's devicePixelRatio so #attach can convert CSS px → DIP against the display.
  return { x, y, width, height };
}
