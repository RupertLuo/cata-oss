import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WechatAccountAvatar } from "./WechatAccountAvatar";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WechatAccountAvatar", () => {
  it("renders a cached source without taking ownership of its lifetime", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const load = vi.fn(async (_key: string) => "blob:catalyst/avatar");
    const view = render(
      <WechatAccountAvatar available load={load} nickname="公众号" resourceKey="account-1" />,
    );

    await waitFor(() => expect(view.container.querySelector("img"))
      .toHaveAttribute("src", "blob:catalyst/avatar"));
    expect(load).toHaveBeenCalledWith("account-1");
    expect(createObjectURL).not.toHaveBeenCalled();

    view.unmount();
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });

  it("uses a stable placeholder when no protected avatar is available", () => {
    render(
      <WechatAccountAvatar
        available={false}
        load={vi.fn()}
        nickname="公众号"
        resourceKey="account-1"
      />,
    );

    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("公")).toBeVisible();
  });

  it("discovers a missing catalog avatar when requested", async () => {
    const load = vi.fn(async (_key: string) => "blob:catalyst/discovered-avatar");

    const view = render(
      <WechatAccountAvatar
        available={false}
        discoverMissing
        load={load}
        nickname="公众号"
        resourceKey="account-1"
      />,
    );

    await waitFor(() => expect(view.container.querySelector("img"))
      .toHaveAttribute("src", "blob:catalyst/discovered-avatar"));
    expect(load).toHaveBeenCalledWith("account-1");
  });

  it("loads only after entering the visible range and only once", async () => {
    let observerCallback: IntersectionObserverCallback | null = null;
    const disconnect = vi.fn();
    class IntersectionObserverStub implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = "200px 0px";
      readonly thresholds = [0];

      constructor(callback: IntersectionObserverCallback) {
        observerCallback = callback;
      }

      disconnect = disconnect;
      observe = vi.fn();
      takeRecords = () => [];
      unobserve = vi.fn();
    }
    vi.stubGlobal("IntersectionObserver", IntersectionObserverStub);
    const load = vi.fn(async (_key: string) => "blob:catalyst/lazy-avatar");
    const view = render(
      <WechatAccountAvatar available load={load} nickname="公众号" resourceKey="account-1" />,
    );

    expect(load).not.toHaveBeenCalled();
    act(() => {
      observerCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    await waitFor(() => expect(view.container.querySelector("img"))
      .toHaveAttribute("src", "blob:catalyst/lazy-avatar"));
    act(() => {
      observerCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(load).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalled();
  });
});
