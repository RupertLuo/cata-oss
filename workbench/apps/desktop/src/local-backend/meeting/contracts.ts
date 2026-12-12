import type { ReasoningEffort } from "../contracts";
import { decodeFailureSnapshot, type FailureSnapshot } from "../app-failure";

export type MeetingKind = "imported" | "offlineLive" | "onlineLive";
export type MeetingLifecycle = "active" | "interrupted" | "ended" | "trashed";
export type MeetingSourceRole =
  | "segmentMaterial"
  | "supplement"
  | "liveDraftTranscript";
export type MeetingAssignableSourceRole = Exclude<
  MeetingSourceRole,
  "liveDraftTranscript"
>;
export type MeetingSourceMediaType = "audio" | "transcript" | "document";
export type MinuteKind = "detailed" | "brief" | "redacted";
export type MeetingJobKind = "initialMinutes" | "aiEdit";
export type MeetingJobStage = "highQualityTranscript" | "minutes";
export type MeetingJobState =
  | "running"
  | "waitingForUser"
  | "stopped"
  | "interrupted"
  | "failed"
  | "completed";
export type MeetingFileKind = "recording" | "transcript" | "minutes";
export type MeetingLiveState =
  | "starting"
  | "recording"
  | "paused"
  | "finalizing"
  | "interrupted"
  | "completed";
export type MeetingDraftTranscriptState =
  | "pending"
  | "running"
  | "completed"
  | "failed";
export type MeetingPrimaryStatus =
  | "recordingStarting"
  | "recording"
  | "recordingPaused"
  | "recordingInterrupted"
  | "saving"
  | "saveFailed"
  | "generatingTranscript"
  | "generatingMinutes"
  | "needsUser"
  | "generationStopped"
  | "generationFailed"
  | "needsSourceConfirmation"
  | "readyToGenerate"
  | "generated"
  | "trashed";
export type MeetingAllowedAction =
  | "rename"
  | "pauseLive"
  | "resumeLive"
  | "stopLive"
  | "retryLiveSave"
  | "confirmSources"
  | "editSources"
  | "generateMinutes"
  | "stopJob"
  | "continueJob"
  | "replyJob"
  | "abandonJob"
  | "editMinutes"
  | "trash"
  | "restore"
  | "delete";

export interface MeetingWorkflowResource {
  primary: MeetingPrimaryStatus;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
  allowedActions: MeetingAllowedAction[];
  blocksNewLive: boolean;
}

export interface MeetingJobProjectionResource {
  jobId: string;
  stage: MeetingJobStage;
  state: MeetingJobState;
}

export interface MeetingSummaryResource {
  meetingId: string;
  title: string;
  kind: MeetingKind;
  lifecycle: MeetingLifecycle;
  createdAtMs: number;
  updatedAtMs: number;
  endedAtMs: number | null;
  sourceCount: number;
  recordingCount: number;
  activeJob: MeetingJobProjectionResource | null;
  workflow: MeetingWorkflowResource;
}

export interface MeetingListResource {
  data: MeetingSummaryResource[];
}

export interface MeetingLiveTranscriptSegmentResource {
  sequence: number;
  startMs: number;
  endMs: number;
  speaker: string | null;
  text: string;
}

export interface MeetingLiveTranscriptPageResource {
  sessionId: string;
  state: MeetingDraftTranscriptState;
  data: MeetingLiveTranscriptSegmentResource[];
  nextCursor: string | null;
}

export interface MeetingSourceResource {
  sourceId: string;
  segmentId: string | null;
  role: MeetingSourceRole;
  mediaType: MeetingSourceMediaType;
  originalName: string;
  byteSize: number;
  sortOrder: number;
}

export interface MeetingSegmentResource {
  segmentId: string;
  sortOrder: number;
  sourceIds: string[];
}

export interface MeetingFileResource {
  fileId: string;
  kind: MeetingFileKind;
  name: string;
  mimeType: string;
  byteSize: number;
  createdAtMs: number;
  previewPath: string | null;
  exportPath: string | null;
}

export interface MinuteVersionResource extends MeetingFileResource {
  versionId: string;
  minuteKind: MinuteKind;
  modifiedAtMs: number;
  parentVersionId: string | null;
}

