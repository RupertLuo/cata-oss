// Boundary: Browser native browser surface lifecycle and control tests.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CatalystDialog } from "../../../ui/components/dialog/CatalystDialog";
import { BrowserHostSurface, BrowserViewport } from "./BrowserHostSurface";
import { useBrowserController } from "./useBrowserController";
import { useOverlayOcclusionRegistration } from "../../../ui/overlay/overlay-occlusion-presence";

function OverlayOccluder({ active }: { active: boolean }) {
  useOverlayOcclusionRegistration(active);
  return null;
}

function SharedViewport({ active }: { active: boolean }) {
  const controller = useBrowserController("thread-a", true, active);
  return <BrowserViewport controller={controller} active={active} showTabs={false} />;
}

function rect({
  height,
  left,
  top,
  width,
}: {
  height: number;
  left: number;
  top: number;
  width: number;
}): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    top,
    width,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("BrowserHostSurface", () => {
  let browser: Record<string, ReturnType<typeof vi.fn>>;
  let resize: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    resize = () => undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        disconnect() {}
        observe() {}
        unobserve() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockReturnValue(
      document.body,
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
      bottom: 260,
      height: 200,
      left: 10,
      right: 330,
      top: 60,
      width: 320,
      x: 10.4,
      y: 60.4,
      toJSON: () => ({}),
    });
    browser = {
      tabs: vi.fn(async () => ({ ready: true })),
      back: vi.fn(async () => ({ ready: true })),
      forward: vi.fn(async () => ({ ready: true })),
      hide: vi.fn(async () => ({ ready: true })),
      onActivity: vi.fn(() => () => undefined),
      open: vi.fn(async () => ({ ready: true })),
      reload: vi.fn(async () => ({ ready: true })),
      setBounds: vi.fn(async () => ({ ready: true })),
      setZoom: vi.fn(async (zoom: number) => ({ ready: true, zoom })),
      show: vi.fn(async () => ({ ready: true, connected: true })),
      status: vi.fn(async () => ({
        ready: true,
        connected: true,
        url: "https://opencli.example",
        zoom: 1,
      })),
    };
    vi.stubGlobal("catalystDesktop", { browserHost: browser });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("hides the native view and stops polling on a file tab while preserving the address draft", async () => {
    const view = render(<SharedViewport active />);
    await act(async () => {});
    expect(screen.queryByRole("tablist")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "https://unfinished.example" } });
    await act(async () => view.rerender(<SharedViewport active={false} />));
    expect(browser.hide).toHaveBeenCalledWith({ session: "catalyst-agent-browser:thread-a" });
    const calls = browser.status.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(browser.status).toHaveBeenCalledTimes(calls);
    await act(async () => view.rerender(<SharedViewport active />));
    expect(screen.getByRole("textbox")).toHaveValue("https://unfinished.example");
    expect(browser.show).toHaveBeenCalled();
  });

  it("opens the current page externally without submitting an unfinished address", async () => {
    const openInDefaultBrowser = vi.fn(async () => ({ status: "opened" }));
    vi.stubGlobal("catalystDesktop", { browserHost: browser, openInDefaultBrowser });
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "https://draft.example" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "在默认浏览器中打开" })));
    expect(openInDefaultBrowser).toHaveBeenCalledWith("https://opencli.example");
    expect(browser.open).not.toHaveBeenCalled();
  });

  it.each(["failed", "rejected"])("renders a structured failure when external opening is %s", async (outcome) => {
    const openInDefaultBrowser = vi.fn(async () => {
      if (outcome === "rejected") throw new Error("native open failed");
      return { status: "failed" };
    });
    vi.stubGlobal("catalystDesktop", { browserHost: browser, openInDefaultBrowser });
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "在默认浏览器中打开" })));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText("native open failed")).toBeNull();
  });

  it("lists, selects, creates and closes tabs within the current task", async () => {
    browser.status.mockResolvedValue({
      ready: true,
      page: "a",
      sessions: [
        {
          page: "a",
          title: "First page",
          url: "https://a.example",
          active: true,
        },
        {
          page: "b",
          title: "Second page",
          url: "https://b.example",
          active: false,
        },
      ],
    });
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "First page" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await act(async () =>
      fireEvent.click(screen.getByRole("tab", { name: "Second page" })),
    );
    expect(browser.tabs).toHaveBeenLastCalledWith({
      session: "catalyst-agent-browser:thread-a",
      op: "select",
      page: "b",
      url: undefined,
    });
    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: "关闭标签页 Second page" }),
      ),
    );
    expect(browser.tabs).toHaveBeenLastCalledWith({
      session: "catalyst-agent-browser:thread-a",
      op: "close",
      page: "b",
      url: undefined,
    });
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "新建标签页" })),
    );
    expect(browser.tabs).toHaveBeenLastCalledWith({
      session: "catalyst-agent-browser:thread-a",
      op: "new",
      page: undefined,
      url: undefined,
    });
  });

  it("gives the native viewport the remaining browser panel height", () => {
    const panelStyles = readFileSync(
      resolve(process.cwd(), "src/features/side-panel/right-side-panel.css"),
      "utf8",
    );
    expect(panelStyles).toMatch(
      /\.right-browser-surface\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s,
    );
  });

  it("syncs native bounds and hides the view on cleanup", () => {
    const view = render(<BrowserHostSurface conversationId="thread-a" />);

    resize();
    expect(browser.show).toHaveBeenLastCalledWith({
      bounds: {
        dpr: window.devicePixelRatio || 1,
        height: 200,
        width: 320,
        x: 10,
        y: 60,
      },
      session: "catalyst-agent-browser:thread-a",
    });

    view.unmount();
    expect(browser.hide).toHaveBeenCalled();
  });

  it("rebinds the native browser view when the conversation changes", () => {
    const view = render(<BrowserHostSurface conversationId="thread-a" />);

    view.rerender(<BrowserHostSurface conversationId="thread-b" />);

    expect(browser.hide).toHaveBeenCalledWith({
      session: "catalyst-agent-browser:thread-a",
    });
    expect(browser.show).toHaveBeenLastCalledWith(
      expect.objectContaining({
        session: "catalyst-agent-browser:thread-b",
      }),
    );
  });

  it("clips native bounds to the owning docked panel", () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        return this.hasAttribute("data-catalyst-docked-side-panel")
          ? rect({ left: 700, top: 40, width: 250, height: 620 })
          : rect({ left: 700, top: 60, width: 500, height: 600 });
      },
    );

    render(
      <aside data-catalyst-docked-side-panel="">
        <BrowserHostSurface conversationId="thread-a" />
      </aside>,
    );

    expect(browser.show).toHaveBeenLastCalledWith({
      bounds: {
        dpr: window.devicePixelRatio || 1,
        height: 600,
        width: 250,
        x: 700,
        y: 60,
      },
      session: "catalyst-agent-browser:thread-a",
    });
  });

  it("hides instead of reusing stale bounds when the clipped surface is too small", () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        return this.hasAttribute("data-catalyst-docked-side-panel")
          ? rect({ left: 940, top: 40, width: 60, height: 620 })
          : rect({ left: 940, top: 60, width: 300, height: 600 });
      },
    );

    render(
      <aside data-catalyst-docked-side-panel="">
        <BrowserHostSurface conversationId="thread-a" />
      </aside>,
    );

    expect(browser.show).not.toHaveBeenCalled();
    expect(browser.hide).toHaveBeenCalled();
  });

  // Owning-layout visibility can change without a resize (compact overlay selection).
  // This fixture owns the host mock and DOM; native Electron composition is separate.
  it("keeps an initially obscured native browser hidden", async () => {
    render(
      <div data-catalyst-native-surface-hidden="true">
        <BrowserHostSurface conversationId="thread-a" />
      </div>,
    );
    await act(async () => {});
    expect(browser.show).not.toHaveBeenCalled();
    expect(browser.hide).toHaveBeenCalled();
  });

  it("hides and restores when its owning overlay changes without resizing", async () => {
    const view = render(
      <div data-testid="owning-overlay">
        <BrowserHostSurface conversationId="thread-a" />
      </div>,
    );
    await act(async () => {});
    const overlay = screen.getByTestId("owning-overlay");
    browser.show.mockClear();
    browser.hide.mockClear();

    await act(async () => {
      overlay.setAttribute("data-catalyst-native-surface-hidden", "true");
    });
    expect(browser.hide).toHaveBeenCalled();
    expect(browser.show).not.toHaveBeenCalled();

    await act(async () => {
      overlay.removeAttribute("data-catalyst-native-surface-hidden");
    });
    expect(browser.show).toHaveBeenCalledOnce();
    view.unmount();
    browser.show.mockClear();
    await act(async () => {
      overlay.setAttribute("data-catalyst-native-surface-hidden", "true");
      overlay.removeAttribute("data-catalyst-native-surface-hidden");
    });
    expect(browser.show).not.toHaveBeenCalled();
  });

  it("serializes bounds updates and applies the latest measured rectangle", async () => {
    let currentRect = rect({ left: 10, top: 60, width: 500, height: 300 });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      () => currentRect,
    );
    let resolveFirst!: (value: { ready: true; connected: true }) => void;
    browser.show.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    render(<BrowserHostSurface conversationId="thread-a" />);
    currentRect = rect({ left: 400, top: 60, width: 240, height: 300 });
    resize();
    expect(browser.show).toHaveBeenCalledTimes(1);

    await act(async () => resolveFirst({ ready: true, connected: true }));
    expect(browser.show).toHaveBeenCalledTimes(2);
    expect(browser.show).toHaveBeenLastCalledWith({
      bounds: {
        dpr: window.devicePixelRatio || 1,
        height: 300,
        width: 240,
        x: 400,
        y: 60,
      },
      session: "catalyst-agent-browser:thread-a",
    });
  });

  it("hides while an occluding overlay is open and restores afterward", () => {
    const view = render(
      <>
        <BrowserHostSurface conversationId="thread-a" />
        <OverlayOccluder active={false} />
      </>,
    );
    expect(browser.show).toHaveBeenCalledTimes(1);

    view.rerender(
      <>
        <BrowserHostSurface conversationId="thread-a" />
        <OverlayOccluder active />
      </>,
    );
    expect(browser.hide).toHaveBeenCalled();

    view.rerender(
      <>
        <BrowserHostSurface conversationId="thread-a" />
        <OverlayOccluder active={false} />
      </>,
    );
    expect(browser.show).toHaveBeenCalledTimes(2);
  });

  it("hides while a Cata dialog is open and restores synchronized bounds after close", async () => {
    const onOpenChange = vi.fn();
    const view = render(
      <>
        <BrowserHostSurface conversationId="thread-a" />
        <CatalystDialog.Root onOpenChange={onOpenChange} open={false}>
          <CatalystDialog.Portal>
            <CatalystDialog.Viewport>
              <CatalystDialog.Popup>
                <CatalystDialog.Title>图片预览</CatalystDialog.Title>
              </CatalystDialog.Popup>
            </CatalystDialog.Viewport>
          </CatalystDialog.Portal>
        </CatalystDialog.Root>
      </>,
    );
    expect(browser.show).toHaveBeenCalledOnce();

    view.rerender(
      <>
        <BrowserHostSurface conversationId="thread-a" />
        <CatalystDialog.Root onOpenChange={onOpenChange} open>
          <CatalystDialog.Portal>
            <CatalystDialog.Viewport>
              <CatalystDialog.Popup>
                <CatalystDialog.Title>图片预览</CatalystDialog.Title>
              </CatalystDialog.Popup>
            </CatalystDialog.Viewport>
          </CatalystDialog.Portal>
        </CatalystDialog.Root>
      </>,
    );
    expect(browser.hide).toHaveBeenCalled();

    view.rerender(
      <>
        <BrowserHostSurface conversationId="thread-a" />
        <CatalystDialog.Root onOpenChange={onOpenChange} open={false}>
          <CatalystDialog.Portal>
            <CatalystDialog.Viewport>
              <CatalystDialog.Popup>
                <CatalystDialog.Title>图片预览</CatalystDialog.Title>
              </CatalystDialog.Popup>
            </CatalystDialog.Viewport>
          </CatalystDialog.Portal>
        </CatalystDialog.Root>
      </>,
    );
    expect(browser.show).toHaveBeenCalledTimes(2);
    expect(browser.show).toHaveBeenLastCalledWith({
      bounds: {
        dpr: window.devicePixelRatio || 1,
        height: 200,
        width: 320,
        x: 10,
        y: 60,
      },
      session: "catalyst-agent-browser:thread-a",
    });
  });

  it("polls connection status and reflects the native URL without exposing daemon state", async () => {
    render(<BrowserHostSurface conversationId="thread-a" />);

    await vi.advanceTimersByTimeAsync(1_100);

    expect(screen.queryByText("Browser 已连接")).not.toBeInTheDocument();
    expect(screen.queryByText("等待 Browser daemon")).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByRole("textbox", { name: "浏览器地址" })).toHaveValue(
        "https://opencli.example",
      ),
    );
  });

  it("preserves an address draft across polling, activity and bounds updates", async () => {
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    const address = screen.getByRole("textbox", { name: "浏览器地址" });
    fireEvent.change(address, { target: { value: "new.example/path" } });
    browser.show.mockResolvedValue({ ready: true, url: "https://opencli.example" });
    await act(async () => {
      resize();
      browser.onActivity.mock.calls[0][0]({ session: "catalyst-agent-browser:thread-a" });
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(address).toHaveValue("new.example/path");
    fireEvent.keyDown(address, { key: "Escape" });
    expect(address).toHaveValue("https://opencli.example");
  });

  it("submits the edited address and then reflects redirects", async () => {
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    const address = screen.getByRole("textbox", { name: "浏览器地址" });
    fireEvent.change(address, { target: { value: "  new.example/path  " } });
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    browser.open.mockResolvedValue({ ready: true, url: "https://new.example/final" });
    await act(async () => fireEvent.submit(address.closest("form")!));
    expect(browser.open).toHaveBeenLastCalledWith({
      session: "catalyst-agent-browser:thread-a",
      url: "https://new.example/path",
    });
    expect(address).toHaveValue("https://new.example/final");
  });

  it("keeps an unchanged polled failure dismissed", async () => {
    browser.status.mockResolvedValue({ ok: false, error: "Browser unavailable" });
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    expect(screen.getByRole("alert")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭错误信息" }));
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the draft and shows an error when navigation fails", async () => {
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    const address = screen.getByRole("textbox", { name: "浏览器地址" });
    fireEvent.change(address, { target: { value: "new.example" } });
    browser.open.mockResolvedValue({ ok: false, error: "net::ERR_FAILED https://private.example/?token=secret" });
    await act(async () => fireEvent.submit(address.closest("form")!));
    expect(screen.getByRole("alert")).toHaveTextContent("无法打开网址");
    expect(screen.getByRole("alert")).not.toHaveTextContent("net::ERR_FAILED");
    fireEvent.click(screen.getByRole("button", { name: "查看技术信息" }));
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("net::ERR_FAILED [REDACTED]");
    expect(screen.getByLabelText("原始错误信息")).not.toHaveTextContent("private.example");
    expect(address).toHaveValue("new.example");
  });

  it("clears the previous tab or conversation draft when switching", async () => {
    browser.status.mockResolvedValue({ ready: true, page: "a", url: "https://a.example" });
    const view = render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    const address = screen.getByRole("textbox", { name: "浏览器地址" });
    fireEvent.change(address, { target: { value: "unfinished.example" } });
    browser.status.mockResolvedValue({ ready: true, page: "b", url: "https://b.example" });
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    expect(address).toHaveValue("https://b.example");
    fireEvent.change(address, { target: { value: "another-draft.example" } });
    view.rerender(<BrowserHostSurface conversationId="thread-b" />);
    await act(async () => {});
    expect(address).toHaveValue("https://b.example");
  });

  it("does not discard a newer edit when an earlier navigation finishes", async () => {
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    const address = screen.getByRole("textbox", { name: "浏览器地址" });
    let finish!: (value: { ready: boolean; url: string }) => void;
    browser.open.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(address, { target: { value: "first.example" } });
    fireEvent.submit(address.closest("form")!);
    fireEvent.change(address, { target: { value: "second.example" } });
    await act(async () => finish({ ready: true, url: "https://first.example" }));
    expect(address).toHaveValue("second.example");
  });

  it("ignores navigation completion from a tab that is no longer selected", async () => {
    browser.status.mockResolvedValue({ ready: true, page: "a", url: "https://a.example" });
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    const address = screen.getByRole("textbox", { name: "浏览器地址" });
    let finish!: (value: { ready: boolean; page: string; url: string }) => void;
    browser.open.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(address, { target: { value: "first.example" } });
    fireEvent.submit(address.closest("form")!);
    browser.status.mockResolvedValue({ ready: true, page: "b", url: "https://b.example" });
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    await act(async () => finish({ ready: true, page: "a", url: "https://first.example" }));
    expect(address).toHaveValue("https://b.example");
  });

  it("reports rejected navigation without losing the address", async () => {
    render(<BrowserHostSurface conversationId="thread-a" />);
    await act(async () => {});
    const address = screen.getByRole("textbox", { name: "浏览器地址" });
    fireEvent.change(address, { target: { value: "new.example" } });
    browser.open.mockRejectedValue(new Error("unavailable"));
    await act(async () => fireEvent.submit(address.closest("form")!));
    expect(screen.getByRole("alert")).toHaveTextContent("无法打开网址。请检查网址后重试。");
    expect(address).toHaveValue("new.example");
  });

  it("steps native zoom and restores 100 percent", () => {
    render(<BrowserHostSurface conversationId="thread-a" />);

    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(browser.setZoom).toHaveBeenLastCalledWith({
      factor: 1.1,
      session: "catalyst-agent-browser:thread-a",
    });
    expect(screen.getByRole("button", { name: /缩放 110%/ })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /缩放 110%/ }));
    expect(browser.setZoom).toHaveBeenLastCalledWith({
      factor: 1,
      session: "catalyst-agent-browser:thread-a",
    });
  });

  it("stops at the native zoom range", () => {
    render(<BrowserHostSurface conversationId="thread-a" />);

    for (let press = 0; press < 20; press += 1) {
      fireEvent.click(screen.getByRole("button", { name: "放大" }));
    }
    expect(browser.setZoom).toHaveBeenLastCalledWith({
      factor: 2,
      session: "catalyst-agent-browser:thread-a",
    });
    expect(screen.getByRole("button", { name: "放大" })).toBeDisabled();

    for (let press = 0; press < 20; press += 1) {
      fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    }
    expect(browser.setZoom).toHaveBeenLastCalledWith({
      factor: 0.4,
      session: "catalyst-agent-browser:thread-a",
    });
    expect(screen.getByRole("button", { name: "缩小" })).toBeDisabled();
  });

  it("keeps a requested factor while its request is in flight", async () => {
    browser.setZoom.mockImplementation(() => new Promise(() => undefined));
    render(<BrowserHostSurface conversationId="thread-a" />);

    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(screen.getByRole("button", { name: /缩放 110%/ })).toBeVisible();
  });
});
