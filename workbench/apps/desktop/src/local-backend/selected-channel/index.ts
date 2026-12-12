import type { FollowedCompaniesClient } from "./followed-companies";
import type { HomeClient } from "./home";
import type { RssClient } from "./rss";
import type { WechatClient } from "./wechat";

export interface SelectedChannelClients {
  followedCompanies: FollowedCompaniesClient;
  home: HomeClient;
  rss: RssClient;
  wechat: WechatClient;
}

export * from "./followed-companies";
export * from "./home";
export * from "./rss";
export * from "./wechat";