export interface MeetingJobResource {
  jobId: string;
  kind: MeetingJobKind;
  stage: MeetingJobStage;
  state: MeetingJobState;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  threadId: string | null;
  turnIds: string[];
  createdAtMs: number;
  updatedAtMs: number;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
}

export interface MeetingLiveStatusResource {
  sessionId: string;
  state: MeetingLiveState;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
  retryable: boolean;
  draftTranscriptState: MeetingDraftTranscriptState;
  draftTranscriptError: string | null;
}

export interface MeetingDetailResource {
  meetingId: string;
  title: string;
  kind: MeetingKind;
  lifecycle: MeetingLifecycle;
  createdAtMs: number;
  updatedAtMs: number;
  sourcesConfirmed: boolean;
  sourcesFrozen: boolean;
  sources: MeetingSourceResource[];
  segments: MeetingSegmentResource[];
  transcript: MeetingFileResource | null;
  recordings: MeetingFileResource[];
  minuteVersions: MinuteVersionResource[];
  activeJob: MeetingJobResource | null;
  live: MeetingLiveStatusResource | null;
  workflow: MeetingWorkflowResource;
}

export interface MeetingImportSourceRequest {
  path: string;
  originalName?: string;
}

export interface MeetingImportRequest {
  title?: string;
  sources: MeetingImportSourceRequest[];
}

export interface MeetingRenameRequest {
  title: string;
}

export interface MeetingAddSourcesRequest {
  sources: MeetingImportSourceRequest[];
}

export interface MeetingSourceAssignmentRequest {
  sourceId: string;
  segmentId: string | null;
  role: MeetingAssignableSourceRole;
  mediaType: MeetingSourceMediaType;
  sortOrder: number;
}

export interface MeetingSourcesRequest {
  sources: MeetingSourceAssignmentRequest[];
}

export interface MeetingLiveStartRequest {
  kind: Exclude<MeetingKind, "imported">;
  title?: string;
}

export interface MeetingGenerateRequest {
  outputs: MinuteKind[];
  prompt: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
}

export interface MeetingEditRequest {
  prompt: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
}

const MEETING_KINDS = ["imported", "offlineLive", "onlineLive"] as const;
const MEETING_LIFECYCLES = ["active", "interrupted", "ended", "trashed"] as const;
const SOURCE_ROLES = [
  "segmentMaterial",
  "supplement",
  "liveDraftTranscript",
] as const;
const SOURCE_MEDIA_TYPES = ["audio", "transcript", "document"] as const;
const MINUTE_KINDS = ["detailed", "brief", "redacted"] as const;
const JOB_KINDS = ["initialMinutes", "aiEdit"] as const;
const JOB_STAGES = ["highQualityTranscript", "minutes"] as const;
const JOB_STATES = [
  "running",
  "waitingForUser",
  "stopped",
  "interrupted",
  "failed",
  "completed",
] as const;
const FILE_KINDS = ["recording", "transcript", "minutes"] as const;
const LIVE_STATES = [
  "starting",
  "recording",
  "paused",
  "finalizing",
  "interrupted",
  "completed",
] as const;
const DRAFT_TRANSCRIPT_STATES = [
  "pending",
  "running",
  "completed",
  "failed",
] as const;
const MEETING_PRIMARY_STATUSES = [
  "recordingStarting",
  "recording",
  "recordingPaused",
  "recordingInterrupted",
  "saving",
  "saveFailed",
  "generatingTranscript",
  "generatingMinutes",
  "needsUser",
  "generationStopped",
  "generationFailed",
  "needsSourceConfirmation",
  "readyToGenerate",
  "generated",
  "trashed",
] as const;
const MEETING_ALLOWED_ACTIONS = [
  "rename",
  "pauseLive",
  "resumeLive",
  "stopLive",
  "retryLiveSave",
  "confirmSources",
  "editSources",
  "generateMinutes",
  "stopJob",
  "continueJob",
  "replyJob",
  "abandonJob",
  "editMinutes",
  "trash",
  "restore",
  "delete",
] as const;
const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export function decodeMeetingListResource(value: unknown): MeetingListResource {
  const resource = exactRecord(value, ["data"]);
  return {
    data: array(resource.data, 1_000).map(decodeMeetingSummaryResource),
  };
}

