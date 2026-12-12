import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { maximumPanelWidth, readPanelWidth, storePanelWidth } from "./panel-width";

const STORAGE_KEY = "catalyst.auxiliary-panel.width.v1";
const LEGACY_STORAGE_KEY = "catalyst.right-panel.width.v2";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe("panel width storage", () => {
  it("uses the existing responsive default for missing and invalid values", () => {
    expect(readPanelWidth(maximumPanelWidth(1_144))).toBe(572);

    window.localStorage.setItem(STORAGE_KEY, "not-a-width");
    expect(readPanelWidth(maximumPanelWidth(1_144))).toBe(572);
  });

  it("uses caller-scoped live workspace bounds without imposing an auxiliary ceiling", () => {
    expect(maximumPanelWidth(1_800)).toBe(1_440);
    expect(maximumPanelWidth(1_000)).toBe(640);

    storePanelWidth(100, maximumPanelWidth(1_800));
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("420");
    storePanelWidth(1_900, maximumPanelWidth(1_800));
    expect(readPanelWidth(maximumPanelWidth(1_800))).toBe(1_440);

    window.localStorage.setItem(STORAGE_KEY, "800");
    expect(readPanelWidth(maximumPanelWidth(1_000))).toBe(640);
  });

  it("migrates the legacy right-panel width only when the new key is absent", () => {
    window.localStorage.setItem(LEGACY_STORAGE_KEY, "840");
    expect(readPanelWidth(maximumPanelWidth(1_144))).toBe(784);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("784");

    window.localStorage.setItem(LEGACY_STORAGE_KEY, "620");
    expect(readPanelWidth(maximumPanelWidth(1_144))).toBe(784);
  });
});
