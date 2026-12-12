import type {
  BootstrapSnapshot,
  MeetingTranscriptionResource,
  MeetingTranscriptionStartRequest,
  ProductSnapshot,
  RuntimeDiagnosticResource,
} from "../contracts/runtime";
import { decodeAccountSnapshot } from "../contracts/account";
import { LocalApiError } from "../local-api-error";
import { decodeFailureSnapshot } from "../app-failure";
import type { LocalApiTransport } from "./local-api-transport";

export interface RuntimeClient {
  bootstrap(): Promise<BootstrapSnapshot>;
  snapshot(): Promise<ProductSnapshot>;
  readRuntimeDiagnostics(): Promise<RuntimeDiagnosticResource>;
  readMeetingTranscription(): Promise<MeetingTranscriptionResource>;
  startMeetingTranscription(
    request: MeetingTranscriptionStartRequest,
    requestId: string,
  ): Promise<MeetingTranscriptionResource>;
  stopMeetingTranscription(requestId: string): Promise<MeetingTranscriptionResource>;
  pauseMeetingTranscription(requestId: string): Promise<MeetingTranscriptionResource>;
  resumeMeetingTranscription(requestId: string): Promise<MeetingTranscriptionResource>;
  abortMeetingTranscription(requestId: string): Promise<MeetingTranscriptionResource>;
  createEventSocket(after?: number): WebSocket;
}

export function createRuntimeClient(
  transport: LocalApiTransport,
  expectedServiceInstanceId?: string,
): RuntimeClient {
  const { mutation, request } = transport;
  return {
    bootstrap: () => request(
      "/v1/bootstrap",
      {},
      (value) => decodeBootstrapSnapshot(value, expectedServiceInstanceId),
    ),
    snapshot: () => request("/v1/snapshot", {}, decodeProductSnapshot),
    readRuntimeDiagnostics: async () => decodeRuntimeDiagnosticResource(
      await request("/v1/settings/runtime"),
    ),
    readMeetingTranscription: () => request(
      "/v1/meeting-transcription",
      {},
      decodeMeetingTranscriptionResource,
    ),
    startMeetingTranscription: (body, requestId) => mutation(
      "/v1/meeting-transcription/start",
      "POST",
      requestId,
      body,
      decodeMeetingTranscriptionResource,
    ),
    stopMeetingTranscription: (requestId) => mutation(
      "/v1/meeting-transcription/stop",
      "POST",
      requestId,
      undefined,
      decodeMeetingTranscriptionResource,
    ),
    pauseMeetingTranscription: (requestId) => mutation(
      "/v1/meeting-transcription/pause",
      "POST",
      requestId,
      undefined,
      decodeMeetingTranscriptionResource,
    ),
    resumeMeetingTranscription: (requestId) => mutation(
      "/v1/meeting-transcription/resume",
      "POST",
      requestId,
      undefined,
      decodeMeetingTranscriptionResource,
    ),
    abortMeetingTranscription: (requestId) => mutation(
      "/v1/meeting-transcription/abort",
      "POST",
      requestId,
      undefined,
      decodeMeetingTranscriptionResource,
    ),
    createEventSocket: transport.createEventSocket,
  };
}

export function decodeBootstrapSnapshot(
  value: unknown,
  expectedServiceInstanceId?: string,
): BootstrapSnapshot {
  if (!isRecord(value)) throw LocalApiError.contract();
  const serviceInstanceId = value.serviceInstanceId;
  const state = decodeBootstrapState(value.state);
  const privateProtocolVersion = value.privateProtocolVersion;
  if (
    value.apiVersion !== "v1"
    || !isServiceInstanceId(serviceInstanceId)
    || (expectedServiceInstanceId !== undefined
      && serviceInstanceId !== expectedServiceInstanceId)
    || !isPositiveSafeInteger(privateProtocolVersion)
  ) {
    throw LocalApiError.contract();
  }
  return {
    apiVersion: "v1",
    serviceInstanceId,
    state,
    privateProtocolVersion,
  };
}

function decodeBootstrapState(value: unknown): BootstrapSnapshot["state"] {
  if (value === "starting") return "booting";
  if (isProductState(value) && value !== "booting") return value;
  throw LocalApiError.contract();
}

function isServiceInstanceId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 128
    && !value.includes("\0");
}