export function decodeMeetingLiveTranscriptPageResource(
  value: unknown,
): MeetingLiveTranscriptPageResource {
  const resource = exactRecord(value, ["sessionId", "state", "data", "nextCursor"]);
  return {
    sessionId: string(resource.sessionId, 128, false),
    state: enumValue(resource.state, DRAFT_TRANSCRIPT_STATES),
    data: array(resource.data, 200).map((value) => {
      const segment = exactRecord(value, [
        "sequence",
        "startMs",
        "endMs",
        "speaker",
        "text",
      ]);
      const startMs = integer(segment.startMs);
      const endMs = integer(segment.endMs);
      if (startMs < 0 || endMs < startMs) throw new MeetingContractError();
      return {
        sequence: integer(segment.sequence),
        startMs,
        endMs,
        speaker: nullableString(segment.speaker, 128),
        text: string(segment.text, 1024 * 1024, false),
      };
    }),
    nextCursor: nullableString(resource.nextCursor, 4_096),
  };
}

export function decodeMeetingSummaryResource(value: unknown): MeetingSummaryResource {
  const resource = exactRecord(value, [
    "meetingId",
    "title",
    "kind",
    "lifecycle",
    "createdAtMs",
    "updatedAtMs",
    "endedAtMs",
    "sourceCount",
    "recordingCount",
    "activeJob",
    "workflow",
  ]);
  return {
    meetingId: string(resource.meetingId, 128, false),
    title: string(resource.title, 256, false),
    kind: enumValue(resource.kind, MEETING_KINDS),
    lifecycle: enumValue(resource.lifecycle, MEETING_LIFECYCLES),
    createdAtMs: integer(resource.createdAtMs),
    updatedAtMs: integer(resource.updatedAtMs),
    endedAtMs: nullableInteger(resource.endedAtMs),
    sourceCount: integer(resource.sourceCount),
    recordingCount: integer(resource.recordingCount),
    activeJob: nullable(resource.activeJob, decodeMeetingJobProjectionResource),
    workflow: decodeMeetingWorkflowResource(resource.workflow, integer(resource.updatedAtMs)),
  };
}

export function decodeMeetingDetailResource(value: unknown): MeetingDetailResource {
  const resource = exactRecord(value, [
    "meetingId",
    "title",
    "kind",
    "lifecycle",
    "createdAtMs",
    "updatedAtMs",
    "sourcesConfirmed",
    "sourcesFrozen",
    "sources",
    "segments",
    "transcript",
    "recordings",
    "minuteVersions",
    "activeJob",
    "live",
    "workflow",
  ]);
  if (
    typeof resource.sourcesConfirmed !== "boolean"
    || typeof resource.sourcesFrozen !== "boolean"
  ) {
    throw new MeetingContractError();
  }
  const transcript = nullable(resource.transcript, decodeMeetingFileResource);
  const recordings = array(resource.recordings, 128).map(decodeMeetingFileResource);
  const minuteVersions = array(resource.minuteVersions, 1_000)
    .map(decodeMinuteVersionResource);
  if (
    (transcript !== null && transcript.kind !== "transcript")
    || recordings.some((file) => file.kind !== "recording")
    || minuteVersions.some((file) => file.kind !== "minutes")
  ) {
    throw new MeetingContractError();
  }
  return {
    meetingId: string(resource.meetingId, 128, false),
    title: string(resource.title, 256, false),
    kind: enumValue(resource.kind, MEETING_KINDS),
    lifecycle: enumValue(resource.lifecycle, MEETING_LIFECYCLES),
    createdAtMs: integer(resource.createdAtMs),
    updatedAtMs: integer(resource.updatedAtMs),
    sourcesConfirmed: resource.sourcesConfirmed,
    sourcesFrozen: resource.sourcesFrozen,
    sources: array(resource.sources, 128).map(decodeMeetingSourceResource),
    segments: array(resource.segments, 128).map(decodeMeetingSegmentResource),
    transcript,
    recordings,
    minuteVersions,
    activeJob: nullable(resource.activeJob, decodeMeetingJobResource),
    live: resource.live === null
      ? null
      : decodeMeetingLiveStatusResource(resource.live, integer(resource.updatedAtMs)),
    workflow: decodeMeetingWorkflowResource(resource.workflow, integer(resource.updatedAtMs)),
  };
}

