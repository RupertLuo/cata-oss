// Boundary: runtime contracts for authenticated Cata Local Backend resources.

import type { AccountSnapshot } from "./account";
import type { FailureSnapshot } from "../app-failure";

// Boundary: Workbench Renderer type contracts for authenticated Local Backend resources; contains no transport or product workflow implementation.
export type ProductState =
  | "booting"
  | "signedOut"
  | "inviteRequired"
  | "expired"
  | "revoked"
  | "switching"
  | "ready"
  | "degraded"
  | "fatal";

/** Renderer-visible Electron bootstrap. Desktop traffic is always brokered over stdio. */
export interface DesktopLocalBackendBootstrap {
  apiVersion: "v1";
  address: string;
  serviceInstanceId: string;
  transport: "stdio";
}

export interface BootstrapSnapshot {
  apiVersion: "v1";
  serviceInstanceId: string;
  state: ProductState;
  privateProtocolVersion: number;
}

export interface RuntimeSnapshot {
  connected: boolean;
  privateProtocolVersion: number;
}

export interface ProductSnapshot {
  revision: number;
  state: ProductState;
  account: AccountSnapshot;
  runtime: RuntimeSnapshot;
}

export type MeetingTranscriptionSource = "audioUpload" | "offlineLive" | "onlineLive";

export type MeetingTranscriptionState =
  | "idle"
  | "starting"
  | "recording"
  | "paused"
  | "stopping"
  | "transcribing"
  | "completed"
  | "failed"
  | "aborted";

export interface MeetingTranscriptSegmentResource {
  startMs: number;
  endMs: number | null;
  speaker: string | null;
  text: string;
}

export type MeetingTranscriptionStage =
  | "validating"
  | "decoding"
  | "segmenting"
  | "transcribing"
  | "diarizing"
  | "merging"
  | "writing";

export interface MeetingTranscriptionProgressResource {
  stage: MeetingTranscriptionStage;
  processedMs: number;
  totalMs: number | null;
  completedSegments: number;
  totalSegments: number | null;
  estimatedRemainingMs: number | null;
}

export interface MeetingTranscriptionResource {
  sessionId: string | null;
  source: MeetingTranscriptionSource | null;
  state: MeetingTranscriptionState;
  elapsedMs: number;
  inputName: string | null;
  progress: MeetingTranscriptionProgressResource | null;
  segments: MeetingTranscriptSegmentResource[];
  transcriptPath: string | null;
  recordingPaths?: string[];
  recordingAvailable: boolean;
  errorCode: string | null;
  failure?: FailureSnapshot | null;
}

export interface MeetingTranscriptionStartRequest {
  source: MeetingTranscriptionSource;
  inputPath?: string;
}

export interface RuntimeCheckResource {
  id: "localApi" | "privateProtocol";
  status: "pass" | "warning";
  code:
    | "local_api_ready"
    | "private_protocol_ready"
    | "private_protocol_not_ready";
}

export interface RuntimeDiagnosticResource {
  /** Bounded implementation ID; currently `catalyst-app-server`, but not tied to Codex. */
  runtime: string;
  apiVersion: "v1";
  privateProtocolVersion: number;
  productState: "starting" | "signedOut" | "inviteRequired" | "expired" | "revoked" | "switching" | "ready" | "degraded" | "fatal";
  platform: "windows" | "macos" | "linux";
  architecture: "x64" | "arm64" | "unknown";
  checks: RuntimeCheckResource[];
}

export interface EventEnvelope<T = unknown> {
  serviceInstanceId: string;
  sequence: number;
  revision: number;
  kind:
     | "account.updated"
     | "account.usageUpdated"
     | "legacyHistory.claimed"
    | "thread.updated"
    | "thread.archived"
    | "thread.unarchived"
    | "thread.compactionChanged"
    | "thread.contextUsageUpdated"
    | "interaction.updated"
    | "runtime.stateChanged"
    | "runtime.resyncRequired"
    // Raw Agent Runtime notifications forwarded verbatim (kind === the JSON-RPC method), folded
    // incrementally by codex-runtime-fold.ts. Mirrors the official Codex desktop wiring.
    | "turn/started"
    | "turn/completed"
    | "item/started"
    | "item/completed"
    | "item/agentMessage/delta"
    | "item/plan/delta"
    | "item/commandExecution/outputDelta"
    | "item/commandExecution/terminalInteraction"
    | "item/fileChange/patchUpdated"
    | "item/mcpToolCall/progress"
    | "item/reasoning/summaryTextDelta"
    | "item/reasoning/textDelta"
    | "error"
    | string;
  payload: T;
}

export interface StableErrorBody {
  code: string;
  message: string;
  action?: string | null;
  retryable?: boolean | null;
  diagnostic?: {
    source: "runtime" | "local-core" | "local-api" | "renderer" | "electron" | "native";
    rawCode: string | null;
    rawMessage: string | null;
    rawAction: string | null;
  } | null;
}