export function decodeProductSnapshot(value: unknown): ProductSnapshot {
  let root: Record<string, unknown>;
  let runtime: Record<string, unknown>;
  try {
    root = strictRecord(value, ["revision", "state", "account", "runtime"]);
    runtime = strictRecord(root.runtime, ["status", "privateProtocolVersion"]);
  } catch {
    throw LocalApiError.contract();
  }
  const revision = root.revision;
  const state = root.state;
  const account = decodeAccountSnapshot(root.account);
  if (!Number.isSafeInteger(revision)
    || (revision as number) < 0
    || !isProductState(state)
    || runtime.status !== "ready"
    || !Number.isSafeInteger(runtime.privateProtocolVersion)
    || (runtime.privateProtocolVersion as number) <= 0
    || !accountMatchesProductState(account, state)) {
    throw LocalApiError.contract();
  }
  return {
    revision: revision as number,
    state,
    account,
    runtime: {
      connected: true,
      privateProtocolVersion: runtime.privateProtocolVersion as number,
    },
  };
}

function isProductState(value: unknown): value is ProductSnapshot["state"] {
  return [
    "booting",
    "signedOut",
    "inviteRequired",
    "expired",
    "revoked",
    "switching",
    "ready",
    "degraded",
    "fatal",
  ].includes(value as string);
}

function accountMatchesProductState(
  account: ProductSnapshot["account"],
  state: ProductSnapshot["state"],
): boolean {
  if (state === "ready") return account.access === "active" && account.authoritySource === "live";
  if (state === "degraded") {
    return account.access === "active" && account.authoritySource === "lastKnownGood";
  }
  if (["signedOut", "inviteRequired", "expired", "revoked", "switching"].includes(state)) {
    return account.access === state;
  }
  return account.access !== "active";
}

export function decodeMeetingTranscriptionResource(
  value: unknown,
): MeetingTranscriptionResource {
  const includesRecordingPaths = isRecord(value)
    && Object.hasOwn(value, "recordingPaths");
  const includesFailure = isRecord(value) && Object.hasOwn(value, "failure");
  const resource = strictRecord(value, [
    "sessionId",
    "source",
    "state",
    "elapsedMs",
    "inputName",
    "progress",
    "segments",
    "transcriptPath",
    ...(includesRecordingPaths ? ["recordingPaths"] : []),
    "recordingAvailable",
    "errorCode",
    ...(includesFailure ? ["failure"] : []),
  ]);
  const source = resource.source === null
    ? null
    : strictEnum(
      resource.source,
      ["audioUpload", "offlineLive", "onlineLive"] as const,
    );
  const state = strictEnum(resource.state, [
    "idle",
    "starting",
    "recording",
    "paused",
    "stopping",
    "transcribing",
    "completed",
    "failed",
    "aborted",
  ] as const);
  const transcriptPath = nullableString(resource.transcriptPath);
  const recordingPaths = includesRecordingPaths
    ? strictArray(resource.recordingPaths).map(strictString)
    : [];
  const errorCode = nullableString(resource.errorCode);
  let failure;
  try {
    failure = decodeFailureSnapshot(resource.failure, {
      code: errorCode,
      message: "Meeting transcription failed.",
      action: "Review the error code and retry transcription.",
      occurredAtMs: null,
    });
  } catch {
    throw LocalApiError.contract();
  }
  const sessionId = nullableString(resource.sessionId);
  const inputName = nullableString(resource.inputName);
  const progressRecord = resource.progress === null
    ? null
    : strictRecord(resource.progress, [
      "stage",
      "processedMs",
      "totalMs",
      "completedSegments",
      "totalSegments",
      "estimatedRemainingMs",
    ]);
  const progress = progressRecord === null
    ? null
    : {
      stage: strictEnum(progressRecord.stage, [
        "validating",
        "decoding",
        "segmenting",
        "transcribing",
        "diarizing",
        "merging",
        "writing",
      ] as const),
      processedMs: strictNonNegativeInteger(progressRecord.processedMs),
      totalMs: progressRecord.totalMs === null
        ? null
        : strictNonNegativeInteger(progressRecord.totalMs),
      completedSegments: strictNonNegativeInteger(
        progressRecord.completedSegments,
      ),
      totalSegments: progressRecord.totalSegments === null
        ? null
        : strictNonNegativeInteger(progressRecord.totalSegments),
      estimatedRemainingMs: progressRecord.estimatedRemainingMs === null
        ? null
        : strictNonNegativeInteger(progressRecord.estimatedRemainingMs),
    };
  if (
    (state === "idle" && (
      sessionId !== null
      || source !== null
      || transcriptPath !== null
    ))
    || (state !== "idle" && (sessionId === null || source === null))
    || (
      state === "completed"
      && source === "audioUpload"
      && transcriptPath === null
    )
    || (state !== "completed" && transcriptPath !== null)
    || (state === "failed" && errorCode === null)
    || (state === "transcribing" && progress === null)
    || (
      progress !== null
      && progress.totalMs !== null
      && progress.processedMs > progress.totalMs
    )
    || (
      progress !== null
      && progress.totalSegments !== null
      && progress.completedSegments > progress.totalSegments
    )
    || (progress?.estimatedRemainingMs != null && progress.totalMs === null)
    || (inputName !== null && !inputName.trim())
    || typeof resource.recordingAvailable !== "boolean"
  ) {
    throw invalidResponse();
  }
  return {
    sessionId,
    source,
    state,
    elapsedMs: strictNonNegativeInteger(resource.elapsedMs),
    inputName,
    progress,
    segments: strictArray(resource.segments).map((value) => {
      const segment = strictRecord(value, [
        "startMs",
        "endMs",
        "speaker",
        "text",
      ]);
      const endMs = segment.endMs === null
        ? null
        : strictNonNegativeInteger(segment.endMs);
      const startMs = strictNonNegativeInteger(segment.startMs);
      if (endMs !== null && endMs < startMs) throw invalidResponse();
      const text = strictString(segment.text);
      if (!text.trim()) throw invalidResponse();
      return {
        startMs,
        endMs,
        speaker: nullableString(segment.speaker),
        text,
      };
    }),
    transcriptPath,
    recordingPaths,
    recordingAvailable: resource.recordingAvailable,
    errorCode,
    ...(includesFailure || failure !== null ? { failure } : {}),
  };
}

