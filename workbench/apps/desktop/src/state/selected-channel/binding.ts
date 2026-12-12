import { useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { SelectedChannelCommands } from "./commands";
import type { WorkbenchStore } from "../workbench-store";
import {
  useFollowedCompaniesBinding,
  type FollowedCompaniesBinding,
} from "./followed-companies/binding";
import { useHomeChannelBinding, type HomeChannelBinding } from "./home/binding";
import { useRssChannelBinding, type RssChannelBinding } from "./rss/binding";
import { useWechatChannelBinding, type WechatChannelBinding } from "./wechat/binding";

export interface SelectedChannelFeatureBinding {
  authorityKey: string;
  followedCompanies: FollowedCompaniesBinding;
  home: HomeChannelBinding;
  rss: RssChannelBinding;
  wechat: WechatChannelBinding;
}

export function useSelectedChannelBinding(
  store: WorkbenchStore,
  commands: SelectedChannelCommands,
): SelectedChannelFeatureBinding {
  const selected = useStore(store, useShallow((current) => ({
    authorityKey: [
      current.serviceInstanceId ?? "",
      current.account.accountEpoch ?? 0,
      current.account.access,
      current.account.accountId ?? "",
    ].join(":"),
    state: current.selectedChannel,
  })));
  const state = selected.state;
  const followedCompanies = useFollowedCompaniesBinding(
    state.followedCompanies,
    commands.followedCompanies,
  );
  const home = useHomeChannelBinding(state.home, commands.home);
  const rss = useRssChannelBinding(state.rss, commands.rss);
  const wechat = useWechatChannelBinding(state.wechat, commands.wechat);
  return useMemo(
    () => ({ authorityKey: selected.authorityKey, followedCompanies, home, rss, wechat }),
    [followedCompanies, home, rss, selected.authorityKey, wechat],
  );
}