function decodeMeetingWorkflowResource(
  value: unknown,
  fallbackOccurredAtMs: number,
): MeetingWorkflowResource {
  const includesFailure = isRecord(value) && Object.hasOwn(value, "failure");
  const resource = exactRecord(value, [
    "primary",
    "errorCode",
    ...(includesFailure ? ["failure"] : []),
    "allowedActions",
    "blocksNewLive",
  ]);
  if (typeof resource.blocksNewLive !== "boolean") {
    throw new MeetingContractError();
  }
  const allowedActions = array(resource.allowedActions, 16)
    .map((item) => enumValue(item, MEETING_ALLOWED_ACTIONS));
  if (new Set(allowedActions).size !== allowedActions.length) {
    throw new MeetingContractError();
  }
  const errorCode = nullableString(resource.errorCode, 128);
  const failure = decodeMeetingFailure(
    resource.failure,
    errorCode,
    fallbackOccurredAtMs,
  );
  return {
    primary: enumValue(resource.primary, MEETING_PRIMARY_STATUSES),
    errorCode,
    ...(includesFailure || failure !== null ? { failure } : {}),
    allowedActions,
    blocksNewLive: resource.blocksNewLive,
  };
}

function decodeMeetingLiveStatusResource(
  value: unknown,
  fallbackOccurredAtMs: number,
): MeetingLiveStatusResource {
  const includesFailure = isRecord(value) && Object.hasOwn(value, "failure");
  const resource = exactRecord(value, [
    "sessionId",
    "state",
    "errorCode",
    ...(includesFailure ? ["failure"] : []),
    "retryable",
    "draftTranscriptState",
    "draftTranscriptError",
  ]);
  if (typeof resource.retryable !== "boolean") throw new MeetingContractError();
  const errorCode = nullableString(resource.errorCode, 128);
  const failure = decodeMeetingFailure(
    resource.failure,
    errorCode,
    fallbackOccurredAtMs,
  );
  return {
    sessionId: string(resource.sessionId, 128, false),
    state: enumValue(resource.state, LIVE_STATES),
    errorCode,
    ...(includesFailure || failure !== null ? { failure } : {}),
    retryable: resource.retryable,
    draftTranscriptState: enumValue(
      resource.draftTranscriptState,
      DRAFT_TRANSCRIPT_STATES,
    ),
    draftTranscriptError: nullableString(resource.draftTranscriptError, 128),
  };
}

function decodeMeetingJobProjectionResource(value: unknown): MeetingJobProjectionResource {
  const resource = exactRecord(value, ["jobId", "stage", "state"]);
  return {
    jobId: string(resource.jobId, 128, false),
    stage: enumValue(resource.stage, JOB_STAGES),
    state: enumValue(resource.state, JOB_STATES),
  };
}

function decodeMeetingSourceResource(value: unknown): MeetingSourceResource {
  const resource = exactRecord(value, [
    "sourceId",
    "segmentId",
    "role",
    "mediaType",
    "originalName",
    "byteSize",
    "sortOrder",
  ]);
  return {
    sourceId: string(resource.sourceId, 128, false),
    segmentId: nullableString(resource.segmentId, 128),
    role: enumValue(resource.role, SOURCE_ROLES),
    mediaType: enumValue(resource.mediaType, SOURCE_MEDIA_TYPES),
    originalName: string(resource.originalName, 512, false),
    byteSize: integer(resource.byteSize),
    sortOrder: integer(resource.sortOrder),
  };
}

function decodeMeetingSegmentResource(value: unknown): MeetingSegmentResource {
  const resource = exactRecord(value, ["segmentId", "sortOrder", "sourceIds"]);
  return {
    segmentId: string(resource.segmentId, 128, false),
    sortOrder: integer(resource.sortOrder),
    sourceIds: array(resource.sourceIds, 128)
      .map((sourceId) => string(sourceId, 128, false)),
  };
}

function decodeMeetingFileResource(value: unknown): MeetingFileResource {
  const resource = exactRecord(value, [
    "fileId",
    "kind",
    "name",
    "mimeType",
    "byteSize",
    "createdAtMs",
    "previewPath",
    "exportPath",
  ]);
  return decodeFileFields(resource);
}

