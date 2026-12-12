import { useCallback, useState } from "react";

import { WechatCategoryGroup } from "./WechatCategoryGroup";
import type { WechatConfigurationController } from "./useWechatConfigurationController";

export function WechatCategoryBoard({
  columns,
  controller,
  root,
}: {
  columns: 2 | 3;
  controller: WechatConfigurationController;
  root: HTMLElement | null;
}) {
  const [mountedCategoryIds, setMountedCategoryIds] = useState<Set<string>>(() => new Set());
  const management = controller.filter === "all";
  const groups = controller.projection.groups.filter(({ category }) => (
    controller.filter === "all"
    || controller.filter === "selected"
    || controller.filter === category.categoryId
  ));
  const mountCategory = useCallback((categoryId: string) => {
    setMountedCategoryIds((current) => {
      if (current.has(categoryId)) return current;
      const next = new Set(current);
      next.add(categoryId);
      return next;
    });
  }, []);
  const searching = controller.directoryQuery.trim().length > 0;
  return (
    <div className="wechat-category-board">
      {groups.map(({ accounts, category }) => (
        <WechatCategoryGroup
          accounts={accounts}
          category={category}
          columns={columns}
          controller={controller}
          key={category.categoryId}
          management={management}
          mounted={searching
            || mountedCategoryIds.has(category.categoryId)
            || accounts.some((account) => (
              account.accountId === controller.recentlyMovedAccountId
            ))}
          moveCategories={controller.projection.moveCategories}
          onNearViewport={mountCategory}
          root={root}
        />
      ))}
    </div>
  );
}
