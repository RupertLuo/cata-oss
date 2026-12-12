// Boundary: Workbench Renderer selected-channel tab and titlebar presentation only.

import type { ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { ProductTitlebar } from "../../ui/patterns/product-titlebar/ProductTitlebar";

export type SelectedChannelTab = "home" | "financing" | "market" | "favorites" | "library" | "wechat" | "followedCompanies" | "rss";

export interface SelectedChannelTabItem {
  id: SelectedChannelTab;
  label: string;
  notice?: boolean;
  badge?: string;
}

export const SELECTED_CHANNEL_TAB_IDS: Record<
  SelectedChannelTab,
  { panel: string; tab: string }
> = {
  financing: { panel: "home-panel-financing", tab: "home-tab-financing" },
  market: { panel: "home-panel-market", tab: "home-tab-market" },
  favorites: { panel: "home-panel-favorites", tab: "home-tab-favorites" },
  library: { panel: "home-panel-library", tab: "home-tab-library" },
  home: {
    panel: "selected-channel-panel-home",
    tab: "selected-channel-tab-home",
  },
  wechat: {
    panel: "selected-channel-panel-wechat",
    tab: "selected-channel-tab-wechat",
  },
  followedCompanies: {
    panel: "selected-channel-panel-followed-companies",
    tab: "selected-channel-tab-followed-companies",
  },
  rss: {
    panel: "selected-channel-panel-rss",
    tab: "selected-channel-tab-rss",
  },
};

export function SelectedChannelPage({
  activeTab,
  children,
  onTabChange,
  tabs,
  titlebarLeading,
}: {
  activeTab: SelectedChannelTab;
  children: ReactNode;
  onTabChange(tab: SelectedChannelTab): void;
  tabs: readonly SelectedChannelTabItem[];
  titlebarLeading?: ReactNode;
}) {
  return (
    <CatalystTabs.Root
      aria-label="首页"
      className="selected-channel-page"
      onValueChange={onTabChange}
      render={<section />}
      value={activeTab}
    >
      <ProductTitlebar
        aria-label="首页导航"
        className="selected-channel-titlebar"
        title="首页"
        titlebarLeading={titlebarLeading}
      >
        <CatalystTabs.List
          activateOnFocus
          aria-label="内容渠道"
          className="selected-channel-tabs"
        >
          <CatalystTabs.Indicator className="selected-channel-tab-pill" />
          {tabs.map((tab) => {
            const ids = SELECTED_CHANNEL_TAB_IDS[tab.id];
            return (
              <CatalystTabs.Tab
                aria-controls={ids.panel}
                aria-description={tab.badge ? `${tab.badge} 测试版` : undefined}
                id={ids.tab}
                key={tab.id}
                value={tab.id}
              >
                {tab.label}
                {tab.badge ? <span className="selected-channel-tab-badge" aria-hidden="true">{tab.badge}</span> : null}
                {tab.notice ? (
                  <span aria-hidden="true" className="selected-channel-tab-notice" />
                ) : null}
              </CatalystTabs.Tab>
            );
          })}
        </CatalystTabs.List>
        <button
          className="selected-channel-manage-sources"
          onClick={() => onTabChange("wechat")}
          type="button"
        >
          <SlidersHorizontal aria-hidden="true" size={15} />
          管理信息源
        </button>
      </ProductTitlebar>
      {children}
    </CatalystTabs.Root>
  );
}
