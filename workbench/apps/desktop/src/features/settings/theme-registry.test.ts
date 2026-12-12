import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_WORKBENCH_THEME_ID,
  normalizeWorkbenchTheme,
  themeColorScheme,
} from "../../platform/workbench-theme";
import {
  WORKBENCH_THEMES,
} from "./theme-registry";

describe("theme registry", () => {
  it("declares the Cata light/dark themes with catalyst as the default", () => {
    expect(DEFAULT_WORKBENCH_THEME_ID).toBe("catalyst");
    expect(WORKBENCH_THEMES.map((theme) => theme.id)).toEqual([
      "catalyst",
      "catalyst-dark",
    ]);
  });

  it.each([
    ["catalyst", "catalyst"],
    ["catalyst-dark", "catalyst-dark"],
    ["dark", "catalyst-dark"],
    ["night", "catalyst-dark"],
    ["professional", "catalyst"],
    ["warm", "catalyst"],
    ["clear", "catalyst"],
    ["system", "catalyst"],
    ["light", "catalyst"],
    ["unexpected", "catalyst"],
    [null, "catalyst"],
  ] as const)("normalizes %s to %s", (value, expected) => {
    expect(normalizeWorkbenchTheme(value)).toBe(expected);
  });

  it("projects themes to the native light/dark color schemes", () => {
    expect(themeColorScheme("catalyst")).toBe("light");
    expect(themeColorScheme("catalyst-dark")).toBe("dark");
    expect(themeColorScheme("professional")).toBe("light");
    expect(themeColorScheme("night")).toBe("dark");
  });

  it("defines every theme through the complete semantic token contract", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");

    for (const theme of WORKBENCH_THEMES) {
      expect(css).toContain(`:root[data-theme="${theme.id}"]`);
    }
    for (const token of [
      "--cw-canvas",
      "--cw-rail",
      "--cw-surface",
      "--cw-surface-elevated",
      "--cw-surface-muted",
      "--cw-text",
      "--cw-text-muted",
      "--cw-border",
      "--cw-border-strong",
      "--cw-accent",
      "--cw-accent-hover",
      "--cw-accent-soft",
      "--cw-selection",
      "--cw-focus-ring",
      "--cw-shadow-float",
    ]) {
      expect(css).toContain(token);
    }
  });
});
