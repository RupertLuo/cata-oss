import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WechatHubMembershipResource } from "../../../local-backend/selected-channel/wechat";
import { WechatPersonalizedSubscriptionGroup } from "./WechatPersonalizedSubscriptionGroup";

afterEach(cleanup);

const membership: WechatHubMembershipResource = {
  source: {
    sourceId: "wxs_abcdefghijklmnop",
    displayName: "QuantSeek",
    state: "active",
  },
  origin: "userLink",
  createdAtMs: 1,
};

describe("WechatPersonalizedSubscriptionGroup", () => {
  it("shows only the supplied account memberships and confirms unsubscribe", async () => {
    const unsubscribe = vi.fn(async () => undefined);
    render(
      <WechatPersonalizedSubscriptionGroup
        busy={false}
        memberships={[membership]}
        onUnsubscribe={unsubscribe}
        quota={{ used: 1, limit: 20 }}
        searching={false}
      />,
    );

    expect(screen.getByRole("group", { name: "个性化关注" })).toBeVisible();
    expect(screen.getByText("1 / 20")).toBeVisible();
    expect(screen.getByText("QuantSeek")).toBeVisible();
    expect(screen.getByText("更新正常 · 通过文章链接添加")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "取消关注 QuantSeek" }));
    expect(screen.getByRole("button", { name: "确认取消" })).toBeVisible();
    expect(unsubscribe).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认取消" }));
    await waitFor(() => expect(unsubscribe).toHaveBeenCalledWith(membership.source.sourceId));
  });

  it("renders an explicit account-scoped empty state", () => {
    render(
      <WechatPersonalizedSubscriptionGroup
        busy={false}
        memberships={[]}
        onUnsubscribe={vi.fn()}
        quota={{ used: 0, limit: 20 }}
        searching={false}
      />,
    );
    expect(screen.getByText("还没有个性化关注的公众号")).toBeVisible();
  });
});
