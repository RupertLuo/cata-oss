// Boundary: Workbench Renderer controller; sequences user intent through typed Local Backend actions only.

import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  WechatCatalogResource,
  WechatCategoryAssignmentRequest,
  WechatSubscribeRequest,
  WechatSubscriptionRequest,
} from "../../../local-backend/selected-channel/wechat";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import { recordFailure } from "../../../platform/error-diagnostics";
import { projectWechatDrawer } from "./wechat-catalog-view";

export type DrawerFilter = "all" | "selected" | string;

export interface WechatConfigurationActions {
  onAssignCategory: (
    accountId: string,
    request: WechatCategoryAssignmentRequest,
  ) => Promise<unknown> | unknown;
  onClose: () => void;
  onDeleteCategory: (categoryId: string) => Promise<unknown> | unknown;
  onLoadAccountAvatar: (accountId: string) => Promise<string>;
  onSetAllSubscriptions: (request: WechatSubscriptionRequest) => Promise<unknown> | unknown;
  onSetSubscription: (
    accountId: string,
    request: WechatSubscriptionRequest,
  ) => Promise<unknown> | unknown;
  onSubscribe: (request: WechatSubscribeRequest) => Promise<unknown> | unknown;
  onSubmitArticleLink: (articleUrl: string) => Promise<unknown> | unknown;
  onUnsubscribeHubSource: (sourceId: string) => Promise<unknown> | unknown;
  onMarkSubscriptionNotificationSeen: (notificationId: string) => Promise<unknown> | unknown;
  onUpdateCategory: (categoryId: string, displayName: string) => Promise<unknown> | unknown;
}

export interface WechatConfigurationBusy {
  catalog: boolean;
  membership: Record<string, string>;
}

