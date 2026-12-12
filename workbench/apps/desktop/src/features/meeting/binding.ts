import { useMemo } from "react";
import { useStore } from "zustand";

import type {
  MeetingAddSourcesRequest,
  MeetingDetailResource,
  MeetingEditRequest,
  MeetingGenerateRequest,
  MeetingImportRequest,
  MeetingLiveStartRequest,
  MeetingSourcesRequest,
} from "../../local-backend/meeting";
import type { MeetingController, MeetingState } from "../../state/meeting";
import type { WorkbenchStore } from "../../state/workbench-store";

export interface MeetingFeatureActions {
  loadArchived?(): Promise<void>;
  visit(): Promise<void>;
  select(meetingId: string): Promise<void>;
  clearSelection(): void;
  setQuery(query: string): Promise<void>;
  setTrash(trash: boolean): Promise<void>;
  import(request: MeetingImportRequest): Promise<MeetingDetailResource>;
  confirmSources(
    meetingId: string,
    request: MeetingSourcesRequest,
  ): Promise<MeetingDetailResource>;
  addSources(
    meetingId: string,
    request: MeetingAddSourcesRequest,
  ): Promise<MeetingDetailResource>;
  removeSource(meetingId: string, sourceId: string): Promise<MeetingDetailResource>;
  rename(meetingId: string, title: string): Promise<MeetingDetailResource>;
  startLive(request: MeetingLiveStartRequest): Promise<MeetingDetailResource>;
  pauseLive(meetingId: string): Promise<MeetingDetailResource>;
  resumeLive(meetingId: string): Promise<MeetingDetailResource>;
  stopLive(meetingId: string): Promise<MeetingDetailResource>;
  retryLiveSave(meetingId: string): Promise<MeetingDetailResource>;
  generate(
    meetingId: string,
    request: MeetingGenerateRequest,
  ): Promise<MeetingDetailResource>;
  continueJob(meetingId: string, jobId: string): Promise<MeetingDetailResource>;
  stopJob(meetingId: string, jobId: string): Promise<MeetingDetailResource>;
  replyJob(
    meetingId: string,
    jobId: string,
    response: string,
  ): Promise<MeetingDetailResource>;
  abandonJob(meetingId: string, jobId: string): Promise<MeetingDetailResource>;
  editMinutes(
    meetingId: string,
    versionId: string,
    request: MeetingEditRequest,
  ): Promise<MeetingDetailResource>;
  trash(meetingId: string): Promise<MeetingDetailResource>;
  restore(meetingId: string): Promise<MeetingDetailResource>;
  permanentlyDelete(meetingId: string): Promise<MeetingDetailResource>;
}

export interface MeetingFeatureBinding {
  state: MeetingState;
  actions: MeetingFeatureActions;
}

export function useMeetingBinding(
  store: WorkbenchStore,
  commands: MeetingController,
): MeetingFeatureBinding {
  const state = useStore(store, (current) => current.meeting);
  return useMemo(() => ({ state, actions: commands }), [commands, state]);
}