function decodeRuntimeDiagnosticResource(
  value: unknown,
): RuntimeDiagnosticResource {
  const root = exactRecord(value, [
    "runtime",
    "apiVersion",
    "privateProtocolVersion",
    "productState",
    "platform",
    "architecture",
    "checks",
  ]);
  if (
    !root
    || typeof root.runtime !== "string"
    || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(root.runtime)
    || root.apiVersion !== "v1"
    || !isPositiveSafeInteger(root.privateProtocolVersion)
    || !isOneOf(root.productState, [
      "starting",
      "signedOut",
      "inviteRequired",
      "expired",
      "revoked",
      "switching",
      "ready",
      "degraded",
      "fatal",
    ])
    || !isOneOf(root.platform, ["windows", "macos", "linux"])
    || !isOneOf(root.architecture, ["x64", "arm64", "unknown"])
    || !Array.isArray(root.checks)
    || root.checks.length !== 2
  ) {
    throw LocalApiError.contract();
  }
  const checks = root.checks.map(decodeRuntimeCheck);
  const checkIds = new Set(checks.map((check) => check.id));
  if (
    checkIds.size !== 2
    || !checkIds.has("localApi")
    || !checkIds.has("privateProtocol")
  ) {
    throw LocalApiError.contract();
  }
  return {
    runtime: root.runtime,
    apiVersion: root.apiVersion,
    privateProtocolVersion: root.privateProtocolVersion,
    productState: root.productState,
    platform: root.platform,
    architecture: root.architecture,
    checks,
  };
}

function decodeRuntimeCheck(
  value: unknown,
): RuntimeDiagnosticResource["checks"][number] {
  const check = exactRecord(value, ["id", "status", "code"]);
  const valid = check && (
    (
      check.id === "localApi"
      && check.status === "pass"
      && check.code === "local_api_ready"
    )
    || (
      check.id === "privateProtocol"
      && (
        (
          check.status === "pass"
          && check.code === "private_protocol_ready"
        )
        || (
          check.status === "warning"
          && check.code === "private_protocol_not_ready"
        )
      )
    )
  );
  if (!valid) throw LocalApiError.contract();
  return {
    id: check.id as "localApi" | "privateProtocol",
    status: check.status as "pass" | "warning",
    code: check.code as RuntimeDiagnosticResource["checks"][number]["code"],
  };
}

function strictRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) throw invalidResponse();
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])
  ) {
    throw invalidResponse();
  }
  return value;
}

function strictArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value;
}

function strictString(value: unknown): string {
  if (typeof value !== "string") throw invalidResponse();
  return value;
}

function nullableString(value: unknown): string | null {
  return value === null ? null : strictString(value);
}

function strictNonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalidResponse();
  }
  return value as number;
}

function strictEnum<const T extends readonly string[]>(
  value: unknown,
  variants: T,
): T[number] {
  if (typeof value !== "string" || !variants.includes(value)) {
    throw invalidResponse();
  }
  return value as T[number];
}

function invalidResponse(): LocalApiError {
  return new LocalApiError(502, {
    code: "invalid_response",
    message: "Cata Local Backend returned an invalid response.",
    action: "Reconnect the desktop service.",
  });
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const actual = Object.keys(value);
  if (
    actual.length !== keys.length
    || !keys.every((key) => key in value)
  ) {
    return null;
  }
  return value;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isOneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return typeof value === "string" && allowed.includes(value as T);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
