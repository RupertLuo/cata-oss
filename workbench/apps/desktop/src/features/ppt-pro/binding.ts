// Boundary: PPT Pro Renderer binding; projects Local Backend-owned capability and invokes typed Local Backend commands only.

import { useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type {
  PptProCapability,
  PptProModelOptions,
  PptProStartRequest,
  PptProTemplate,
  PptProTemplateImportRequest,
} from "../../local-backend/ppt-pro/contracts";
import {
  recordBestEffortFailure,
  recordFailure,
} from "../../platform/error-diagnostics";
import type { PptProCommandPort } from "../../state/commands/ports";
import {
  selectFeatureModel,
  type WorkbenchStore,
} from "../../state/workbench-store";

import { selectPptProModels } from "./ppt-pro-model-options";

export interface PptProBinding {
  state: {
    available: boolean;
    authorityKey: string;
    capability: PptProCapability | null;
    model: ReturnType<typeof selectFeatureModel>;
    models: ReturnType<typeof selectPptProModels>;
  };
  actions: {
    importTemplate(request: PptProTemplateImportRequest): Promise<PptProTemplate>;
    listTemplates(): Promise<PptProTemplate[]>;
    loadTemplatePreview(templateId: string): Promise<Blob>;
    recompileTemplate(templateId: string): Promise<PptProTemplate>;
    renameTemplate(templateId: string, displayName: string): Promise<PptProTemplate>;
    removeTemplate(templateId: string): Promise<void>;
    startConversation(request: PptProStartRequest, options?: PptProModelOptions): Promise<void>;
  };
}

const POST_START_HYDRATION_RETRY_MS = 100;

export function usePptProBinding(
  store: WorkbenchStore,
  commands: PptProCommandPort,
  openConversation?: (threadId: string) => void,
): PptProBinding {
  const state = useStore(store, useShallow((current) => ({
    accountIdentity: accountIdentity(current.account),
    activeThreadId: current.activeThreadId,
    providerCatalog: current.providerCatalog,
    providerCatalogKey: providerCatalogKey(current.providerCatalog),
    rootState: current.rootState,
    serviceInstanceId: current.serviceInstanceId,
    threads: current.threads,
  })));
  const [capability, setCapability] = useState<PptProCapability | null>(null);

  useEffect(() => {
    setCapability(null);
    if (state.rootState !== "ready") return undefined;
    let current = true;
    void commands.readPptProCapability()
      .then((next) => {
        if (current) setCapability(next);
      })
      .catch((error) => {
        recordFailure("ppt-pro.capability.read", error);
        if (current) setCapability({ available: false, reason: "localBackendUnavailable" });
      });
    return () => { current = false; };
  }, [
    commands,
    state.accountIdentity,
    state.providerCatalogKey,
    state.rootState,
    state.serviceInstanceId,
  ]);

  const models = useMemo(() => selectPptProModels(store.getState()), [state.providerCatalog, store]);
  const activeThread = state.activeThreadId ? state.threads[state.activeThreadId] : undefined;
  const model = useMemo(
    () => activeThread?.model
      ? selectFeatureModel(store.getState(), activeThread.model)
      : null,
    [activeThread?.model, state.providerCatalog, store],
  );
  const bindingState = useMemo<PptProBinding["state"]>(() => ({
    available: Boolean(capability?.available && state.rootState === "ready"),
    authorityKey: `${state.serviceInstanceId ?? "none"}:${state.accountIdentity}`,
    capability,
    model,
    models,
  }), [capability, model, models, state.accountIdentity, state.rootState, state.serviceInstanceId]);
  const actions = useMemo<PptProBinding["actions"]>(() => ({
    importTemplate: (request) => commands.importPptProTemplate(request),
    listTemplates: () => commands.listPptProTemplates(),
    loadTemplatePreview: (templateId) => commands.readPptProTemplatePreview(templateId),
    recompileTemplate: (templateId) => commands.recompilePptProTemplate(templateId),
    renameTemplate: (templateId, displayName) => commands.renamePptProTemplate(
      templateId,
      displayName,
    ),
    removeTemplate: (templateId) => commands.removePptProTemplate(templateId),
    startConversation: async (request, options) => {
      const started = await commands.startPptProConversation({ intake: request, ...options });
      await hydrateStartedThread(commands, started.threadId);
      try {
        if (openConversation) {
          openConversation(started.threadId);
        } else {
          commands.selectThread(started.threadId);
        }
      } catch (error) {
        // error-policy: best-effort post-start selection cannot roll back the Local Backend-owned conversation
        recordBestEffortFailure("ppt-pro.conversation.select-after-start", error);
      }
    },
  }), [commands, openConversation]);

  return useMemo(
    () => ({ actions, state: bindingState }),
    [actions, bindingState],
  );
}

async function hydrateStartedThread(
  commands: PptProCommandPort,
  threadId: string,
): Promise<void> {
  try {
    await commands.openThread(threadId);
    return;
  } catch (error) {
    // error-policy: best-effort first hydration failure is retried before native events reconcile it
    recordBestEffortFailure("ppt-pro.conversation.hydrate-first-attempt", error);
    await new Promise((resolve) => {
      globalThis.setTimeout(resolve, POST_START_HYDRATION_RETRY_MS);
    });
  }
  try {
    await commands.openThread(threadId);
  } catch (error) {
    // error-policy: best-effort persistent hydration cannot roll back the committed Local Backend Thread and Turn
    recordBestEffortFailure("ppt-pro.conversation.hydrate-after-start", error);
  }
}

function accountIdentity(account: ReturnType<WorkbenchStore["getState"]>["account"]): string {
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}`;
}

function providerCatalogKey(
  catalog: ReturnType<WorkbenchStore["getState"]>["providerCatalog"],
): string {
  if (!catalog) return "none";
  const providers = catalog.modelProviders
    .map((provider) => {
      const models = provider.models.map((model) => model.id).join(",");
      return `${provider.id}:${provider.selectable}:${provider.credentialStatus}:${models}`;
    })
    .join("|");
  return `${catalog.defaultModel ?? ""}#${providers}`;
}
