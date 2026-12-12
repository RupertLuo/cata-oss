import { afterEach, describe, expect, it, vi } from "vitest";

import { hasDataMigrationSupport } from "./data-migration";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("hasDataMigrationSupport", () => {
  it("requires both data-root and migration host capabilities", () => {
    vi.stubGlobal("catalystDesktop", { dataRoot: {}, migration: {} });
    expect(hasDataMigrationSupport()).toBe(true);

    vi.stubGlobal("catalystDesktop", { dataRoot: {} });
    expect(hasDataMigrationSupport()).toBe(false);

    vi.stubGlobal("catalystDesktop", {});
    expect(hasDataMigrationSupport()).toBe(false);
  });
});
