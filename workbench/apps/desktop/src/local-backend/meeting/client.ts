import {
  decodeMeetingDetailResource,
  decodeMeetingLiveTranscriptPageResource,
  decodeMeetingListResource,
  MeetingContractError,
  type MeetingDetailResource,
  type MeetingAddSourcesRequest,
  type MeetingEditRequest,
  type MeetingGenerateRequest,
  type MeetingImportRequest,
  type MeetingListResource,
  type MeetingLiveTranscriptPageResource,
  type MeetingLiveStartRequest,
  type MeetingRenameRequest,
  type MeetingSourcesRequest,
} from "./contracts";

export interface MeetingClient {
  list(query: string, trash: boolean, signal?: AbortSignal): Promise<MeetingListResource>;
  detail(meetingId: string, signal?: AbortSignal): Promise<MeetingDetailResource>;
  liveTranscript(
    meetingId: string,
    cursor?: string | null,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<MeetingLiveTranscriptPageResource>;
  import(request: MeetingImportRequest, requestId: string): Promise<MeetingDetailResource>;
  confirmSources(
    meetingId: string,
    request: MeetingSourcesRequest,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  addSources(
    meetingId: string,
    request: MeetingAddSourcesRequest,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  removeSource(
    meetingId: string,
    sourceId: string,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  rename(
    meetingId: string,
    request: MeetingRenameRequest,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  startLive(
    request: MeetingLiveStartRequest,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  pauseLive(meetingId: string, requestId: string): Promise<MeetingDetailResource>;
  resumeLive(meetingId: string, requestId: string): Promise<MeetingDetailResource>;
  stopLive(meetingId: string, requestId: string): Promise<MeetingDetailResource>;
  retryLiveSave(meetingId: string, requestId: string): Promise<MeetingDetailResource>;
  generate(
    meetingId: string,
    request: MeetingGenerateRequest,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  continueJob(
    meetingId: string,
    jobId: string,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  stopJob(
    meetingId: string,
    jobId: string,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  replyJob(
    meetingId: string,
    jobId: string,
    response: string,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  abandonJob(
    meetingId: string,
    jobId: string,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  editMinutes(
    meetingId: string,
    versionId: string,
    request: MeetingEditRequest,
    requestId: string,
  ): Promise<MeetingDetailResource>;
  trash(meetingId: string, requestId: string): Promise<MeetingDetailResource>;
  restore(meetingId: string, requestId: string): Promise<MeetingDetailResource>;
  permanentlyDelete(meetingId: string, requestId: string): Promise<MeetingDetailResource>;
}

interface MeetingTransport {
  request<T>(path: string, decode: (value: unknown) => T, signal?: AbortSignal): Promise<T>;
  mutation<T>(
    path: string,
    method: "POST" | "PUT" | "DELETE",
    requestId: string,
    body: unknown | undefined,
    decode: (value: unknown) => T,
  ): Promise<T>;
  segment(value: string): string;
  contractError(): Error;
}

const BASE = "/v1/meetings";

export function createMeetingClient(transport: MeetingTransport): MeetingClient {
  const decode = <T>(decoder: (value: unknown) => T) => (value: unknown): T => {
    try {
      return decoder(value);
    } catch (error) {
      if (error instanceof MeetingContractError) throw transport.contractError();
      throw error;
    }
  };
  const decodeDetail = decode(decodeMeetingDetailResource);
  const meetingPath = (meetingId: string) => `${BASE}/${transport.segment(meetingId)}`;
  const emptyMutation = (
    path: string,
    requestId: string,
    method: "POST" | "DELETE" = "POST",
  ) => transport.mutation(path, method, requestId, undefined, decodeDetail);

  return {
    list: (query, trash, signal) => {
      const params = new URLSearchParams({ query, trash: String(trash) });
      return transport.request(
        `${BASE}?${params}`,
        decode(decodeMeetingListResource),
        signal,
      );
    },
    detail: (meetingId, signal) => transport.request(
      meetingPath(meetingId),
      decodeDetail,
      signal,
    ),
    liveTranscript: (meetingId, cursor = null, limit = 100, signal) => {
      const params = new URLSearchParams({ limit: String(limit) });
      if (cursor !== null) params.set("cursor", cursor);
      return transport.request(
        `${meetingPath(meetingId)}/live-transcript?${params}`,
        decode(decodeMeetingLiveTranscriptPageResource),
        signal,
      );
    },
    import: (request, requestId) => transport.mutation(
      `${BASE}/import`,
      "POST",
      requestId,
      request,
      decodeDetail,
    ),
    confirmSources: (meetingId, request, requestId) => transport.mutation(
      `${meetingPath(meetingId)}/sources`,
      "PUT",
      requestId,
      request,
      decodeDetail,
    ),
    addSources: (meetingId, request, requestId) => transport.mutation(
      `${meetingPath(meetingId)}/sources`,
      "POST",
      requestId,
      request,
      decodeDetail,
    ),
    removeSource: (meetingId, sourceId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/sources/${transport.segment(sourceId)}`,
      requestId,
      "DELETE",
    ),
    rename: (meetingId, request, requestId) => transport.mutation(
      `${meetingPath(meetingId)}/rename`,
      "POST",
      requestId,
      request,
      decodeDetail,
    ),
    startLive: (request, requestId) => transport.mutation(
      `${BASE}/live/start`,
      "POST",
      requestId,
      request,
      decodeDetail,
    ),
    pauseLive: (meetingId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/live/pause`,
      requestId,
    ),
    resumeLive: (meetingId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/live/resume`,
      requestId,
    ),
    stopLive: (meetingId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/live/stop`,
      requestId,
    ),
    retryLiveSave: (meetingId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/live/retry-save`,
      requestId,
    ),
    generate: (meetingId, request, requestId) => transport.mutation(
      `${meetingPath(meetingId)}/generate`,
      "POST",
      requestId,
      request,
      decodeDetail,
    ),
    continueJob: (meetingId, jobId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/jobs/${transport.segment(jobId)}/continue`,
      requestId,
    ),
    stopJob: (meetingId, jobId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/jobs/${transport.segment(jobId)}/stop`,
      requestId,
    ),
    replyJob: (meetingId, jobId, response, requestId) => transport.mutation(
      `${meetingPath(meetingId)}/jobs/${transport.segment(jobId)}/reply`,
      "POST",
      requestId,
      { response },
      decodeDetail,
    ),
    abandonJob: (meetingId, jobId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/jobs/${transport.segment(jobId)}/abandon`,
      requestId,
    ),
    editMinutes: (meetingId, versionId, request, requestId) => transport.mutation(
      `${meetingPath(meetingId)}/minutes/${transport.segment(versionId)}/edit`,
      "POST",
      requestId,
      request,
      decodeDetail,
    ),
    trash: (meetingId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/trash`,
      requestId,
    ),
    restore: (meetingId, requestId) => emptyMutation(
      `${meetingPath(meetingId)}/restore`,
      requestId,
    ),
    permanentlyDelete: (meetingId, requestId) => emptyMutation(
      meetingPath(meetingId),
      requestId,
      "DELETE",
    ),
  };
}
