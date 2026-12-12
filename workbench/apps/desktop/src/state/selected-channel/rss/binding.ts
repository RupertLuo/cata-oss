import { useMemo } from "react";

import type { RssChannelController } from "./controller";
import type {
  RssChannelActions as RssStateActions,
  RssChannelState,
} from "./state";

export interface RssChannelActions extends RssStateActions {
  load(): Promise<unknown> | unknown;
}

export interface RssChannelBinding {
  state: RssChannelState;
  actions: RssChannelActions;
}

export function useRssChannelBinding(
  state: RssChannelState,
  controller: RssChannelController,
): RssChannelBinding {
  const actions = useMemo<RssChannelActions>(() => ({
    load: () => controller.load(),
    loadMore: () => controller.loadMore(),
    setCategory: (category) => controller.setCategory(category),
    setSourceGroup: (sourceGroup) => controller.setSourceGroup(sourceGroup),
  }), [controller]);
  return useMemo(() => ({ actions, state }), [actions, state]);
}
