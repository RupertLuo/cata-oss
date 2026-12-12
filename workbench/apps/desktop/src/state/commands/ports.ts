// Boundary: narrow structural command capabilities consumed by renderer Features.

import type { WorkbenchCommands } from "./WorkbenchCommands";

export type AccountCommandPort = Pick<
  WorkbenchCommands,
  | "logout"
  | "loginV2"
  | "passwordResetComplete"
  | "passwordResetStart"
  | "registerStart"
  | "registerVerify"
>;

export type AutomationCommandPort = Pick<
  WorkbenchCommands,
  | "cancelAutomation"
  | "createAutomation"
  | "deleteAutomation"
  | "loadAutomationRuns"
  | "loadMoreAutomations"
  | "loadMoreAutomationRuns"
  | "pauseAutomation"
  | "refreshAutomations"
  | "resumeAutomation"
  | "runAutomation"
  | "updateAutomation"
>;

export type ConversationCommandPort = Partial<
  Pick<
    WorkbenchCommands,
    | "readTaskDataSources"
    | "writeTaskDataSources"
    | "listPptProTemplates"
    | "readPptProTemplatePreview"
    | "importPptProTemplate"
    | "recompilePptProTemplate"
  >
> &
  Pick<
    WorkbenchCommands,
    | "compactThread"
    | "deleteThread"
    | "dismissConversationFailure"
    | "dismissDiscardedGuidance"
    | "forkThread"
    | "guideTurn"
    | "interruptTurn"
    | "listArtifacts"
    | "loadOlderThreadHistory"
    | "movePlacement"
    | "openThread"
    | "prewarmCapabilities"
    | "resendDiscardedGuidance"
    | "readArtifactContent"
    | "rerunFromMessage"
    | "respondToInteraction"
    | "selectDefaultModel"
    | "selectModel"
    | "selectThread"
    | "setDraftPlacement"
    | "startThread"
    | "startTurn"
    | "steerTurn"
    | "updateThreadModel"
    | "updateThreadReasoningEffort"
  >;

export type IntegrationCommandPort = Pick<
  WorkbenchCommands,
  | "installPlugin"
  | "reloadMcpServers"
  | "removeMcpServer"
  | "setSkillEnabled"
  | "startMcpOauth"
  | "uninstallPlugin"
  | "updateThreadPluginGrants"
  | "updateThreadSkillDefaults"
  | "upsertMcpServer"
>;

export type PptProCommandPort = Pick<
  WorkbenchCommands,
  | "importPptProTemplate"
  | "listPptProTemplates"
  | "readPptProTemplatePreview"
  | "openThread"
  | "readPptProCapability"
  | "recompilePptProTemplate"
  | "renamePptProTemplate"
  | "removePptProTemplate"
  | "selectThread"
  | "startPptProConversation"
>;

export type SettingsCommandPort = Pick<
  WorkbenchCommands,
  | "deleteCredential"
  | "hydrate"
  | "refreshCatalog"
  | "refreshDataHealth"
  | "readLocalProfiles"
  | "selectLocalProfile"
  | "refreshRuntimeDiagnostics"
  | "revalidateCredential"
  | "storeCredential"
  | "updateSettings"
>;

export type ShellCommandPort = Pick<
  WorkbenchCommands,
  | "abortMeetingTranscription"
  | "dismissLegacyHistoryNotice"
  | "logout"
  | "refreshAccountUsage"
  | "readMeetingTranscription"
>;

export type WorkspaceCommandPort = Pick<
  WorkbenchCommands,
  | "archiveGroup"
  | "archiveProjectThreads"
  | "archiveThread"
  | "createGroup"
  | "hydrateArchivedThreads"
  | "loadProjectFiles"
  | "loadFiles"
  | "refreshFiles"
  | "requestFileRefresh"
  | "movePlacement"
  | "openProject"
  | "refreshProjectFileInvalidations"
  | "refreshFileInvalidations"
  | "relinkProject"
  | "removeProject"
  | "renameGroup"
  | "renameProject"
  | "renameThread"
  | "rollbackLastTurn"
  | "searchProjectFiles"
  | "searchFiles"
  | "setDraftPlacement"
  | "setThreadPinned"
  | "unarchiveThread"
>;
