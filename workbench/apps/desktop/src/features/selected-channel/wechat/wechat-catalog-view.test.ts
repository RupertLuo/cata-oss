import { describe, expect, it } from "vitest";
import type { WechatCatalogResource } from "../../../local-backend/selected-channel/wechat";
import { projectWechatDrawer } from "./wechat-catalog-view";

const catalog: WechatCatalogResource = {
  categories: [
    { categoryId: "a", serverCategoryId: 1, serverName: "甲", displayName: "甲", origin: "server", localSortOrder: 0, hidden: false },
    { categoryId: "b", serverCategoryId: 2, serverName: "乙", displayName: "乙", origin: "server", localSortOrder: 1, hidden: false },
  ],
  accounts: [
    { accountId: "1", fakeid: "1", nickname: "已选", alias: "", avatarAvailable: false, discoveryUrl: null, serverCategoryId: 1, categoryId: "a", categoryAssignment: "user", subscribed: true, serverPresent: true, syncState: "current", lastUpdateAttemptAtMs: null, lastUpdateSuccessAtMs: null, lastUpdateError: null },
    { accountId: "2", fakeid: "2", nickname: "未选", alias: "", avatarAvailable: false, discoveryUrl: null, serverCategoryId: 2, categoryId: "b", categoryAssignment: "server", subscribed: false, serverPresent: true, syncState: "waitingFirstSync", lastUpdateAttemptAtMs: null, lastUpdateSuccessAtMs: null, lastUpdateError: null },
  ],
};

describe("projectWechatDrawer", () => {
  it("derives sidebar categories only from selected accounts", () => {
    expect(projectWechatDrawer(catalog, "all", "").selectedCategories).toEqual([
      { categoryId: "a", displayName: "甲", count: 1 },
    ]);
    expect(projectWechatDrawer(catalog, "selected", "").groups.flatMap((group) => group.accounts))
      .toHaveLength(1);
    expect(projectWechatDrawer(catalog, "all", "").groups).toHaveLength(2);
  });

  it("projects local search buckets and shared sorted move categories once", () => {
    const projection = projectWechatDrawer(catalog, "all", "已选");

    expect(projection.groups.flatMap((group) => group.accounts).map((account) => account.accountId))
      .toEqual(["1"]);
    expect(projection.groups.map((group) => group.category.categoryId)).toEqual(["a"]);
    expect(projection.moveCategories.map((category) => category.categoryId)).toEqual(["a", "b"]);
  });
});
