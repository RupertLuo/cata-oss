import { describe, expect, it, vi } from "vitest";

import type { EventEnvelope } from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { createWorkbenchStore } from "../workbench-store";
import { SelectedChannelCommands } from "./commands";

function event(kind: string): EventEnvelope {
  return {
    serviceInstanceId: "service-1",
    sequence: 1,
    revision: 1,
    kind,
    payload: {},
  };
}

describe("SelectedChannelCommands", () => {
  it("routes refresh events without reloading visible RSS rows after background sync", () => {
    const commands = new SelectedChannelCommands({
      selectedChannel: {
        followedCompanies: {},
        home: {},
        rss: {},
        wechat: {},
      },
    } as LocalApiClient, createWorkbenchStore());
    const wechat = vi.spyOn(commands.wechat, "handleWechatUpdated").mockResolvedValue();
    const subscriptions = vi.spyOn(
      commands.wechat,
      "handleSubscriptionOperationsUpdated",
    ).mockResolvedValue();
    const notifications = vi.spyOn(
      commands.wechat,
      "handleSubscriptionNotificationsUpdated",
    ).mockResolvedValue();
    const rss = vi.spyOn(commands.rss, "load").mockResolvedValue();
    const followedCompanies = vi.spyOn(
      commands.followedCompanies,
      "handleUpdated",
    ).mockResolvedValue();

    commands.acceptAppliedEvents([
      event("selectedChannel.wechat.updated"),
      event("selectedChannel.wechat.subscriptionOperationsUpdated"),
      event("selectedChannel.wechat.subscriptionNotificationsUpdated"),
      event("selectedChannel.rss.updated"),
      event("selectedChannel.followedCompanies.updated"),
      event("researchRepository.brokerReports.updated"),
      event("thread.updated"),
    ]);

    expect(wechat).toHaveBeenCalledOnce();
    expect(subscriptions).toHaveBeenCalledOnce();
    expect(notifications).toHaveBeenCalledOnce();
    expect(rss).not.toHaveBeenCalled();
    expect(followedCompanies).toHaveBeenCalledOnce();
  });
});
