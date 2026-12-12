// Boundary: Workbench Renderer research-repository titlebar presentation only.

import type { ReactNode } from "react";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { ProductTitlebar } from "../../ui/patterns/product-titlebar/ProductTitlebar";

export const BROKER_REPORTS_TAB_ID = "research-repository-broker-reports-tab";
export const BROKER_REPORTS_PANEL_ID = "research-repository-broker-reports-panel";

export function ResearchRepositoryHeader({
  onBack,
  onOpenRepository,
  titlebarLeading,
}: {
  onBack?: () => void;
  onOpenRepository: () => void;
  titlebarLeading?: ReactNode;
}) {
  return (
    <ProductTitlebar
      aria-label="研报仓库导航"
      className="research-repository-titlebar"
      onBack={onBack}
      title={(
        <button
          aria-label="返回研报仓库总览"
          className="research-repository-home"
          onClick={onOpenRepository}
          type="button"
        >
          研报仓库
        </button>
      )}
      titlebarLeading={titlebarLeading}
    >
      <CatalystTabs.List aria-label="研报类型" className="research-repository-tabs">
        <CatalystTabs.Indicator className="research-repository-tab-pill" />
        <CatalystTabs.Tab
          aria-controls={BROKER_REPORTS_PANEL_ID}
          id={BROKER_REPORTS_TAB_ID}
          value="broker-reports"
        >
          券商研报
        </CatalystTabs.Tab>
      </CatalystTabs.List>
    </ProductTitlebar>
  );
}
