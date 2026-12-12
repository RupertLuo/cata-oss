// Boundary: Workbench Renderer research-repository feature; binds repository resources to presentation.

import { useEffect, useRef, type ReactNode } from "react";

import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { BrokerReportsPage } from "./broker-reports/BrokerReportsPage";
import type { ResearchRepositoryFeatureBinding } from "./binding";
import {
  BROKER_REPORTS_PANEL_ID,
  BROKER_REPORTS_TAB_ID,
  ResearchRepositoryHeader,
} from "./ResearchRepositoryHeader";
import "./research-repository.css";
import { recordFailureHandler } from "../../platform/error-diagnostics";

export type { ResearchRepositoryFeatureBinding } from "./binding";

export interface ResearchRepositoryFeatureProps {
  active?: boolean;
  binding: ResearchRepositoryFeatureBinding;
  onBack?: () => void;
  titlebarLeading?: ReactNode;
}

export function ResearchRepositoryFeature({
  active = true,
  binding,
  onBack,
  titlebarLeading,
}: ResearchRepositoryFeatureProps) {
  const loadedAuthority = useRef<string | null>(null);
  useEffect(() => {
    if (!active || loadedAuthority.current === binding.authorityKey) return;
    loadedAuthority.current = binding.authorityKey;
    void (async () => binding.brokerReports.actions.load())()
      .then(() => binding.brokerReports.actions.refresh())
      .catch(recordFailureHandler("broker-reports.load"));
  }, [
    active,
    binding.authorityKey,
    binding.brokerReports.actions.load,
    binding.brokerReports.actions.refresh,
  ]);

  return (
    <CatalystTabs.Root
      aria-label="研报仓库"
      className="research-repository-page"
      onValueChange={() => undefined}
      render={<section />}
      value="broker-reports"
    >
      <ResearchRepositoryHeader
        onBack={onBack}
        onOpenRepository={binding.brokerReports.actions.closeReader}
        titlebarLeading={titlebarLeading}
      />
      <CatalystTabs.Panel
        aria-labelledby={BROKER_REPORTS_TAB_ID}
        className="research-repository-tabpanel"
        id={BROKER_REPORTS_PANEL_ID}
        value="broker-reports"
      >
        <BrokerReportsPage
          actions={binding.brokerReports.actions}
          state={binding.brokerReports.state}
        />
      </CatalystTabs.Panel>
    </CatalystTabs.Root>
  );
}
