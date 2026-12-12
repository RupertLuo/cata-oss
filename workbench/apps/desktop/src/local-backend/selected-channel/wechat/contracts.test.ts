// Proves: Renderer decoding and strict resource shapes. Fixtures: this decoder test owns
// the local hand-authored JSON and in-memory samples; no shared state or external service.
// Category: core regression. Trigger: WeChat resource decoder or consumer fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/local-backend/selected-channel/wechat/contracts.test.ts
// Does not prove: Backend serialization, account authorization, Desktop startup, or live Hub behavior.

import { describe, expect, it } from "vitest";
import {
  decodeWechatArticlePage,
  decodeWechatCatalog,
  decodeWechatContent,
  decodeWechatHubMembershipList,
  decodeWechatRefreshStatus,
  decodeWechatSubscriptionOperation,
  decodeWechatSubscriptionOperationList,
  decodeWechatSubscriptionQuota,
  decodeWechatSubscriptionNotificationList,
  decodeWechatSubscriptionToastReceipt,
  WechatContractError,
} from "./contracts";
import subscriptionFixture from "./fixtures/wechat-subscription-local-api.json";

const category = {
  categoryId: "wechat-uncategorized",
  serverCategoryId: null,
  serverName: null,
  displayName: "未分类",
  origin: "system",
  localSortOrder: 0,
  hidden: false,
};

const article = {
  articleId: "article-1",
  accountId: "account-1",
  originalUrl: "https://mp.weixin.qq.com/s/article-1",
  title: "标题",
  summary: null,
  publishedAtMs: null,
  discoveredAtMs: 1,
  parseStatus: "ready",
  parseError: null,
  downloadState: "downloaded",
};

