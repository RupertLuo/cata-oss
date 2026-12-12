import { afterEach, describe, expect, it, vi } from "vitest";
import { applyAppearance } from "./apply-appearance";
import { setWorkbenchTheme } from "./appearance-host";

afterEach(() => vi.unstubAllGlobals());

describe("appearance host bridge", () => {
  it("receives the native scheme while the DOM receives the product theme", async () => {
    const host = { setTheme: vi.fn(async () => undefined) };
    await applyAppearance({ theme: "light", language: "zh-CN" }, host);
    expect(document.documentElement.dataset.theme).toBe("catalyst");
    expect(host.setTheme).toHaveBeenCalledWith("light");
  });

  it("treats desktop theme synchronization as an optional capability", async () => {
    vi.stubGlobal("catalystDesktop", {});

    await expect(setWorkbenchTheme("dark")).resolves.toBeUndefined();
  });

  it("forwards the product color scheme to the desktop theme capability", async () => {
    const desktopSetTheme = vi.fn(async () => undefined);
    vi.stubGlobal("catalystDesktop", { setWorkbenchTheme: desktopSetTheme });

    await setWorkbenchTheme("dark");

    expect(desktopSetTheme).toHaveBeenCalledWith("dark");
  });
});
