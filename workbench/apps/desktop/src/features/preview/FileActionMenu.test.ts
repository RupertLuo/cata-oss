// Boundary: Unit tests for the file action menu viewport clamp.

import { describe, expect, it } from "vitest";

import { clampMenu } from "./FileActionMenu";

describe("clampMenu", () => {
  const viewport = { width: 1000, height: 800 };
  const menu = { width: 200, height: 260 };

  it("keeps a comfortably-placed anchor untouched", () => {
    expect(clampMenu({ x: 300, y: 200 }, menu, viewport)).toEqual({ x: 300, y: 200 });
  });

  it("pulls the menu inside when it would overflow the right/bottom edges", () => {
    expect(clampMenu({ x: 950, y: 780 }, menu, viewport)).toEqual({
      x: 1000 - 200 - 8,
      y: 800 - 260 - 8,
    });
  });

  it("never places the menu before the top-left margin", () => {
    expect(clampMenu({ x: -50, y: -50 }, menu, viewport)).toEqual({ x: 8, y: 8 });
  });
});