describe("Wechat response contracts", () => {
  it("accepts article source names while retaining the legacy article shape", () => {
    const named = { ...article, accountName: "QuantSeek" };
    expect(decodeWechatArticlePage({ data: [named], nextOffset: null }).data[0]).toEqual(named);
    expect(decodeWechatArticlePage({ data: [article], nextOffset: null }).data[0]).toEqual(article);
    for (const accountName of [null, 42, "", "x".repeat(1001)]) {
      expect(() => decodeWechatArticlePage({
        data: [{ ...article, accountName }], nextOffset: null,
      })).toThrow(WechatContractError);
    }
  });

  it("decodes tab-owned resources and strict subscription fixtures", () => {
    expect(decodeWechatCatalog({ categories: [category], accounts: [] })).toEqual({
      categories: [category],
      accounts: [],
    });
    expect(decodeWechatArticlePage({ data: [article], nextOffset: 1 })).toEqual({
      data: [article],
      nextOffset: 1,
    });
    expect(decodeWechatRefreshStatus({
      status: "running",
      phase: "feeds",
      completed: 1,
      total: 2,
      summary: null,
      errorCode: null,
    })).toEqual({
      status: "running",
      phase: "feeds",
      completed: 1,
      total: 2,
      summary: null,
      errorCode: null,
    });
    expect(decodeWechatContent({ html: "<p>正文</p>" })).toEqual({
      html: "<p>正文</p>",
    });
    const operation = subscriptionFixture.operations.data[0];
    expect(decodeWechatSubscriptionOperation(operation)).toEqual(operation);
    expect(decodeWechatSubscriptionOperationList(subscriptionFixture.operations))
      .toEqual(subscriptionFixture.operations);
    expect(decodeWechatSubscriptionQuota(subscriptionFixture.quota)).toEqual({
      used: 1,
      limit: 20,
    });
    const membership = {
      source: {
        sourceId: "wxs_abcdefghijklmnop",
        displayName: "测试公众号",
        state: "active",
      },
      origin: "userLink",
      createdAtMs: 1,
    };
    expect(decodeWechatHubMembershipList({
      data: [membership],
      quota: { used: 1, limit: 20 },
    })).toEqual({ data: [membership], quota: { used: 1, limit: 20 } });
    expect(decodeWechatSubscriptionNotificationList(subscriptionFixture.notifications))
      .toEqual(subscriptionFixture.notifications);
    expect(decodeWechatSubscriptionToastReceipt(subscriptionFixture.toastReceipt))
      .toEqual({
        notificationId: subscriptionFixture.notifications.data[0].notificationId,
        claimed: true,
      });
    expect(JSON.stringify(subscriptionFixture))
      .not.toMatch(/articleUrl|feedUrl|ownerId|authorization|jwt|hmac|session/i);
    expect(() => decodeWechatSubscriptionNotificationList({
      ...subscriptionFixture.notifications,
      ownerId: "foreign-owner",
    })).toThrow(WechatContractError);
  });

  // Rust's WechatHubSubscriptionOriginResource uses serde(rename_all = "camelCase"),
  // so the Local API emits `userLink` at this renderer boundary.
  it("decodes the Local API user-link membership origin", () => {
    const membership = {
      source: {
        sourceId: "wxs_abcdefghijklmnop",
        displayName: "QuantSeek",
        state: "active",
      },
      origin: "userLink",
      createdAtMs: 1,
    };

    expect(decodeWechatHubMembershipList({
      data: [membership],
      quota: { used: 1, limit: 20 },
    })).toEqual({ data: [membership], quota: { used: 1, limit: 20 } });
  });

  it.each([
    { used: 21, limit: 20 },
    { used: 1, limit: 0 },
    {
      operationId: "foreign-id",
      state: "queued",
      source: null,
      quota: { used: 1, limit: 20 },
      message: "已加入队列",
      retryAfterSeconds: 3,
      error: null,
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    {
      operationId: "wsi_abcdefghijklmnop",
      state: "active",
      source: null,
      quota: { used: 1, limit: 20 },
      message: "已完成",
      retryAfterSeconds: null,
      error: null,
      createdAtMs: 1,
      updatedAtMs: 2,
    },
  ])("rejects malformed subscription projections", (value) => {
    expect(() => {
      if ("operationId" in value) decodeWechatSubscriptionOperation(value);
      else decodeWechatSubscriptionQuota(value);
    }).toThrow(WechatContractError);
  });

  // Copied off the wire, not invented: the hub numbers its own categories and reserves -1 for
  // 用户新增, and every account it files there carries the same id. The tab loads catalog,
  // articles and refresh status in one Promise.all, so rejecting this one record emptied the
  // whole page behind a "check your network" banner.
  it("accepts the hub's negative category identifier", () => {
    const userAdded = {
      ...category,
      categoryId: "wechat-server-category--1",
      serverCategoryId: -1,
      serverName: "用户新增",
      displayName: "用户新增",
      origin: "server",
    };
    const account = {
      accountId: "account-1",
      fakeid: "MzI2NDk5NzA0Mw==",
      nickname: "36氪",
      alias: "",
      avatarAvailable: true,
      discoveryUrl: "https://139.224.225.50/wechat-v2/api/rss/MzI2NDk5NzA0Mw==",
      serverCategoryId: -1,
      categoryId: "wechat-server-category--1",
      categoryAssignment: "server",
      subscribed: true,
      serverPresent: true,
      syncState: "current",
      lastUpdateAttemptAtMs: 1785256164052,
      lastUpdateSuccessAtMs: 1785256164052,
      lastUpdateError: null,
    };

    expect(decodeWechatCatalog({ categories: [userAdded], accounts: [account] })).toEqual({
      categories: [userAdded],
      accounts: [account],
    });
  });

  it.each([
    { categories: [{ ...category, secret: "DO_NOT_RENDER" }], accounts: [] },
    // Counts and offsets are ours, so they stay non-negative even though server ids do not.
    { categories: [{ ...category, localSortOrder: -1 }], accounts: [] },
    { categories: [{ ...category, origin: "remote" }], accounts: [] },
    { data: Array.from({ length: 201 }, () => article), nextOffset: null },
    { data: [{ ...article, originalUrl: "https://example.com/article" }], nextOffset: null },
    {
      status: "completed",
      phase: null,
      completed: 0,
      total: 0,
      summary: null,
      errorCode: null,
    },
  ])("rejects malformed or expanded resources", (value) => {
    expect(() => {
      if ("categories" in value) decodeWechatCatalog(value);
      else if ("status" in value) decodeWechatRefreshStatus(value);
      else decodeWechatArticlePage(value);
    }).toThrow(WechatContractError);
  });
});
