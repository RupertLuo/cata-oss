// Boundary: Meeting product shell; preserves local tab state and delegates domain authority.

import { useEffect, useRef, useState, type ReactNode } from "react";

import type {
  InteractionResponse,
  MeetingTranscriptionResource,
  PendingInteraction,
  ReasoningEffort,
  ThreadResource,
} from "../../local-backend/contracts";
import type { ReadyModelSelection } from "../../state/workbench-store";
import type { MeetingSummaryResource } from "../../local-backend/meeting";
import { idleMeetingTranscription } from "../../state/meeting-transcription";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import type { MeetingFeatureBinding } from "./binding";
import { MEETING_TAB_IDS, MeetingTabs, type MeetingTab } from "./MeetingTabs";
import { LiveMeetingPage } from "./live/LiveMeetingPage";
import { MeetingMinutesPage } from "./minutes/MeetingMinutesPage";
import "./meeting.css";
import { recordFailureHandler } from "../../platform/error-diagnostics";
import {
  desktopModelPreparationStatus,
  watchDesktopModelPreparation,
  type DesktopModelPreparationState,
} from "../../platform/desktop-models";

export interface MeetingFeatureProps {
  active?: boolean;
  binding: MeetingFeatureBinding;
  interactions: PendingInteraction[];
  meetingTranscription?: MeetingTranscriptionResource;
  models: ReadyModelSelection[];
  threads: Record<string, ThreadResource>;
  selectedModelId: string | null;
  onCancelLiveStart?(): Promise<unknown> | unknown;
  onModelChange(
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | unknown;
  onOpenProviderSettings(): void;
  onRespond(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void>;
  showReasoning: boolean;
  onBack?: () => void;
  titlebarLeading?: ReactNode;
}

export function MeetingFeature({
  active = true,
  binding,
  interactions,
  meetingTranscription = idleMeetingTranscription(),
  models,
  threads,
  selectedModelId,
  onCancelLiveStart = () => undefined,
  onModelChange,
  onOpenProviderSettings,
  onRespond,
  showReasoning,
  onBack,
  titlebarLeading,
}: MeetingFeatureProps) {
  const [activeTab, setActiveTab] = useState<MeetingTab>("live");
  const [modelPreparation, setModelPreparation] = useState<DesktopModelPreparationState>({
    state: "ready",
  });
  const visited = useRef(false);
  const activeLiveRef = useRef<MeetingSummaryResource | null>(null);
  useEffect(() => {
    if (!active || visited.current) return;
    visited.current = true;
    void binding.actions.visit().catch(recordFailureHandler("meeting.visit"));
  }, [active, binding.actions]);
  const recovering = binding.state.readFailure?.code === "meeting_recovering";
  useEffect(() => {
    if (!active || !recovering) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      await binding.actions.visit().catch(recordFailureHandler("meeting.recovery-refresh"));
      if (!cancelled) timer = setTimeout(() => void refresh(), 3_000);
    };
    timer = setTimeout(() => void refresh(), 3_000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [active, recovering, binding.actions]);
  useEffect(() => {
    let active = true;
    let receivedEvent = false;
    const unwatch = watchDesktopModelPreparation((state) => {
      receivedEvent = true;
      if (active) setModelPreparation(state);
    });
    void desktopModelPreparationStatus()
      .then((state) => {
        if (active && !receivedEvent) setModelPreparation(state);
      })
      .catch(recordFailureHandler("desktop-models.status"));
    return () => {
      active = false;
      unwatch();
    };
  }, []);
  const activeLiveSummary = binding.state.list.find((meeting) => (
    meeting.kind !== "imported"
    && meeting.workflow.blocksNewLive
  ));
  if (activeLiveSummary) activeLiveRef.current = activeLiveSummary;
  else if (meetingTranscription.state === "idle") activeLiveRef.current = null;
  const selectedMeeting = binding.state.selected;
  const selectedLive = selectedMeeting
    && selectedMeeting.kind !== "imported"
    && selectedMeeting.workflow.blocksNewLive
    ? selectedMeeting
    : null;
  const currentLive = activeLiveSummary
    ?? selectedLive
    ?? (meetingTranscription.state !== "idle" ? activeLiveRef.current : null);
  const activeMeetingId = currentLive?.meetingId
    ?? null;
  const activeMeetingTitle = currentLive?.title
    ?? null;
  const activeMeetingSessionId = selectedMeeting?.meetingId === activeMeetingId
    ? selectedMeeting?.live?.sessionId ?? null
    : null;
  const allowedActions = currentLive?.workflow.allowedActions ?? [];
  const blocksNewLive = binding.state.list.some(
    (meeting) => meeting.workflow.blocksNewLive,
  ) || Boolean(binding.state.selected?.workflow.blocksNewLive);

  return (
    <MeetingTabs
      activeTab={activeTab}
      onBack={onBack}
      onTabChange={setActiveTab}
      titlebarLeading={titlebarLeading}
    >
      <CatalystTabs.Panel
        aria-labelledby={MEETING_TAB_IDS.live.tab}
        className="meeting-tabpanel"
        id={MEETING_TAB_IDS.live.panel}
        keepMounted
        value="live"
      >
        {activeTab === "live" && binding.state.readFailure ? (
          <ErrorNotice compact context="会议数据载入失败" failure={binding.state.readFailure} />
        ) : null}
        <LiveMeetingPage
          allowedActions={allowedActions}
          blocksNewLive={blocksNewLive}
          meetingId={activeMeetingId}
          meetingSessionId={activeMeetingSessionId}
          meetingKind={currentLive?.kind ?? null}
          meetingTitle={activeMeetingTitle}
          modelPreparation={modelPreparation}
          mutation={binding.state.mutation}
          onCancelStart={onCancelLiveStart}
          onPause={() => activeMeetingId
            ? binding.actions.pauseLive(activeMeetingId)
            : Promise.resolve()}
          onResume={() => activeMeetingId
            ? binding.actions.resumeLive(activeMeetingId)
            : Promise.resolve()}
          onStart={(request) => binding.actions.startLive(request)}
          onStop={() => activeMeetingId
            ? binding.actions.stopLive(activeMeetingId)
            : Promise.resolve()}
          resource={meetingTranscription}
          workflowStatus={currentLive?.workflow.primary ?? null}
        />
      </CatalystTabs.Panel>
      <CatalystTabs.Panel
        aria-labelledby={MEETING_TAB_IDS.minutes.tab}
        className="meeting-tabpanel"
        id={MEETING_TAB_IDS.minutes.panel}
        keepMounted
        value="minutes"
      >
        <MeetingMinutesPage
          active={active && activeTab === "minutes"}
          binding={binding}
          interactions={interactions}
          meetingTranscription={meetingTranscription}
          models={models}
          onModelChange={onModelChange}
          onGoToLive={() => setActiveTab("live")}
          onOpenProviderSettings={onOpenProviderSettings}
          onRespond={onRespond}
          selectedModelId={selectedModelId}
          showReasoning={showReasoning}
          threads={threads}
        />
      </CatalystTabs.Panel>
    </MeetingTabs>
  );
}

export type { MeetingFeatureBinding } from "./binding";
