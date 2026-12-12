import { useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { ResearchRepositoryCommands } from "../../state/research-repository/commands";
import type { WorkbenchStore } from "../../state/workbench-store";
import {
  useBrokerReportsBinding,
  type BrokerReportsBinding,
} from "./broker-reports/binding";

export interface ResearchRepositoryFeatureBinding {
  authorityKey: string;
  brokerReports: BrokerReportsBinding;
}

export function useResearchRepositoryBinding(
  store: WorkbenchStore,
  commands: ResearchRepositoryCommands,
): ResearchRepositoryFeatureBinding {
  const selected = useStore(store, useShallow((current) => ({
    authorityKey: `${current.serviceInstanceId ?? ""}:${current.account.accountEpoch ?? 0}:${current.account.authenticated}:${current.account.access}:${current.account.accountId ?? current.account.user?.id ?? ""}:${current.researchRepository.brokerReports.loadVersion}`,
    repository: current.researchRepository,
  })));
  const brokerReports = useBrokerReportsBinding(
    selected.repository.brokerReports,
    commands.brokerReports,
  );
  return useMemo(() => ({
    authorityKey: selected.authorityKey,
    brokerReports,
  }), [brokerReports, selected.authorityKey]);
}
