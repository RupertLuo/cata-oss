// Boundary: Workbench Renderer view composition; delegates product actions to typed feature bindings.

import { useCallback, useRef, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { AutomationsPage } from "../automations/AutomationsPage";
import type { AutomationsBinding } from "../automations/binding";
import type { ConversationBinding } from "../conversation/binding";
import type { ConversationWorkspaceOptimisticSubmission } from "../conversation/ConversationWorkspace";
import { SkillLibraryPage } from "../integrations/SkillLibraryPage";
import type { IntegrationsBinding } from "../integrations/binding";
import { LauncherPage } from "../launchers/LauncherPage";
import type {
  MeetingFeatureBinding,
  MeetingFeatureProps,
} from "../meeting/MeetingFeature";
import { PptProFeature } from "../ppt-pro/PptProFeature";
import type { PptProBinding } from "../ppt-pro/binding";
import type {
  ResearchRepositoryFeatureBinding,
  ResearchRepositoryFeatureProps,
} from "../research-repository/ResearchRepositoryFeature";
import type {
  SelectedChannelFeatureBinding,
  SelectedChannelFeatureProps,
} from "../selected-channel/SelectedChannelFeature";
import type { SelectedChannelConversationBinding } from "../../state/selected-channel/home/binding";
import { ProviderCredentialsPage } from "../settings/ProviderCredentialsPage";
import { SettingsPage } from "../settings/SettingsPage";
import type { SettingsBinding } from "../settings/binding";
import { ArchivedThreadsPage } from "../workspace/ArchivedThreadsPage";
import { TodoPage, type TodoCommands } from "../todos/TodoPage";
import type { WorkspaceBinding } from "../workspace/binding";
import type { ShellBinding } from "./binding";
import { copyTurnAttachment } from "./workbench-shell-helpers";
import {
  ProductFeatureBoundary,
  type ProductFeatureLoader,
} from "./ProductFeatureBoundary";
import type {
  WorkbenchView,
  WorkbenchViewNavigation,
} from "./controllers/useWorkbenchViewNavigation";

export interface WorkbenchViewHostProps {
  selectedChannelNavigation?: { tab: NonNullable<SelectedChannelFeatureProps["initialTab"]>; revision: number };
  activeView: WorkbenchView;
  automations: AutomationsBinding;
  conversation: ConversationBinding;
  draftThread: boolean;
  installFrozen: boolean;
  recoveryRevision?: number;
  integrations: IntegrationsBinding;
  loaders: {
    meeting?: ProductFeatureLoader<MeetingFeatureProps>;
    researchRepository?: ProductFeatureLoader<ResearchRepositoryFeatureProps>;
    selectedChannel?: ProductFeatureLoader<SelectedChannelFeatureProps>;
  };
  navigation: Pick<
    WorkbenchViewNavigation,
    "closeProduct" | "openView" | "visitedProducts"
  >;
  onOptimisticSubmissionChange(
    submission: ConversationWorkspaceOptimisticSubmission | null,
  ): void;
  onSelectConversationThread(threadId: string): void;
  onStartLibraryConversation?: (prompt: string) => void;
  products: {
    meeting?: MeetingFeatureBinding;
    researchRepository?: ResearchRepositoryFeatureBinding;
    selectedChannel?: SelectedChannelFeatureBinding;
    selectedChannelConversation?: SelectedChannelConversationBinding;
  };
  pptPro: PptProBinding;
  settings: SettingsBinding;
  shell: ShellBinding;
  todos?: TodoCommands;
  onTodoCountChange(count: number): void;
  titlebarLeading?: ReactNode;
  workspaceLeading?: ReactNode;
  workspace: WorkspaceBinding;
}

export function WorkbenchViewHost({
  selectedChannelNavigation,
  activeView,
  automations,
  conversation,
  draftThread,
  installFrozen,
  recoveryRevision = 0,
  integrations,
  loaders,
  navigation,
  onOptimisticSubmissionChange,
  onSelectConversationThread,
  onStartLibraryConversation,
  products,
  pptPro,
  settings,
  shell,
  todos,
  onTodoCountChange,
  titlebarLeading,
  workspaceLeading,
  workspace,
}: WorkbenchViewHostProps) {
  const launcherOptimisticRevision = useRef(0);
  const sourceAuthority = useRef(products.selectedChannel?.authorityKey);
  sourceAuthority.current = products.selectedChannel?.authorityKey;
  const conversationState = conversation.state;
  const thread = !draftThread && conversationState.activeThreadId
    ? conversationState.threads[conversationState.activeThreadId]
    : undefined;
  const closeSettings = useCallback(() => {
    navigation.openView("conversation");
    window.setTimeout(() => {
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送消息"]')?.focus();
    }, 0);
  }, [navigation.openView]);
  const hasGenericTitlebar = activeView !== "conversation"
    && activeView !== "meeting"
    && activeView !== "selectedChannel"
    && activeView !== "researchRepository"
    && activeView !== "todos"
    && activeView !== "library";

  return (
    <>
      {hasGenericTitlebar ? (
        <div className="window-titlebar-drag-region">
          {titlebarLeading}
        </div>
      ) : null}
      {activeView === "quickstart" ? (
        <LauncherPage
          key={pptPro.state.authorityKey}
          capabilities={conversationState.capabilities}
          deliveryTemplates={{
            listPptTemplates: pptPro.actions.listTemplates,
            loadPptTemplatePreview: pptPro.actions.loadTemplatePreview,
            importPptTemplate: pptPro.actions.importTemplate,
            recompilePptTemplate: pptPro.actions.recompileTemplate,
          }}
          failure={shell.state.failure}
          models={conversationState.models}
          onLaunch={async (
            origin,
            modelId,
            prompt,
            skills,
            attachments,
            reasoningEffort,
            permissionMode,
          ) => {
            flushSync(() => {
              onOptimisticSubmissionChange({
                attachments: attachments.map(copyTurnAttachment),
                knownUserItemIds: thread?.turns
                  .flatMap((turn) => turn.items)
                  .filter((item) => item.kind === "userMessage")
                  .map((item) => item.id) ?? [],
                prompt,
                revision: ++launcherOptimisticRevision.current,
              });
            });
            try {
              await conversation.actions.launch(origin, {
                attachments,
                modelId,
                permissionMode,
                prompt,
                reasoningEffort,
                skills,
              });
              navigation.openView("conversation");
            } catch (error) {
              onOptimisticSubmissionChange(null);
              throw error;
            }
          }}
          onModelChange={(modelId, reasoningEffort) => (
            conversation.actions.selectThreadModel(null, modelId, reasoningEffort)
          )}
          onOpenProviderSettings={() => navigation.openView("providerCredentials")}
          onPrewarm={conversation.actions.prewarm}
          selectedModelId={conversationState.selectedModelId}
        />
      ) : null}
      {activeView === "pptPro" ? (
        <PptProFeature
          key={pptPro.state.authorityKey}
          available={pptPro.state.available && !installFrozen}
          models={pptPro.state.models}
          unavailableReason={pptProCapabilityReason(pptPro.state.capability)}
          onImportTemplate={pptPro.actions.importTemplate}
          onListTemplates={pptPro.actions.listTemplates}
          onLoadTemplatePreview={pptPro.actions.loadTemplatePreview}
          onRecompileTemplate={pptPro.actions.recompileTemplate}
          onRenameTemplate={pptPro.actions.renameTemplate}
          onRemoveTemplate={pptPro.actions.removeTemplate}
          onStartConversation={async (request, options) => {
            // Keep intake mounted until Local Backend atomically creates and prepares the thread.
            // A rejected local file must preserve the user's draft and actionable error.
            await pptPro.actions.startConversation(request, options);
            flushSync(() => navigation.openView("conversation"));
          }}
        />
      ) : null}
      {activeView !== "conversation" && activeView !== "meeting"
        ? workspaceLeading
        : null}
      {products.meeting && loaders.meeting ? (
        <ProductFeatureBoundary
          active={activeView === "meeting"}
          label="会议"
          loader={loaders.meeting}
          props={{
            active: activeView === "meeting",
            binding: products.meeting,
            interactions: Object.values(conversationState.interactions),
            meetingTranscription: shell.state.meetingTranscription,
            models: conversationState.models,
            onBack: navigation.closeProduct,
            onCancelLiveStart: shell.actions.abortMeetingTranscription,
            onModelChange: conversation.actions.selectModel,
            onOpenProviderSettings: () => navigation.openView("providerCredentials"),
            onRespond: conversation.actions.respond,
            selectedModelId: conversationState.selectedModelId,
            showReasoning: conversationState.settings?.privacy.showReasoning ?? true,
            threads: conversationState.threads,
            titlebarLeading,
          }}
          visited={navigation.visitedProducts.meeting}
        />
      ) : null}
      {activeView === "archived" ? (
        <ArchivedThreadsPage
          failure={workspace.state.archivedThreadsFailure}
          meeting={products.meeting}
          onDeleteThread={conversation.actions.deleteThread}
          onUnarchiveThread={workspace.actions.unarchiveThread}
          threadMetadata={workspace.state.threadMetadata}
          threadOrder={workspace.state.archivedThreadOrder}
          threads={workspace.state.archivedThreads}
        />
      ) : null}
      {activeView === "todos" && todos ? (
        <TodoPage commands={todos} onOpenCountChange={onTodoCountChange} titlebarLeading={titlebarLeading} />
      ) : null}
      {activeView === "integrations" ? (
        <SkillLibraryPage
          key={integrations.state.authorityKey}
          onStartConversation={onStartLibraryConversation}
          readOnly={installFrozen}
          actions={integrations.actions}
          {...integrations.state}
          projects={workspace.state.projectOrder.flatMap(
            (id) => workspace.state.projects[id] ?? [],
          )}
        />
      ) : null}
      {activeView === "providerCredentials" ? (
        <ProviderCredentialsPage
          catalog={settings.state.providerCatalog}
          catalogFailure={settings.state.catalogFailure}
          catalogStatus={settings.state.catalogStatus}
          credentialMutationByProvider={settings.state.credentialMutationByProvider}
          credentials={settings.state.credentials}
          onBack={closeSettings}
          onDelete={settings.actions.deleteCredential}
          onRefresh={settings.actions.refreshCatalog}
          onRevalidate={settings.actions.revalidateCredential}
          onStore={settings.actions.storeCredential}
        />
      ) : null}
      {activeView === "settings" ? (
        <SettingsPage
          desktopUpdate={shell.state.desktopUpdate}
          diagnostics={settings.state.runtimeDiagnostics}
          diagnosticsFailure={settings.state.runtimeDiagnosticsFailure}
          dataHealth={settings.state.dataHealth}
          failure={settings.state.settingsFailure}
          onClose={closeSettings}
          onCheckDesktopUpdate={shell.actions.checkDesktopUpdate}
          onReadDesktopUpdatePreferences={shell.actions.readDesktopUpdatePreferences}
          onSaveDesktopUpdatePreferences={shell.actions.saveDesktopUpdatePreferences}
          onRefreshDataHealth={settings.actions.refreshDataHealth}
          onReadLocalProfiles={settings.actions.readLocalProfiles}
          onSelectLocalProfile={settings.actions.selectLocalProfile}
          onRefreshDiagnostics={settings.actions.refreshRuntimeDiagnostics}
          onSave={settings.actions.save}
          refreshingDataHealth={settings.state.refreshingDataHealth}
          refreshingDiagnostics={settings.state.refreshingRuntimeDiagnostics}
          saving={settings.state.savingSettings}
          settings={settings.state.settings}
        />
      ) : null}
    </>
  );
}

function pptProCapabilityReason(
  capability: PptProBinding["state"]["capability"],
): string | undefined {
  if (capability?.available) return undefined;
  switch (capability?.reason) {
    case "accountRequired":
      return "请先配置 DeepSeek API Key，再使用 PPT Pro。";
    case "modelUnavailable":
      return "PPT Pro 所需的 DeepSeek 模型当前不可用，请检查 DeepSeek API Key 后重试。";
    case "skillUnavailable":
      return "PPT Pro 内置技能尚未就绪，请检查本地内置技能目录后重启应用。";
    case "templateStoreUnavailable":
      return "PPT Pro 模板存储暂不可用，请重启桌面应用后重试。";
    default:
      return capability ? "PPT Pro 当前不可用，请稍后重试。" : undefined;
  }
}
