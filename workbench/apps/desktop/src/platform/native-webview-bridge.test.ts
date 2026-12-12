import { describe, expect, it, vi } from "vitest";

import * as bridgeModule from "./native-webview-bridge";
import {
  closeNativeWebviewSurface,
  resizeNativeWebviewSurface,
  showNativeWebviewSurface,
} from "./native-webview-bridge";
import { LocalApiError } from "../local-backend/local-api-error";

describe("native webview bridge", () => {
  it("allocates a distinct physical session below one logical article", () => {
    const allocate = (
      bridgeModule as typeof bridgeModule & {
        allocateNativeWebviewSessionId?: (logicalSessionId: string) => string;
      }
    ).allocateNativeWebviewSessionId;

    expect(allocate).toBeTypeOf("function");
    const first = allocate!("article:rss-1");
    const second = allocate!("article:rss-1");
    expect(first).toMatch(/^article:rss-1:surface:[a-z0-9]+$/);
    expect(second).toMatch(/^article:rss-1:surface:[a-z0-9]+$/);
    expect(second).not.toBe(first);
  });

  it("maps the constrained surface contract to the exact Electron surface owner", async () => {
    const desktop = {
      show: vi.fn(async () => ({ ready: true })),
      resize: vi.fn(async () => ({ ready: true })),
      close: vi.fn(async () => ({ ready: true })),
    };
    const url = "https://mp.weixin.qq.com/s/article";
    const bounds = { x: 280, y: 100, width: 900, height: 640 };
    const viewport = { width: 1280, height: 770 };
    const sessionId = "article:wechat-7";
    const owner = "selected-channel-wechat" as const;

    await showNativeWebviewSurface({ owner, sessionId, url, bounds, viewport }, desktop);
    await resizeNativeWebviewSurface(owner, sessionId, bounds, viewport, desktop);
    await closeNativeWebviewSurface(owner, sessionId, desktop);

    expect(desktop.show).toHaveBeenCalledWith({
      owner, sessionId, url, bounds,
    });
    expect(desktop.resize).toHaveBeenCalledWith({
      owner, sessionId, bounds,
    });
    expect(desktop.close).toHaveBeenCalledWith({ owner, sessionId });
  });

  it("rejects show and resize statuses that are not ready", async () => {
    const bounds = { x: 0, y: 0, width: 900, height: 640 };
    const viewport = { width: 1280, height: 770 };
    const owner = "selected-channel-rss" as const;
    const sessionId = "article:rss-1:surface:1";
    const request = { owner, sessionId, url: "https://news.example/1", bounds, viewport };
    const desktop = {
      show: vi.fn(async () => ({ ready: false })),
      resize: vi.fn(async () => ({ ready: false })),
      close: vi.fn(async () => ({ ready: false })),
    };

    await expect(showNativeWebviewSurface(request, desktop))
      .rejects.toThrow("Native webview show failed");
    await expect(resizeNativeWebviewSurface(owner, sessionId, bounds, viewport, desktop))
      .rejects.toThrow("Native webview resize failed");
    await expect(closeNativeWebviewSurface(owner, sessionId, desktop))
      .rejects.toThrow("Native webview close failed");
  });

  it("rejects an explicit BrowserHost failure", async () => {
    const bounds = { x: 0, y: 0, width: 900, height: 640 };
    const viewport = { width: 1280, height: 770 };
    const desktop = {
      show: vi.fn(async () => ({
        ready: true,
        ok: false,
        error: "Browser navigation was rejected exactly.",
      })),
      resize: vi.fn(async () => ({ ready: true })),
      close: vi.fn(async () => ({ ready: true })),
    };

    const rejection = showNativeWebviewSurface({
      owner: "selected-channel-rss",
      sessionId: "article:rss-1:surface:1",
      url: "https://news.example/1",
      bounds,
      viewport,
    }, desktop);

    await expect(rejection).rejects.toMatchObject({
      name: "LocalApiError",
      code: "native_webview_show_failed",
      message: "Browser navigation was rejected exactly.",
      diagnostic: {
        source: "electron",
        rawCode: null,
        rawMessage: "Browser navigation was rejected exactly.",
        rawAction: null,
      },
    } satisfies Partial<LocalApiError>);
  });

  it("rejects an explicit BrowserHost close failure with the exact diagnostic", async () => {
    const desktop = {
      show: vi.fn(async () => ({ ready: true })),
      resize: vi.fn(async () => ({ ready: true })),
      close: vi.fn(async () => ({
        ready: true,
        ok: false,
        error: "Browser cleanup was rejected exactly.",
      })),
    };

    const rejection = closeNativeWebviewSurface(
      "selected-channel-rss",
      "article:rss-1:surface:1",
      desktop,
    );

    await expect(rejection).rejects.toMatchObject({
      name: "LocalApiError",
      code: "native_webview_close_failed",
      message: "Browser cleanup was rejected exactly.",
      diagnostic: {
        source: "electron",
        rawCode: null,
        rawMessage: "Browser cleanup was rejected exactly.",
        rawAction: null,
      },
    } satisfies Partial<LocalApiError>);
  });
});
