// Boundary: Workbench Renderer composition root; subscribes once and assembles feature bindings.

import { useMemo } from "react";
import { useStore } from "zustand";
import { accountAuthorityIdentity } from "../local-backend/contracts";
import { UserInputDraftProvider } from "../features/conversation/user-input-drafts";

import { AccountGate } from "../features/account/AccountGate";
import { useAccountBinding } from "../features/account/binding";
import { useAutomationsBinding } from "../features/automations/binding";
import { useConversationBinding } from "../features/conversation/binding";
import { useIntegrationsBinding } from "../features/integrations/binding";
import { useMeetingBinding } from "../features/meeting/binding";
import { usePptProBinding } from "../features/ppt-pro/binding";
import { useResearchRepositoryBinding } from "../features/research-repository/binding";
import { useSelectedChannelBinding } from "../state/selected-channel/binding";
import type { SelectedChannelConversationBinding } from "../state/selected-channel/home/binding";
import { useSettingsBinding } from "../features/settings/binding";
import { WorkbenchShell } from "../features/shell/WorkbenchShell";
import { useShellBinding } from "../features/shell/binding";
import { useTransferStationBinding } from "../features/transfer-station";
import type { MeetingFeatureProps } from "../features/meeting/MeetingFeature";
import type { ResearchRepositoryFeatureProps } from "../features/research-repository/ResearchRepositoryFeature";
import type { SelectedChannelFeatureProps } from "../features/selected-channel/SelectedChannelFeature";
import type { ProductFeatureLoader } from "../features/shell/ProductFeatureBoundary";
import { useWorkspaceBinding } from "../features/workspace/binding";
import type { ServiceRecoveryState } from "../platform/desktop-bootstrap";
import type { WorkbenchSession } from "./session/connect-local-backend";

export const loadSelectedChannelFeature = async () => ({
  default: (await import("../features/selected-channel/SelectedChannelFeature"))
    .SelectedChannelFeature,
});

export const loadResearchRepositoryFeature = async () => ({
  default: (
    await import("../features/research-repository/ResearchRepositoryFeature")
  ).ResearchRepositoryFeature,
});

export const loadMeetingFeature = async () => ({
  default: (await import("../features/meeting/MeetingFeature")).MeetingFeature,
});

export interface ConnectedAppProps {
  loadMeeting?: ProductFeatureLoader<MeetingFeatureProps>;
  loadResearchRepository?: ProductFeatureLoader<ResearchRepositoryFeatureProps>;
  loadSelectedChannel?: ProductFeatureLoader<SelectedChannelFeatureProps>;
  onAccountEpochChange: <T>(operation: () => Promise<T>) => Promise<void>;
  session: WorkbenchSession;
  onRecover?: () => Promise<void>;
  recovery?: ServiceRecoveryState;
}

export function ConnectedApp({
  loadMeeting = loadMeetingFeature,
  loadResearchRepository = loadResearchRepositoryFeature,
  loadSelectedChannel = loadSelectedChannelFeature,
  onAccountEpochChange,
  onRecover,
  recovery,
  session,
}: ConnectedAppProps) {
  const inputDraftScope = useStore(session.store, (state) =>
    JSON.stringify([
      accountAuthorityIdentity(state.account),
      state.serviceInstanceId,
    ]),
  );
  const account = useAccountBinding(
    session.store,
    session.commands,
    onAccountEpochChange,
  );
  const shell = useShellBinding(
    session.store,
    session.commands,
    onAccountEpochChange,
  );
  const conversation = useConversationBinding(session.store, session.commands);
  const workspace = useWorkspaceBinding(
    session.store,
    session.commands,
    conversation.state.draft,
  );
  const settings = useSettingsBinding(session.store, session.commands);
  const automations = useAutomationsBinding(session.store, session.commands);
  const integrations = useIntegrationsBinding(
    session.store,
    session.commands,
    conversation.state.draft,
  );
  const pptPro = usePptProBinding(
    session.store,
    session.commands,
    conversation.actions.selectThread,
  );
  const selectedChannel = undefined;
  const selectedChannelConversation = undefined;
  const researchRepository = undefined;
  const meeting = useMeetingBinding(session.store, session.commands.meeting);
  const transferStation = useTransferStationBinding(
    session.store,
    session.commands.transferStation,
  );

  // Open-source local edition: no cloud login or invitation gate.
  void account;
  void AccountGate;
  void useMemo;
  void useSelectedChannelBinding;
  void useResearchRepositoryBinding;
  void loadSelectedChannel;
  void loadResearchRepository;
  return (
    <UserInputDraftProvider
      scopeKey={inputDraftScope}
      requests={Object.values(conversation.state.interactions)}
    >
      <WorkbenchShell
        onRecover={onRecover}
        recovery={recovery}
        automations={automations}
        conversation={conversation}
        draftThread={conversation.state.draft}
        integrations={integrations}
        loadMeetingFeature={loadMeeting}
        loadResearchRepositoryFeature={loadResearchRepository}
        loadSelectedChannelFeature={loadSelectedChannel}
        meeting={meeting}
        pptPro={pptPro}
        researchRepository={researchRepository}
        selectedChannel={selectedChannel}
        selectedChannelConversation={selectedChannelConversation}
        settings={settings}
        shell={shell}
        transferStation={transferStation}
        todos={session.commands}
        workspace={workspace}
      />
    </UserInputDraftProvider>
  );
}
