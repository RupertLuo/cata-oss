import { useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type {
  LocalProfilesSnapshot,
  SettingsResource,
  SettingsUpdateRequest,
} from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import {
  type PermissionDefaultChange,
  permissionDefaultMatches,
  permissionDefaultUpdate,
} from "../../local-backend/permission-default";
import type { SettingsCommandPort } from "../../state/commands/ports";
import type { WorkbenchState, WorkbenchStore } from "../../state/workbench-store";

export interface SettingsBinding {
  state: Pick<
    WorkbenchState,
    | "catalogFailure"
    | "catalogStatus"
    | "credentialMutationByProvider"
    | "credentials"
    | "dataHealth"
    | "providerCatalog"
    | "refreshingDataHealth"
    | "refreshingRuntimeDiagnostics"
    | "runtimeDiagnostics"
    | "runtimeDiagnosticsFailure"
    | "savingSettings"
    | "settings"
    | "settingsFailure"
  >;
  actions: {
    deleteCredential(providerId: string): Promise<unknown>;
    refreshCatalog(): Promise<unknown>;
    refreshDataHealth(): Promise<unknown>;
    readLocalProfiles(): Promise<LocalProfilesSnapshot>;
    selectLocalProfile(accountId: string | null): Promise<LocalProfilesSnapshot>;
    refreshRuntimeDiagnostics(): Promise<unknown>;
    revalidateCredential(providerId: string): Promise<unknown>;
    save(request: SettingsUpdateRequest): Promise<unknown>;
    setPermissionDefault(change: PermissionDefaultChange): Promise<unknown>;
    storeCredential(providerId: string, value: string, baseUrl?: string | null): Promise<unknown>;
  };
}

export function useSettingsBinding(
  store: WorkbenchStore,
  commands: SettingsCommandPort,
): SettingsBinding {
  const bindingState = useStore(store, useShallow((state) => ({
    catalogFailure: state.catalogFailure,
    catalogStatus: state.catalogStatus,
    credentialMutationByProvider: state.credentialMutationByProvider,
    credentials: state.credentials,
    dataHealth: state.dataHealth,
    providerCatalog: state.providerCatalog,
    refreshingDataHealth: state.refreshingDataHealth,
    refreshingRuntimeDiagnostics: state.refreshingRuntimeDiagnostics,
    runtimeDiagnostics: state.runtimeDiagnostics,
    runtimeDiagnosticsFailure: state.runtimeDiagnosticsFailure,
    savingSettings: state.savingSettings,
    settings: state.settings,
    settingsFailure: state.settingsFailure,
  })));
  const actions = useMemo<SettingsBinding["actions"]>(() => ({
    deleteCredential: (providerId) =>
      commands.deleteCredential(providerId),
    refreshCatalog: () => commands.refreshCatalog(),
    refreshDataHealth: () => commands.refreshDataHealth(),
    readLocalProfiles: () => commands.readLocalProfiles(),
    selectLocalProfile: (accountId) => commands.selectLocalProfile(accountId),
    refreshRuntimeDiagnostics: () =>
      commands.refreshRuntimeDiagnostics(),
    revalidateCredential: (providerId) =>
      commands.revalidateCredential(providerId),
    save: (request) => commands.updateSettings(request),
    setPermissionDefault: async (change) => {
      const apply = async (settings: SettingsResource) => {
        if (permissionDefaultMatches(settings, change.mode)) return;
        await commands.updateSettings(
          permissionDefaultUpdate(settings, change),
        );
      };
      const settings = store.getState().settings;
      if (!settings) return;
      try {
        await apply(settings);
      } catch (error) {
        if (
          !(error instanceof LocalApiError)
          || error.code !== "settings_revision_conflict"
        ) {
          throw error;
        }
        await commands.hydrate();
        const latest = store.getState().settings;
        if (latest) await apply(latest);
      }
    },
    storeCredential: (providerId, value, baseUrl) =>
      baseUrl !== undefined
        ? commands.storeCredential(providerId, value, baseUrl)
        : commands.storeCredential(providerId, value),
  }), [commands, store]);

  return useMemo(
    () => ({ actions, state: bindingState }),
    [actions, bindingState],
  );
}
