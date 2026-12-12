import { afterEach, describe, expect, it, vi } from "vitest";

import { agentBrowserSession, getBrowserHost } from "./browser-host";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getBrowserHost", () => {
  it("binds every browser control to the thread session", async () => {
    let activityListener: ((activity: { action: string; session?: string }) => void) | undefined;
    const unsubscribe = vi.fn();
    const browser = rawBrowser();
    browser.onActivity.mockImplementation((listener) => {
      activityListener = listener;
      return unsubscribe;
    });
    vi.stubGlobal("catalystDesktop", { browserHost: browser });

    const adapter = getBrowserHost("thread-a");
    const onActivity = vi.fn();
    expect(adapter?.onActivity(onActivity)).toBe(unsubscribe);
    await adapter?.status();
    await adapter?.show({ x: 1, y: 2, width: 300, height: 200 });
    await adapter?.hide();
    await adapter?.open("https://example.com");
    await adapter?.back();
    await adapter?.forward();
    await adapter?.reload();
    await adapter?.setZoom(1.25);

    const session = "catalyst-agent-browser:thread-a";
    expect(browser.status).toHaveBeenCalledWith({ session });
    expect(browser.show).toHaveBeenCalledWith({
      bounds: { x: 1, y: 2, width: 300, height: 200 },
      session,
    });
    expect(browser.hide).toHaveBeenCalledWith({ session });
    expect(browser.open).toHaveBeenCalledWith({ session, url: "https://example.com" });
    expect(browser.back).toHaveBeenCalledWith({ session });
    expect(browser.forward).toHaveBeenCalledWith({ session });
    expect(browser.reload).toHaveBeenCalledWith({ session });
    expect(browser.setZoom).toHaveBeenCalledWith({ factor: 1.25, session });

    activityListener?.({ action: "navigate", session: "catalyst-agent-browser:thread-b" });
    expect(onActivity).not.toHaveBeenCalled();
    activityListener?.({ action: "navigate", session });
    expect(onActivity).toHaveBeenCalledWith({ action: "navigate", session });
  });

  it("derives a stable agent browser session from the thread id", () => {
    expect(agentBrowserSession("thread-a")).toBe("catalyst-agent-browser:thread-a");
    expect(agentBrowserSession("thread-b")).toBe("catalyst-agent-browser:thread-b");
  });

  it("returns null without a persistent thread or browser bridge", () => {
    vi.stubGlobal("catalystDesktop", {});

    expect(getBrowserHost(null)).toBeNull();
    expect(getBrowserHost("thread-a")).toBeNull();
  });

  it("treats an incomplete older browser surface as unavailable", () => {
    vi.stubGlobal("catalystDesktop", {
      browserHost: {
        hide: vi.fn(),
        show: vi.fn(),
      },
    });

    expect(getBrowserHost("thread-a")).toBeNull();
  });
});

function rawBrowser() {
  const status = { connected: true, ready: true };
  return {
    back: vi.fn(async () => status),
    forward: vi.fn(async () => status),
    hide: vi.fn(async () => status),
    onActivity: vi.fn(),
    open: vi.fn(async () => status),
    reload: vi.fn(async () => status),
    setBounds: vi.fn(async () => status),
    setZoom: vi.fn(async () => status),
    show: vi.fn(async () => status),
    status: vi.fn(async () => status),
  };
}
