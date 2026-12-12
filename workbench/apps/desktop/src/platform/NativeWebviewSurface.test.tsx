import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CatalystDialog } from "../ui/components/dialog/CatalystDialog";
import { LocalApiError } from "../local-backend/local-api-error";
import { useNativeSurfaceOccluded } from "../ui/overlay/native-surface-occlusion";
import { useOverlayOcclusionRegistration } from "../ui/overlay/overlay-occlusion-presence";
import { NativeWebviewSurface } from "./NativeWebviewSurface";
import type { NativeWebviewBridge } from "./native-webview-bridge";

vi.mock("../ui/overlay/native-surface-occlusion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/overlay/native-surface-occlusion")>();
  return {
    ...actual,
    useNativeSurfaceOccluded: vi.fn(actual.useNativeSurfaceOccluded),
  };
});

let resizeCallbacks: ResizeObserverCallback[] = [];

class ResizeObserverStub {
  observe = vi.fn();
  disconnect = vi.fn();

  constructor(callback: ResizeObserverCallback) {
    resizeCallbacks.push(callback);
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, reject, resolve };
}

function OverlayOccluder({ active }: { active: boolean }) {
  useOverlayOcclusionRegistration(active);
  return null;
}

function stubLayout() {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(770);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 280,
    y: 100,
    top: 100,
    right: 1180,
    bottom: 740,
    left: 280,
    width: 900,
    height: 640,
    toJSON: () => ({}),
  }));
}