function decodeMinuteVersionResource(value: unknown): MinuteVersionResource {
  const resource = exactRecord(value, [
    "fileId",
    "kind",
    "name",
    "mimeType",
    "byteSize",
    "createdAtMs",
    "previewPath",
    "exportPath",
    "versionId",
    "minuteKind",
    "modifiedAtMs",
    "parentVersionId",
  ]);
  return {
    ...decodeFileFields(resource),
    versionId: string(resource.versionId, 128, false),
    minuteKind: enumValue(resource.minuteKind, MINUTE_KINDS),
    modifiedAtMs: integer(resource.modifiedAtMs),
    parentVersionId: nullableString(resource.parentVersionId, 128),
  };
}

function decodeFileFields(resource: Record<string, unknown>): MeetingFileResource {
  return {
    fileId: string(resource.fileId, 256, false),
    kind: enumValue(resource.kind, FILE_KINDS),
    name: string(resource.name, 512, false),
    mimeType: string(resource.mimeType, 256, false),
    byteSize: integer(resource.byteSize),
    createdAtMs: integer(resource.createdAtMs),
    previewPath: nullableString(resource.previewPath, 4_096),
    exportPath: nullableString(resource.exportPath, 4_096),
  };
}

function decodeMeetingJobResource(value: unknown): MeetingJobResource {
  const includesFailure = isRecord(value) && Object.hasOwn(value, "failure");
  const resource = exactRecord(value, [
    "jobId",
    "kind",
    "stage",
    "state",
    "modelId",
    "reasoningEffort",
    "threadId",
    "turnIds",
    "createdAtMs",
    "updatedAtMs",
    "errorCode",
    ...(includesFailure ? ["failure"] : []),
  ]);
  const errorCode = nullableString(resource.errorCode, 256);
  const failure = decodeMeetingFailure(
    resource.failure,
    errorCode,
    integer(resource.updatedAtMs),
  );
  return {
    jobId: string(resource.jobId, 128, false),
    kind: enumValue(resource.kind, JOB_KINDS),
    stage: enumValue(resource.stage, JOB_STAGES),
    state: enumValue(resource.state, JOB_STATES),
    modelId: string(resource.modelId, 160, false),
    reasoningEffort: enumValue(resource.reasoningEffort, REASONING_EFFORTS),
    threadId: nullableString(resource.threadId, 512),
    turnIds: array(resource.turnIds, 1_000)
      .map((turnId) => string(turnId, 512, false)),
    createdAtMs: integer(resource.createdAtMs),
    updatedAtMs: integer(resource.updatedAtMs),
    errorCode,
    ...(includesFailure || failure !== null ? { failure } : {}),
  };
}

function decodeMeetingFailure(
  value: unknown,
  code: string | null,
  occurredAtMs: number,
): FailureSnapshot | null {
  try {
    return decodeFailureSnapshot(value, {
      code,
      message: "The meeting operation failed.",
      action: "Review the error code and retry the meeting operation.",
      occurredAtMs,
    });
  } catch {
    throw new MeetingContractError();
  }
}

export class MeetingContractError extends Error {
  constructor() {
    super("meeting_contract_invalid");
    this.name = "MeetingContractError";
  }
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MeetingContractError();
  }
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record);
  if (actual.length !== keys.length || !keys.every((key) => key in record)) {
    throw new MeetingContractError();
  }
  return record;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function array(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw new MeetingContractError();
  return value;
}

function string(value: unknown, maximum: number, allowEmpty = true): string {
  if (
    typeof value !== "string"
    || value.length > maximum
    || (!allowEmpty && value.trim().length === 0)
    || value.includes("\0")
  ) {
    throw new MeetingContractError();
  }
  return value;
}

function nullableString(value: unknown, maximum: number): string | null {
  return value === null ? null : string(value, maximum);
}

function integer(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new MeetingContractError();
  return Number(value);
}

function nullableInteger(value: unknown): number | null {
  return value === null ? null : integer(value);
}

function nullable<T>(value: unknown, decode: (value: unknown) => T): T | null {
  return value === null ? null : decode(value);
}

function enumValue<const T extends readonly string[]>(
  value: unknown,
  values: T,
): T[number] {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new MeetingContractError();
  }
  return value as T[number];
}
