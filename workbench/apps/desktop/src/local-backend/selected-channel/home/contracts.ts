import type {
  ApprovalPolicy,
  ApprovalsReviewer,
  ReasoningEffort,
  SandboxMode,
  SkillReference,
  ThreadResource,
  TurnStartRequest,
  TurnStartResource,
} from "../../contracts";
import {
  decodeThreadResource,
  decodeTurnStartResource,
} from "../../conversation-contracts";

export interface HomeThreadStartRequest {
  model?: string;
  modelProvider?: string;
  approvalPolicy?: ApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  sandbox?: SandboxMode;
  reasoningEffort?: ReasoningEffort;
  skills?: SkillReference[];
}

export interface HomeConversationStartRequest {
  thread: HomeThreadStartRequest;
  turn: TurnStartRequest;
}

export interface HomeConversationEntryResource {
  thread: ThreadResource;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface HomeConversationListResource {
  data: HomeConversationEntryResource[];
  selectedThreadId: string | null;
}

export interface HomeConversationStartResource {
  conversation: HomeConversationEntryResource;
  turn: TurnStartResource;
}

const HOME_SOURCE = "catalyst:selected-channel:home";
const MAXIMUM_TIMESTAMP = 8_640_000_000_000_000;

export function decodeHomeConversationList(value: unknown): HomeConversationListResource {
  const root = exact(value, ["data", "selectedThreadId"]);
  const data = array(root.data, 10_000).map(decodeHomeConversationEntry);
  unique(data.map((entry) => entry.thread.id));
  const selectedThreadId = nullableId(root.selectedThreadId);
  if (
    selectedThreadId !== null
    && !data.some((entry) => entry.thread.id === selectedThreadId)
  ) invalid();
  return { data, selectedThreadId };
}

export function decodeHomeConversationEntry(value: unknown): HomeConversationEntryResource {
  const root = exact(value, ["thread", "createdAtMs", "updatedAtMs"]);
  const thread = decodeHomeThread(root.thread);
  const createdAtMs = timestamp(root.createdAtMs);
  const updatedAtMs = timestamp(root.updatedAtMs);
  if (updatedAtMs < createdAtMs) invalid();
  return { thread, createdAtMs, updatedAtMs };
}

export function decodeHomeConversationStart(value: unknown): HomeConversationStartResource {
  const root = exact(value, ["conversation", "turn"]);
  const conversation = decodeHomeConversationEntry(root.conversation);
  const turn = decodeHomeTurnStart(root.turn);
  if (turn.threadId !== conversation.thread.id) invalid();
  return { conversation, turn };
}

export function decodeHomeTurnStart(value: unknown): TurnStartResource {
  const turn = decodeTurnStartResource(value);
  if (!turn.input) invalid();
  return turn;
}

function decodeHomeThread(value: unknown): ThreadResource {
  const thread = decodeThreadResource(value);
  if (
    thread.ephemeral !== false
    || thread.threadSource !== HOME_SOURCE
    || thread.turns.some((turn) => turn.items.some(
      (item) => item.terminalInteractionCount === undefined,
    ))
  ) invalid();
  return {
    ...thread,
    ephemeral: false,
    threadSource: HOME_SOURCE,
  };
}

function exact(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const root = value as Record<string, unknown>;
  const allowed = new Set([...required, ...optional]);
  if (
    required.some((key) => !(key in root))
    || Object.keys(root).some((key) => !allowed.has(key))
  ) invalid();
  return root;
}

function array(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid();
  return value;
}

function id(value: unknown): string {
  return boundedString(value, 512);
}

function nullableId(value: unknown): string | null {
  return value === null ? null : id(value);
}

function boundedString(value: unknown, maximum: number): string {
  const result = string(value, maximum);
  if (result.length === 0 || result.includes("\0")) invalid();
  return result;
}

function string(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length > maximum || value.includes("\0")) invalid();
  return value;
}

function timestamp(value: unknown): number {
  const result = nonNegativeInteger(value);
  if (result > MAXIMUM_TIMESTAMP) invalid();
  return result;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) invalid();
  return value;
}

function nonNegativeInteger(value: unknown): number {
  const result = integer(value);
  if (result < 0) invalid();
  return result;
}

function unique(values: string[]): void {
  if (new Set(values).size !== values.length) invalid();
}

function invalid(): never {
  throw new Error("Invalid Selected Channel Home response contract.");
}
