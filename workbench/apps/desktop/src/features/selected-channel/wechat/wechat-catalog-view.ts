import type { WechatCatalogResource } from "../../../local-backend/selected-channel/wechat";

export type WechatDrawerFilter = "all" | "selected" | string;

export function projectWechatDrawer(
  catalog: WechatCatalogResource,
  filter: WechatDrawerFilter,
  query: string,
) {
  const categories = [...catalog.categories]
    .filter((category) => !category.hidden)
    .sort((left, right) => left.origin === "system" ? 1
      : right.origin === "system" ? -1
      : left.localSortOrder - right.localSortOrder);
  const subscribedCounts = new Map<string, number>();
  let subscribedCount = 0;
  for (const account of catalog.accounts) {
    if (!account.subscribed) continue;
    subscribedCount += 1;
    subscribedCounts.set(
      account.categoryId,
      (subscribedCounts.get(account.categoryId) ?? 0) + 1,
    );
  }
  const selectedCategories = categories.flatMap((category) => {
    const count = subscribedCounts.get(category.categoryId) ?? 0;
    return count > 0 ? [{ categoryId: category.categoryId, displayName: category.displayName, count }] : [];
  });
  const normalized = query.trim().toLocaleLowerCase("zh-CN");
  const accountsByCategory = new Map<string, typeof catalog.accounts>();
  for (const account of catalog.accounts) {
    if (filter !== "all" && !account.subscribed) continue;
    if (filter !== "all" && filter !== "selected" && account.categoryId !== filter) continue;
    if (normalized && !`${account.nickname} ${account.alias}`
      .toLocaleLowerCase("zh-CN").includes(normalized)) continue;
    const bucket = accountsByCategory.get(account.categoryId);
    if (bucket) bucket.push(account);
    else accountsByCategory.set(account.categoryId, [account]);
  }
  const visibleCategories = filter === "all"
    ? categories
    : categories.filter((category) => selectedCategories.some((item) => item.categoryId === category.categoryId));
  const groups = visibleCategories
    .filter((category) => filter === "all" || filter === "selected" || category.categoryId === filter)
    .map((category) => ({
      category,
      accounts: accountsByCategory.get(category.categoryId) ?? [],
    }))
    .filter((group) => !normalized || group.accounts.length > 0);
  return {
    subscribedCount,
    selectedCategories,
    moveCategories: categories,
    groups,
  };
}
