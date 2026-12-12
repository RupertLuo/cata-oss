import { useEffect, useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { TransferStationCommands } from "../../state/transfer-station/commands";
import type { WorkbenchStore } from "../../state/workbench-store";
import type { TransferStationBinding } from "./types";
import { recordFailureHandler } from "../../platform/error-diagnostics";

export function useTransferStationBinding(
  store: WorkbenchStore,
  commands: TransferStationCommands,
): TransferStationBinding {
  const selected = useStore(store, useShallow((state) => ({
    items: state.transferStation.items,
    loadStatus: state.transferStation.loadStatus,
    loadFailure: state.transferStation.loadFailure,
    addFailure: state.transferStation.addFailure,
    clearFailure: state.transferStation.clearFailure,
    removeFailures: state.transferStation.removeFailures,
    retryFailures: state.transferStation.retryFailures,
    resolveFailures: state.transferStation.resolveFailures,
    authorityKey: `${state.serviceInstanceId ?? ""}:${state.account.accountEpoch ?? 0}:${state.account.authenticated}:${state.account.access}:${state.account.accountId ?? state.account.user?.id ?? ""}`,
    accountActive: state.account.access === "active",
    serviceInstanceId: state.serviceInstanceId,
  })));
  useEffect(() => {
    if (selected.serviceInstanceId && selected.accountActive) {
      void commands.load().catch(recordFailureHandler("transfer-station.load"));
    }
  }, [commands, selected.accountActive, selected.authorityKey, selected.serviceInstanceId]);
  const actions = useMemo<TransferStationBinding["actions"]>(() => ({
    saveLibrary: (source, favorite, title) => commands.saveLibrary(source, favorite, title),
    changeLibrary: (itemIds, action, confirmDelete) => commands.changeLibrary(itemIds, action, confirmDelete),
    add: (source) => commands.add(source),
    remove: (itemId) => commands.remove(itemId),
    clear: () => commands.clear(),
    retry: (itemId) => commands.retry(itemId),
    resolve: (itemId) => commands.resolve(itemId),
    dismissFailure: (lane, itemId) => commands.dismissFailure(lane, itemId),
  }), [commands]);
  return useMemo(() => ({
    authorityKey: selected.authorityKey,
    state: {
      items: selected.items,
      loadStatus: selected.loadStatus,
      loadFailure: selected.loadFailure,
      addFailure: selected.addFailure,
      clearFailure: selected.clearFailure,
      removeFailures: selected.removeFailures,
      retryFailures: selected.retryFailures,
      resolveFailures: selected.resolveFailures,
    },
    actions,
  }), [
    actions,
    selected.authorityKey,
    selected.addFailure,
    selected.clearFailure,
    selected.items,
    selected.loadFailure,
    selected.loadStatus,
    selected.removeFailures,
    selected.resolveFailures,
    selected.retryFailures,
  ]);
}
