import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";

import { QccLoginSurface } from "./QccLoginSurface";

let resizeCallback: ResizeObserverCallback | null = null;

class ResizeObserverStub {
  observe = vi.fn();
  disconnect = vi.fn();

  constructor(callback: ResizeObserverCallback) {
    resizeCallback = callback;
  }
}

beforeEach(() => {
  resizeCallback = null;
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("QccLoginSurface", () => {
  it("shows and resizes only through the constrained QCC desktop surface", async () => {
    const show = vi.fn(async () => ({ ready: true, handle: "opaque-surface-handle-1" }));
    const resize = vi.fn(async () => ({ ready: true }));
    const hide = vi.fn(async () => ({ ready: true }));
    const setZoom = vi.fn(async () => ({ ready: true }));
    vi.stubGlobal("catalystDesktop", { qccBrowserSurface: { show, resize, hide, setZoom } });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 10.4,
      y: 52.2,
      width: 799.6,
      height: 600.4,
      top: 52.2,
      right: 810,
      bottom: 652.6,
      left: 10.4,
      toJSON: () => ({}),
    });

    const view = render(<QccLoginSurface active />);

    expect(screen.getByLabelText("企查查登录页面")).toBeVisible();
    await waitFor(() => expect(show).toHaveBeenCalledWith({
      x: 10,
      y: 52,
      width: 800,
      height: 600,
    }));
    resizeCallback?.([], {} as ResizeObserver);
    await waitFor(() => expect(resize).toHaveBeenCalledWith(
      "opaque-surface-handle-1",
      { x: 10, y: 52, width: 800, height: 600 },
    ));

    view.rerender(<QccLoginSurface active={false} />);
    await waitFor(() => expect(hide).toHaveBeenCalledWith("opaque-surface-handle-1"));
    expect(setZoom).toHaveBeenCalledWith("opaque-surface-handle-1", 1);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("waits for a positive first layout before showing the surface", async () => {
    const show = vi.fn(async () => ({ ready: true, handle: "opaque-surface-handle-1" }));
    const resize = vi.fn(async () => ({ ready: true }));
    const hide = vi.fn(async () => ({ ready: true }));
    const setZoom = vi.fn(async () => ({ ready: true }));
    vi.stubGlobal("catalystDesktop", { qccBrowserSurface: { show, resize, hide, setZoom } });
    let rect = { x: 0, y: 52, width: 0, height: 0 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      ...rect,
      top: rect.y,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
      left: rect.x,
      toJSON: () => ({}),
    }));

    render(<QccLoginSurface active />);
    expect(show).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();

    rect = { x: 0, y: 52, width: 800, height: 600 };
    resizeCallback?.([], {} as ResizeObserver);
    await waitFor(() => expect(show).toHaveBeenCalledWith(rect));
    expect(resize).not.toHaveBeenCalled();
  });

  it("does not restore a surface after becoming inactive while show is pending", async () => {
    let finishShow!: (result: { ready: true; handle: string }) => void;
    const show = vi.fn(() => new Promise<{ ready: true; handle: string }>((resolve) => {
      finishShow = resolve;
    }));
    const resize = vi.fn(async () => ({ ready: true }));
    const hide = vi.fn(async () => ({ ready: true }));
    const setZoom = vi.fn(async () => ({ ready: true }));
    vi.stubGlobal("catalystDesktop", { qccBrowserSurface: { show, resize, hide, setZoom } });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 52, width: 800, height: 600,
      top: 52, right: 800, bottom: 652, left: 0,
      toJSON: () => ({}),
    });
    const view = render(<QccLoginSurface active />);
    await waitFor(() => expect(show).toHaveBeenCalledOnce());

    view.rerender(<QccLoginSurface active={false} />);
    expect(hide).not.toHaveBeenCalled();
    finishShow({ ready: true, handle: "opaque-stale-handle-1" });
    await waitFor(() => expect(hide).toHaveBeenCalledWith("opaque-stale-handle-1"));

    expect(show).toHaveBeenCalledTimes(1);
    expect(resize).not.toHaveBeenCalled();
    expect(setZoom).not.toHaveBeenCalled();
  });

  it("keeps the newer StrictMode handle when the first show resolves late", async () => {
    const resolvers: Array<(result: { ready: true; handle: string }) => void> = [];
    const show = vi.fn(() => new Promise<{ ready: true; handle: string }>((resolve) => {
      resolvers.push(resolve);
    }));
    const resize = vi.fn(async () => ({ ready: true }));
    const hide = vi.fn(async () => ({ ready: true }));
    const setZoom = vi.fn(async () => ({ ready: true }));
    vi.stubGlobal("catalystDesktop", { qccBrowserSurface: { show, resize, hide, setZoom } });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 52, width: 800, height: 600,
      top: 52, right: 800, bottom: 652, left: 0,
      toJSON: () => ({}),
    });

    render(<StrictMode><QccLoginSurface active /></StrictMode>);
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    resolvers[1]({ ready: true, handle: "opaque-current-handle-2" });
    await waitFor(() => expect(setZoom).toHaveBeenCalledWith("opaque-current-handle-2", 1));
    resolvers[0]({ ready: true, handle: "opaque-expired-handle-1" });
    await waitFor(() => expect(hide).toHaveBeenCalledWith("opaque-expired-handle-1"));

    resizeCallback?.([], {} as ResizeObserver);
    await waitFor(() => expect(resize).toHaveBeenCalledWith(
      "opaque-current-handle-2",
      { x: 0, y: 52, width: 800, height: 600 },
    ));
    expect(hide).not.toHaveBeenCalledWith("opaque-current-handle-2");
  });
});
