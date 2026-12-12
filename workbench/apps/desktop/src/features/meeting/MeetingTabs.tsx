import type { ReactNode } from "react";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { ProductTitlebar } from "../../ui/patterns/product-titlebar/ProductTitlebar";

export type MeetingTab = "live" | "minutes";

const TABS: ReadonlyArray<{ id: MeetingTab; label: string }> = [
  { id: "live", label: "现场会议" },
  { id: "minutes", label: "会议纪要" },
];

export const MEETING_TAB_IDS: Record<MeetingTab, { panel: string; tab: string }> = {
  live: {
    panel: "meeting-panel-live",
    tab: "meeting-tab-live",
  },
  minutes: {
    panel: "meeting-panel-minutes",
    tab: "meeting-tab-minutes",
  },
};

export function MeetingTabs({
  activeTab,
  children,
  onBack,
  onTabChange,
  titlebarLeading,
}: {
  activeTab: MeetingTab;
  children: ReactNode;
  onBack?: () => void;
  onTabChange(tab: MeetingTab): void;
  titlebarLeading?: ReactNode;
}) {
  return (
    <CatalystTabs.Root
      aria-label="会议"
      className="meeting-feature"
      onValueChange={onTabChange}
      render={<section />}
      value={activeTab}
    >
      <ProductTitlebar
        aria-label="会议导航"
        className="meeting-titlebar"
        onBack={onBack}
        title="会议"
        titlebarLeading={titlebarLeading}
      >
        <CatalystTabs.List
          activateOnFocus
          aria-label="会议功能"
          className="meeting-tabs"
        >
          <CatalystTabs.Indicator className="meeting-tab-pill" />
          {TABS.map((tab) => {
            const ids = MEETING_TAB_IDS[tab.id];
            return (
              <CatalystTabs.Tab
                aria-controls={ids.panel}
                id={ids.tab}
                key={tab.id}
                value={tab.id}
              >
                {tab.label}
              </CatalystTabs.Tab>
            );
          })}
        </CatalystTabs.List>
      </ProductTitlebar>
      {children}
    </CatalystTabs.Root>
  );
}