beforeEach(() => {
  resizeCallbacks = [];
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  stubLayout();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("NativeWebviewSurface", () => {
  it("keeps the current StrictMode session open when the stale show finishes last", async () => {
    const firstShow = deferred<void>();
    const secondShow = deferred<void>();
    const bridge: NativeWebviewBridge = {
      show: vi.fn()
        .mockImplementationOnce(() => firstShow.promise)
        .mockImplementationOnce(() => secondShow.promise),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };

    const view = render(
      <StrictMode>
        <NativeWebviewSurface
          active
          bridge={bridge}
          logicalSessionId="article:wechat-7"
          owner="selected-channel-wechat"
          url="https://mp.weixin.qq.com/s/article"
        />
      </StrictMode>,
    );

    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(2));
    const show = vi.mocked(bridge.show);
    const staleSession = show.mock.calls[0]![0].sessionId;
    const currentSession = show.mock.calls[1]![0].sessionId;
    expect(staleSession).toMatch(/^article:wechat-7:surface:/);
    expect(currentSession).toMatch(/^article:wechat-7:surface:/);
    expect(currentSession).not.toBe(staleSession);

    await act(async () => secondShow.resolve());
    await waitFor(() => expect(bridge.resize).toHaveBeenCalledWith(
      "selected-channel-wechat",
      currentSession,
      { x: 280, y: 100, width: 900, height: 640 },
      { width: 1280, height: 770 },
    ));
    await act(async () => firstShow.resolve());
    expect(bridge.close).toHaveBeenCalledWith("selected-channel-wechat", staleSession);
    expect(bridge.close).not.toHaveBeenCalledWith("selected-channel-wechat", currentSession);
    expect(screen.getByLabelText("在线原文内容")).toBeVisible();

    view.unmount();
    expect(bridge.close).toHaveBeenCalledWith("selected-channel-wechat", currentSession);
  });

  it("waits through an initial zero layout and shows once at the first positive size", async () => {
    let bounds = { x: 0, y: 52, width: 0, height: 0 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      ...bounds,
      top: bounds.y,
      right: bounds.x + bounds.width,
      bottom: bounds.y + bounds.height,
      left: bounds.x,
      toJSON: () => ({}),
    }));
    const pendingShow = deferred<void>();
    const bridge: NativeWebviewBridge = {
      show: vi.fn(() => pendingShow.promise),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    render(
      <NativeWebviewSurface
        active
        bridge={bridge}
        logicalSessionId="article:wechat-zero"
        owner="selected-channel-wechat"
        url="https://mp.weixin.qq.com/s/zero"
      />,
    );

    expect(bridge.show).not.toHaveBeenCalled();
    expect(resizeCallbacks).toHaveLength(1);
    bounds = { x: 0, y: 52, width: 800, height: 600 };
    resizeCallbacks[0]?.([], {} as ResizeObserver);
    resizeCallbacks[0]?.([], {} as ResizeObserver);
    expect(bridge.show).toHaveBeenCalledOnce();

    await act(async () => pendingShow.resolve());
    await waitFor(() => expect(bridge.resize).toHaveBeenCalledWith(
      "selected-channel-wechat",
      expect.stringMatching(/^article:wechat-zero:surface:/),
      { x: 0, y: 52, width: 800, height: 600 },
      { width: 1280, height: 770 },
    ));
  });

  it("allocates a new physical session after reactivation and reload", async () => {
    const bridge: NativeWebviewBridge = {
      show: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const baseProps = {
      bridge,
      logicalSessionId: "article:rss-1",
      owner: "selected-channel-rss" as const,
      url: "https://news.example/1",
    };
    const view = render(<NativeWebviewSurface {...baseProps} active reloadToken={0} />);
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(1));
    const firstSession = vi.mocked(bridge.show).mock.calls[0]![0].sessionId;

    view.rerender(<NativeWebviewSurface {...baseProps} active={false} reloadToken={0} />);
    await waitFor(() => expect(bridge.close).toHaveBeenCalledWith(
      "selected-channel-rss",
      firstSession,
    ));

    view.rerender(<NativeWebviewSurface {...baseProps} active reloadToken={0} />);
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(2));
    const secondSession = vi.mocked(bridge.show).mock.calls[1]![0].sessionId;
    expect(secondSession).not.toBe(firstSession);

    view.rerender(<NativeWebviewSurface {...baseProps} active reloadToken={1} />);
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(3));
    const thirdSession = vi.mocked(bridge.show).mock.calls[2]![0].sessionId;
    expect(thirdSession).not.toBe(secondSession);
    expect(bridge.close).toHaveBeenCalledWith("selected-channel-rss", secondSession);
  });

  it("closes while a Cata modal is open and reopens after it closes", async () => {
    const bridge: NativeWebviewBridge = {
      show: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const renderSurface = (dialogOpen: boolean) => (
      <>
        <NativeWebviewSurface
          active
          bridge={bridge}
          logicalSessionId="article:wechat-modal"
          owner="selected-channel-wechat"
          url="https://mp.weixin.qq.com/s/modal"
        />
        <CatalystDialog.Root onOpenChange={vi.fn()} open={dialogOpen}>
          <CatalystDialog.Portal>
            <CatalystDialog.Viewport>
              <CatalystDialog.Popup>
                <CatalystDialog.Title>覆盖原生预览</CatalystDialog.Title>
                <button type="button">关闭</button>
              </CatalystDialog.Popup>
            </CatalystDialog.Viewport>
          </CatalystDialog.Portal>
        </CatalystDialog.Root>
      </>
    );
    const view = render(renderSurface(false));
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(1));
    const firstSession = vi.mocked(bridge.show).mock.calls[0]![0].sessionId;

    view.rerender(renderSurface(true));
    await waitFor(() => expect(bridge.close).toHaveBeenCalledWith(
      "selected-channel-wechat",
      firstSession,
    ));
    expect(screen.getByRole("dialog", { name: "覆盖原生预览" })).toBeVisible();

    view.rerender(renderSurface(false));
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(2));
    expect(vi.mocked(bridge.show).mock.calls[1]![0].sessionId).not.toBe(firstSession);
  });

  it("closes for an occluding non-modal overlay and reopens after it closes", async () => {
    const bridge: NativeWebviewBridge = {
      show: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const renderSurface = (overlayOpen: boolean) => (
      <>
        <NativeWebviewSurface
          active
          bridge={bridge}
          logicalSessionId="article:rss-overlay"
          owner="selected-channel-rss"
          url="https://news.example/overlay"
        />
        <OverlayOccluder active={overlayOpen} />
      </>
    );
    const view = render(renderSurface(false));
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(1));
    const firstSession = vi.mocked(bridge.show).mock.calls[0]![0].sessionId;

    view.rerender(renderSurface(true));
    await waitFor(() => expect(bridge.close).toHaveBeenCalledWith(
      "selected-channel-rss",
      firstSession,
    ));

    view.rerender(renderSurface(false));
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(2));
  });

  it("remains closed until both modal and explicit occlusion clear", async () => {
    const bridge: NativeWebviewBridge = {
      show: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const Harness = ({ modal, overlay }: { modal: boolean; overlay: boolean }) => (
      <>
        <NativeWebviewSurface
          active
          bridge={bridge}
          logicalSessionId="article:rss-combined-occlusion"
          owner="selected-channel-rss"
          url="https://news.example/combined-occlusion"
        />
        <CatalystDialog.Root onOpenChange={vi.fn()} open={modal}>
          <CatalystDialog.Portal>
            <CatalystDialog.Viewport>
              <CatalystDialog.Popup>
                <CatalystDialog.Title>覆盖原生预览</CatalystDialog.Title>
              </CatalystDialog.Popup>
            </CatalystDialog.Viewport>
          </CatalystDialog.Portal>
        </CatalystDialog.Root>
        <OverlayOccluder active={overlay} />
      </>
    );

    vi.mocked(useNativeSurfaceOccluded).mockClear();
    const view = render(<Harness modal={false} overlay={false} />);
    await waitFor(() => expect(bridge.show).toHaveBeenCalledOnce());
    view.rerender(<Harness modal overlay />);
    await waitFor(() => expect(bridge.close).toHaveBeenCalledOnce());
    view.rerender(<Harness modal={false} overlay />);
    expect(bridge.show).toHaveBeenCalledOnce();
    view.rerender(<Harness modal={false} overlay={false} />);
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(2));
    expect(useNativeSurfaceOccluded).toHaveBeenCalled();
  });

  it("closes the failed physical session before showing the error", async () => {
    const recordDiagnostic = vi.fn(async () => undefined);
    vi.stubGlobal("catalystDesktop", { diagnostics: { record: recordDiagnostic } });
    const failure = new LocalApiError(503, {
      code: "native_webview_show_failed",
      message: "The online article could not be opened.",
      action: "Retry after checking the network.",
      retryable: true,
      diagnostic: {
        source: "electron",
        rawCode: "ERR_CONNECTION_RESET",
        rawMessage: "the native guest connection was reset",
        rawAction: null,
      },
    });
    const bridge: NativeWebviewBridge = {
      show: vi.fn(async () => { throw failure; }),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };

    render(
      <NativeWebviewSurface
        active
        bridge={bridge}
        logicalSessionId="article:rss-1"
        owner="selected-channel-rss"
        url="https://news.example/1"
      />,
    );

    expect(await screen.findByRole("alert")).toHaveAttribute("data-error-code", "native_webview_show_failed");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("the native guest connection was reset");
    const failedSession = vi.mocked(bridge.show).mock.calls[0]![0].sessionId;
    expect(failedSession).toMatch(/^article:rss-1:surface:/);
    expect(bridge.close).toHaveBeenCalledWith("selected-channel-rss", failedSession);
    expect(recordDiagnostic).toHaveBeenCalledTimes(1);
    expect(recordDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
      code: "native_webview_show_failed",
      operation: "native-webview.session",
    }));
  });

  it("ignores a stale resize failure after reload", async () => {
    const staleResize = deferred<void>();
    const bridge: NativeWebviewBridge = {
      show: vi.fn(async () => undefined),
      resize: vi.fn()
        .mockImplementationOnce(() => staleResize.promise)
        .mockResolvedValue(undefined),
      close: vi.fn(async () => undefined),
    };
    const props = {
      active: true,
      bridge,
      logicalSessionId: "article:rss-1",
      owner: "selected-channel-rss" as const,
      url: "https://news.example/1",
    };
    const view = render(<NativeWebviewSurface {...props} reloadToken={0} />);
    await waitFor(() => expect(bridge.resize).toHaveBeenCalledTimes(1));

    view.rerender(<NativeWebviewSurface {...props} reloadToken={1} />);
    await waitFor(() => expect(bridge.show).toHaveBeenCalledTimes(2));
    const currentSession = vi.mocked(bridge.show).mock.calls[1]![0].sessionId;
    await act(async () => staleResize.reject(new Error("stale resize")));

    expect(screen.queryByRole("alert")).toBeNull();
    expect(bridge.close).not.toHaveBeenCalledWith("selected-channel-rss", currentSession);
  });
});
