import { Check, Pencil, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";

import type {
  WechatAccountResource,
  WechatCategoryResource,
} from "../../../local-backend/selected-channel/wechat";
import { WechatAccountCard } from "./WechatAccountCard";
import type { WechatConfigurationController } from "./useWechatConfigurationController";

const CARD_HEIGHT = 56;
const GRID_GAP = 8;
const GRID_VERTICAL_PADDING = 20;
const EMPTY_GRID_HEIGHT = 65;

export function estimateWechatGridHeight(accountCount: number, columns: 2 | 3): number {
  if (accountCount === 0) return EMPTY_GRID_HEIGHT;
  const rows = Math.ceil(accountCount / columns);
  return GRID_VERTICAL_PADDING + rows * CARD_HEIGHT + Math.max(0, rows - 1) * GRID_GAP;
}

export function WechatCategoryGroup({
  accounts,
  category,
  columns,
  controller,
  management,
  mounted,
  moveCategories,
  onNearViewport,
  root,
}: {
  accounts: WechatAccountResource[];
  category: WechatCategoryResource;
  columns: 2 | 3;
  controller: WechatConfigurationController;
  management: boolean;
  mounted: boolean;
  moveCategories: WechatCategoryResource[];
  onNearViewport: (categoryId: string) => void;
  root: HTMLElement | null;
}) {
  const groupRef = useRef<HTMLElement>(null);
  const moveTargets = useMemo(
    () => moveCategories.filter((candidate) => candidate.categoryId !== category.categoryId),
    [category.categoryId, moveCategories],
  );

  useEffect(() => {
    if (mounted) return;
    if (typeof IntersectionObserver === "undefined") {
      onNearViewport(category.categoryId);
      return;
    }
    const group = groupRef.current;
    if (!group) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      onNearViewport(category.categoryId);
      observer.disconnect();
    }, { root, rootMargin: "100% 0px" });
    observer.observe(group);
    return () => observer.disconnect();
  }, [category.categoryId, mounted, onNearViewport, root]);

  return (
    <section
      aria-label={category.displayName}
      className={`wechat-category-group${category.origin === "system" ? " is-system" : ""}`}
      ref={groupRef}
      role="group"
    >
      <header>
        <div>
          {controller.renamingCategoryId === category.categoryId ? (
            <input
              aria-label={`重命名 ${category.displayName}`}
              autoFocus
              maxLength={40}
              onChange={(event) => controller.setRenameValue(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.stopPropagation();
                  void controller.saveCategoryName(category.categoryId);
                }
                if (event.key === "Escape") {
                  event.stopPropagation();
                  controller.cancelRename();
                }
              }}
              value={controller.renameValue}
            />
          ) : <strong>{category.displayName}</strong>}
          <small>{accounts.length}</small>
        </div>
        {management && category.origin !== "system" ? (
          <div className="wechat-category-actions">
            {controller.renamingCategoryId === category.categoryId ? (
              <button
                aria-label={`保存 ${category.displayName}`}
                disabled={controller.locked || !controller.renameValue.trim()}
                onClick={() => void controller.saveCategoryName(category.categoryId)}
                type="button"
              ><Check aria-hidden="true" size={14} /></button>
            ) : (
              <button
                aria-label={`重命名 ${category.displayName}`}
                disabled={controller.locked}
                onClick={() => controller.startRename(category.categoryId, category.displayName)}
                type="button"
              ><Pencil aria-hidden="true" size={14} /></button>
            )}
            <button
              aria-label={`删除 ${category.displayName}`}
              disabled={controller.locked}
              onClick={() => controller.requestDeleteCategory(category.categoryId)}
              type="button"
            ><Trash2 aria-hidden="true" size={14} /></button>
          </div>
        ) : null}
      </header>
      {mounted ? (
        <div className="wechat-account-grid">
          {accounts.map((account) => (
            <WechatAccountCard
              account={account}
              clearRecentlyMoved={controller.clearRecentlyMoved}
              key={account.accountId}
              loadAvatar={controller.actions.onLoadAccountAvatar}
              locked={controller.locked}
              management={management}
              membershipPending={controller.membershipPending(account.accountId)}
              moveAccount={controller.moveAccount}
              moveTargets={moveTargets}
              recentlyMoved={controller.recentlyMovedAccountId === account.accountId}
              requestCancelAccount={controller.requestCancelAccount}
              subscribeCatalogAccount={controller.subscribeCatalogAccount}
            />
          ))}
          {accounts.length === 0 ? <p className="wechat-group-empty">此分类暂无匹配公众号</p> : null}
        </div>
      ) : (
        <div
          aria-hidden="true"
          className="wechat-account-grid-placeholder"
          style={{ minHeight: estimateWechatGridHeight(accounts.length, columns) }}
        />
      )}
    </section>
  );
}
