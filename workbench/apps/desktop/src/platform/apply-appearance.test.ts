import { afterEach, describe, expect, it, vi } from "vitest";

import { applyAppearance } from "./apply-appearance";
import { normalizeWorkbenchTheme } from "./workbench-theme";

afterEach(() => {
  delete document.documentElement.dataset.theme;
  document.documentElement.lang = "";
  localStorage.clear();
});

describe("applyAppearance", () => {
  it.each([
    ["catalyst", "light"],
    ["catalyst-dark", "dark"],
  ] as const)("applies %s and projects its native color scheme", async (theme, colorScheme) => {
    const host = { setTheme: vi.fn(async () => undefined) };

    await applyAppearance({ theme, language: "en-US" }, host);

    expect(document.documentElement.dataset.theme).toBe(theme);
    expect(document.documentElement.lang).toBe("en-US");
    expect(host.setTheme).toHaveBeenCalledWith(colorScheme);
    expect(localStorage).toHaveLength(0);
  });

  it.each([
    ["system", "catalyst", "light"],
    ["light", "catalyst", "light"],
    ["dark", "catalyst-dark", "dark"],
    ["professional", "catalyst", "light"],
    ["warm", "catalyst", "light"],
    ["clear", "catalyst", "light"],
    ["night", "catalyst-dark", "dark"],
  ] as const)("normalizes legacy %s to %s", async (legacy, theme, colorScheme) => {
    const host = { setTheme: vi.fn(async () => undefined) };

    await applyAppearance({ theme: legacy, language: "zh-CN" }, host);

    expect(document.documentElement.dataset.theme).toBe(theme);
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(host.setTheme).toHaveBeenCalledWith(colorScheme);
  });
});

describe("normalizeWorkbenchTheme", () => {
  it.each([
    ["catalyst", "catalyst"],
    ["catalyst-dark", "catalyst-dark"],
    ["dark", "catalyst-dark"],
    ["night", "catalyst-dark"],
    ["unexpected", "catalyst"],
  ] as const)("normalizes %s to %s", (value, expected) => {
    expect(normalizeWorkbenchTheme(value)).toBe(expected);
  });
});
