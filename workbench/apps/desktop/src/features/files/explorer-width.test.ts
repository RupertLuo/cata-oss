import { beforeEach, describe, expect, it } from "vitest";

import {
  maximumExplorerWidth,
  readExplorerWidth,
  storeExplorerWidth,
} from "./explorer-width";

const KEY = "catalyst.workspace-explorer.width.v1";

beforeEach(() => window.localStorage.clear());

describe("explorer width", () => {
  it("uses the approved responsive explorer bounds", () => {
    expect(maximumExplorerWidth(1_760)).toBe(840);
    expect(maximumExplorerWidth(700)).toBe(220);
    storeExplorerWidth(900, maximumExplorerWidth(1_760));
    expect(readExplorerWidth(maximumExplorerWidth(1_760))).toBe(840);
    storeExplorerWidth(100, maximumExplorerWidth(1_760));
    expect(readExplorerWidth(maximumExplorerWidth(1_760))).toBe(220);
    expect(window.localStorage.getItem(KEY)).toBe("220");
  });
});
