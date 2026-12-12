// Boundary: Workspace navigation width preference tests.

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_NAVIGATION_RAIL_WIDTH,
  MAX_NAVIGATION_RAIL_WIDTH,
  MIN_NAVIGATION_RAIL_WIDTH,
  readStoredNavigationRailWidth,
  storeNavigationRailWidth,
} from "./navigation-rail-width";

const STORAGE_KEY = "catalyst.navigation-rail.width.v1";

afterEach(() => localStorage.clear());

describe("navigation rail width preference", () => {
  it("uses the default width when no valid preference exists", () => {
    expect(readStoredNavigationRailWidth()).toBe(DEFAULT_NAVIGATION_RAIL_WIDTH);

    localStorage.setItem(STORAGE_KEY, "not-a-number");
    expect(readStoredNavigationRailWidth()).toBe(DEFAULT_NAVIGATION_RAIL_WIDTH);
  });

  it("clamps persisted widths to the supported range", () => {
    localStorage.setItem(STORAGE_KEY, "100");
    expect(readStoredNavigationRailWidth()).toBe(MIN_NAVIGATION_RAIL_WIDTH);

    localStorage.setItem(STORAGE_KEY, "900");
    expect(readStoredNavigationRailWidth()).toBe(MAX_NAVIGATION_RAIL_WIDTH);
  });

  it("restores an in-range width", () => {
    localStorage.setItem(STORAGE_KEY, "318");

    expect(readStoredNavigationRailWidth()).toBe(318);
  });

  it("stores a rounded and clamped width", () => {
    expect(storeNavigationRailWidth(319.6)).toBe(320);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("320");

    expect(storeNavigationRailWidth(800)).toBe(MAX_NAVIGATION_RAIL_WIDTH);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(String(MAX_NAVIGATION_RAIL_WIDTH));
  });
});
