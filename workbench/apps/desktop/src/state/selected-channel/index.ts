import type { EventEnvelope } from "../../local-backend/contracts";
import {
  initialHomeChannelState,
  type HomeChannelState,
} from "./home/state";
import {
  initialWechatChannelState,
  reduceWechatChannelEvent,
  type WechatChannelState,
} from "./wechat/state";
import {
  initialFollowedCompaniesState,
  reduceFollowedCompaniesEvent,
  type FollowedCompaniesState,
} from "./followed-companies/state";
import {
  initialRssChannelState,
  reduceRssChannelEvent,
  type RssChannelState,
} from "./rss/state";

export interface SelectedChannelState {
  home: HomeChannelState;
  wechat: WechatChannelState;
  rss: RssChannelState;
  followedCompanies: FollowedCompaniesState;
}

export function initialSelectedChannelState(): SelectedChannelState {
  return {
    home: initialHomeChannelState(),
    wechat: initialWechatChannelState(),
    rss: initialRssChannelState(),
    followedCompanies: initialFollowedCompaniesState(),
  };
}

export function reduceSelectedChannelEvent(
  state: SelectedChannelState,
  event: EventEnvelope,
): SelectedChannelState | null {
  const wechat = reduceWechatChannelEvent(state.wechat, event);
  if (wechat !== null) return { ...state, wechat };
  const rss = reduceRssChannelEvent(state.rss, event);
  if (rss !== null) return { ...state, rss };
  const followedCompanies = reduceFollowedCompaniesEvent(state.followedCompanies, event);
  return followedCompanies === null ? null : { ...state, followedCompanies };
}

export * from "./commands";
export * from "./home/controller";
export * from "./home/state";
export * from "./followed-companies/controller";
export * from "./followed-companies/state";
export * from "./rss/controller";
export * from "./rss/state";
export * from "./wechat/controller";
export * from "./wechat/state";
