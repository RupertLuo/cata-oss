import type { EventEnvelope } from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { createRequestId } from "../../local-backend/request-id";
import { FollowedCompaniesController } from "./followed-companies/controller";
import { HomeChannelController } from "./home/controller";
import { RssChannelController } from "./rss/controller";
import { WechatChannelController } from "./wechat/controller";
import type { WorkbenchStore } from "../workbench-store";
import { recordFailureHandler } from "../../platform/error-diagnostics";

type RequestIdFactory = (prefix: string) => string;

export class SelectedChannelCommands {
  readonly home: HomeChannelController;
  readonly wechat: WechatChannelController;
  readonly rss: RssChannelController;
  readonly followedCompanies: FollowedCompaniesController;

  constructor(
    client: LocalApiClient,
    store: WorkbenchStore,
    requestId: RequestIdFactory = createRequestId,
  ) {
    this.home = new HomeChannelController(client.selectedChannel.home, store, requestId);
    this.wechat = new WechatChannelController(client.selectedChannel.wechat, store, requestId);
    this.rss = new RssChannelController(client.selectedChannel.rss, store);
    this.followedCompanies = new FollowedCompaniesController(
      client.selectedChannel.followedCompanies,
      store,
      requestId,
    );
  }

  softInvalidate(): void {
    this.home.invalidate();
    this.wechat.invalidate();
    this.rss.invalidate();
    this.followedCompanies.invalidate();
  }

  hardReset(): void {
    this.home.reset();
    this.wechat.reset();
    this.rss.reset();
    this.followedCompanies.reset();
  }

  acceptAppliedEvents(events: readonly EventEnvelope[]): void {
    const kinds = new Set(events.map((event) => event.kind));
    if (kinds.has("selectedChannel.wechat.updated")) {
      void this.wechat.handleWechatUpdated().catch(recordFailureHandler("wechat.handleWechatUpdated"));
    }
    if (kinds.has("selectedChannel.wechat.subscriptionOperationsUpdated")) {
      void this.wechat.handleSubscriptionOperationsUpdated().catch(
        recordFailureHandler("wechat.handleSubscriptionOperationsUpdated"),
      );
    }
    if (kinds.has("selectedChannel.wechat.subscriptionNotificationsUpdated")) {
      void this.wechat.handleSubscriptionNotificationsUpdated().catch(
        recordFailureHandler("wechat.handleSubscriptionNotificationsUpdated"),
      );
    }
    if (kinds.has("selectedChannel.followedCompanies.updated")) {
      void this.followedCompanies.handleUpdated().catch(recordFailureHandler("followedCompanies.handleUpdated"));
    }
  }
}