export function useWechatConfigurationController({
  actions,
  busy,
  catalog,
  open,
}: {
  actions: WechatConfigurationActions;
  busy: WechatConfigurationBusy;
  catalog: WechatCatalogResource;
  open: boolean;
}) {
  const [filter, setFilter] = useState<DrawerFilter>("all");
  const [directoryQuery, setDirectoryQuery] = useState("");
  const [localBusy, setLocalBusy] = useState(false);
  const [localFailure, setLocalFailure] = useState<AppFailure | null>(null);
  const [renamingCategoryId, setRenamingCategoryId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [cancelAccountId, setCancelAccountId] = useState<string | null>(null);
  const [clearHistory, setClearHistory] = useState(false);
  const [bulkCancelOpen, setBulkCancelOpen] = useState(false);
  const [bulkClearHistory, setBulkClearHistory] = useState(false);
  const [deleteCategoryId, setDeleteCategoryId] = useState<string | null>(null);
  const [recentlyMovedAccountId, setRecentlyMovedAccountId] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const bulkMembershipPending = busy.membership.all !== undefined;
  const locked = busy.catalog || bulkMembershipPending || localBusy;
  const membershipBlocked = Object.keys(busy.membership).length > 0;
  const membershipPending = useCallback((key: string) => (
    bulkMembershipPending || busy.membership[key] !== undefined
  ), [bulkMembershipPending, busy.membership]);
  const membershipPendingRef = useRef(membershipPending);
  membershipPendingRef.current = membershipPending;
  const projection = useMemo(
    () => projectWechatDrawer(catalog, filter, directoryQuery),
    [catalog, directoryQuery, filter],
  );

  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    setFilter("all");
    setDirectoryQuery("");
    setLocalFailure(null);
    setBulkCancelOpen(false);
    setBulkClearHistory(false);
    setRecentlyMovedAccountId(null);
    queueMicrotask(() => searchInputRef.current?.focus());
  }, [open]);

  const close = useCallback(() => {
    actions.onClose();
    restoreFocusRef.current?.focus();
  }, [actions]);

  const runMutation = useCallback(async (operation: () => Promise<unknown> | unknown) => {
    setLocalBusy(true);
    try {
      await operation();
      setLocalFailure(null);
      return true;
    } catch (error) {
      recordFailure("wechat.configuration.mutation", error);
      setLocalFailure(toAppFailure(error, CONFIGURATION_FAILURE));
      return false;
    } finally {
      setLocalBusy(false);
    }
  }, []);

  const runMembershipMutation = useCallback(async (
    key: string,
    operation: () => Promise<unknown> | unknown,
  ) => {
    if (membershipPendingRef.current(key)) return false;
    try {
      await operation();
      setLocalFailure(null);
      return true;
    } catch (error) {
      recordFailure("wechat.configuration.membership", error);
      setLocalFailure(toAppFailure(error, CONFIGURATION_FAILURE));
      return false;
    }
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (bulkCancelOpen) {
      setBulkCancelOpen(false);
      setBulkClearHistory(false);
    } else if (cancelAccountId) {
      setCancelAccountId(null);
      setClearHistory(false);
    } else if (deleteCategoryId) {
      setDeleteCategoryId(null);
    } else {
      close();
    }
  };

  const saveCategoryName = async (categoryId: string) => {
    const displayName = renameValue.trim();
    if (!displayName || locked) return;
    if (await runMutation(() => actions.onUpdateCategory(categoryId, displayName))) {
      setRenamingCategoryId(null);
    }
  };

  const moveAccount = useCallback(async (accountId: string, targetCategoryId: string) => {
    if (filter !== "all") return false;
    const account = catalog.accounts.find((candidate) => candidate.accountId === accountId);
    const category = catalog.categories.find((candidate) => candidate.categoryId === targetCategoryId);
    if (!account || !category || category.hidden || account.categoryId === category.categoryId) return false;
    const succeeded = await runMutation(() => actions.onAssignCategory(account.accountId, {
      categoryId: category.origin === "system" ? null : category.categoryId,
      followServer: false,
    }));
    if (succeeded) setRecentlyMovedAccountId(accountId);
    return succeeded;
  }, [actions.onAssignCategory, catalog.accounts, catalog.categories, filter, runMutation]);

  const clearRecentlyMoved = useCallback((accountId: string) => {
    setRecentlyMovedAccountId((current) => current === accountId ? null : current);
  }, []);
  const requestCancelAccount = useCallback((accountId: string) => {
    setClearHistory(false);
    setCancelAccountId(accountId);
  }, []);
  const subscribeCatalogAccount = useCallback((accountId: string) => (
    runMembershipMutation(accountId, () => actions.onSubscribe({
      kind: "catalog",
      accountId,
    }))
  ), [actions.onSubscribe, runMembershipMutation]);

  const startRename = (categoryId: string, displayName: string) => {
    setRenamingCategoryId(categoryId);
    setRenameValue(displayName);
  };

  const cancelAccount = catalog.accounts.find((account) => account.accountId === cancelAccountId);
  const deleteCategory = catalog.categories.find((category) => category.categoryId === deleteCategoryId);

  return {
    actions,
    busy,
    bulkCancelOpen,
    bulkClearHistory,
    cancelAccount,
    cancelRename: () => setRenamingCategoryId(null),
    catalog,
    clearHistory,
    clearRecentlyMoved,
    close,
    deleteCategory,
    directoryQuery,
    filter,
    handleKeyDown,
    localFailure,
    locked,
    membershipBlocked,
    membershipPending,
    moveAccount,
    projection,
    renameValue,
    renamingCategoryId,
    recentlyMovedAccountId,
    requestCancelAccount,
    requestDeleteCategory: setDeleteCategoryId,
    requestBulkCancel: () => {
      setBulkClearHistory(false);
      setBulkCancelOpen(true);
    },
    runMutation,
    runMembershipMutation,
    saveCategoryName,
    searchInputRef,
    setClearHistory,
    setBulkClearHistory,
    setDirectoryQuery,
    setFilter,
    setRenameValue,
    startRename,
    subscribeCatalogAccount,
    cancelUnsubscribe: () => setCancelAccountId(null),
    finishUnsubscribe: () => setCancelAccountId(null),
    cancelDeleteCategory: () => setDeleteCategoryId(null),
    cancelBulkCancel: () => {
      setBulkCancelOpen(false);
      setBulkClearHistory(false);
    },
    finishDeleteCategory: () => {
      if (deleteCategoryId && filter === deleteCategoryId) setFilter("all");
      setDeleteCategoryId(null);
    },
    finishBulkCancel: () => {
      setBulkCancelOpen(false);
      setBulkClearHistory(false);
    },
  };
}

export type WechatConfigurationController = ReturnType<typeof useWechatConfigurationController>;

const CONFIGURATION_FAILURE: AppFailure = {
  action: "请检查网络后重试。",
  code: "wechat_configuration_failed",
  diagnostic: null,
  message: "微信公众号配置操作未完成。",
  retryable: true,
  status: null,
};
