import { describe, expect, it } from "vitest";

import type { RssCatalogResource } from "../../../local-backend/selected-channel/rss/contracts";
import { availableSourceGroups, categoriesForSourceGroup } from "./filters";

const catalog: RssCatalogResource = {
  categories: [
    { category: "海外独有", sortOrder: 0, sourceCount: 1 },
    { category: "金融", sortOrder: 1, sourceCount: 4 },
    { category: "产业", sortOrder: 4, sourceCount: 1 },
  ],
  sources: [
    source("cn-finance-late", "金融", "CHINA", 3),
    source("cn-finance-first", "金融", "CHINA", 1),
    source("cn-industry", "产业", "CHINA", 4),
    source("global-finance", "金融", "GLOBAL", 2),
    source("global-only", "海外独有", "GLOBAL", 0),
    { ...source("inactive-cn", "金融", "CHINA", 0), active: false },
    source("legacy", "金融", null, 5),
  ],
};

describe("RSS source group filters", () => {
  it("returns aggregate server categories for all regions", () => {
    expect(categoriesForSourceGroup(catalog, null)).toEqual(catalog.categories);
  });

  it("derives active group categories, counts, and minimum order", () => {
    expect(categoriesForSourceGroup(catalog, "CHINA")).toEqual([
      { category: "金融", sortOrder: 1, sourceCount: 2 },
      { category: "产业", sortOrder: 4, sourceCount: 1 },
    ]);
    expect(categoriesForSourceGroup(catalog, "GLOBAL")).toEqual([
      { category: "海外独有", sortOrder: 0, sourceCount: 1 },
      { category: "金融", sortOrder: 2, sourceCount: 1 },
    ]);
  });

  it("reports only groups present on active sources", () => {
    expect(availableSourceGroups(catalog)).toEqual(new Set(["CHINA", "GLOBAL"]));
    expect(availableSourceGroups({ ...catalog, sources: [
      { ...source("inactive-global", "金融", "GLOBAL", 0), active: false },
      source("legacy", "金融", null, 1),
    ] })).toEqual(new Set());
    expect(availableSourceGroups(null)).toEqual(new Set());
  });
});

function source(
  sourceId: string,
  category: string,
  sourceGroup: "CHINA" | "GLOBAL" | null,
  sortOrder: number,
) {
  return {
    sourceId,
    name: sourceId,
    category,
    sourceGroup,
    sortOrder,
    active: true,
    lastSuccessAtMs: null,
    lastErrorCode: null,
  };
}
