// Boundary: Renderer tests for subscription-controller action sequencing.

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { WechatCatalogResource } from "../../../local-backend/selected-channel/wechat";
import { useWechatConfigurationController } from "./useWechatConfigurationController";

const catalog: WechatCatalogResource = {
  categories: [{
    categoryId: "wechat-uncategorized",
    serverCategoryId: null,
    serverName: null,
    displayName: "未分类",
    origin: "system",
    localSortOrder: 0,
    hidden: false,
  }],
  accounts: [],
};

function actions() {
  return {
    onAssignCategory: vi.fn(),
    onClose: vi.fn(),
    onDeleteCategory: vi.fn(),
    onLoadAccountAvatar: vi.fn(),
    onReorderCategories: vi.fn(),
    onSetAllSubscriptions: vi.fn(),
    onSetSubscription: vi.fn(),
    onSubscribe: vi.fn(),
    onSubmitArticleLink: vi.fn(),
    onUnsubscribeHubSource: vi.fn(),
    onMarkSubscriptionNotificationSeen: vi.fn(),
    onUpdateCategory: vi.fn(),
  };
}

describe("useWechatConfigurationController", () => {
  it("resets transient workflow state whenever the drawer opens", () => {
    const input = actions();
    const { result, rerender } = renderHook(({ open }) =>
      useWechatConfigurationController({
        actions: input,
        busy: { catalog: false, membership: {} },
        catalog,
        open,
      }), { initialProps: { open: false } });

    act(() => {
      result.current.setFilter("selected");
    });
    rerender({ open: true });

    expect(result.current.filter).toBe("all");
  });

  it("keeps account-card callbacks stable across unrelated renders", () => {
    const input = actions();
    const busy = { catalog: false, membership: {} };
    const { result, rerender } = renderHook(() => useWechatConfigurationController({
      actions: input,
      busy,
      catalog,
      open: true,
    }));
    const callbacks = {
      moveAccount: result.current.moveAccount,
      clearRecentlyMoved: result.current.clearRecentlyMoved,
      requestCancelAccount: result.current.requestCancelAccount,
      subscribeCatalogAccount: result.current.subscribeCatalogAccount,
    };

    rerender();

    expect(result.current.moveAccount).toBe(callbacks.moveAccount);
    expect(result.current.clearRecentlyMoved).toBe(callbacks.clearRecentlyMoved);
    expect(result.current.requestCancelAccount).toBe(callbacks.requestCancelAccount);
    expect(result.current.subscribeCatalogAccount).toBe(callbacks.subscribeCatalogAccount);
  });
});
