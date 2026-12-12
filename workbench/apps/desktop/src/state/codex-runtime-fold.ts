// Incremental fold of raw Agent Runtime chat notifications into the thread store — Cata's port of
// the official Codex desktop's `AppServerManager.onNotification` switch
// (codex-desktop-ref: webview/assets/app-server-manager-signals-*.js). The Local Backend forwards the
// Agent Runtime's `{method, params}` verbatim over `/v1/events` (see runtime.rs `ChatNotification`), and
// this module folds them in place: deltas append, `item/completed` supersedes the streamed item,
// `turn/completed` stamps status, and the `error` notification becomes an inline turn item.
//
// Delta coalescing: the WS receive loop already flushes the event queue on requestAnimationFrame
// (commands.ts), so we append deltas synchronously here rather than re-implementing the official
// `frameTextDeltaQueue`.

import type {
  FileChangeResource,
  ItemResource,
  ThreadResource,
  TurnResource,
} from "../local-backend/contracts";
import {
  wireItemToResource,
  wireTurnStatusToState,
} from "./codex-runtime-wire";

/** Raw transport allow-list mirrored from core-service `is_chat_notification`. */
export function isRawChatNotificationMethod(method: string): boolean {
  return (
    method.startsWith("turn/") ||
    method.startsWith("item/") ||
    method === "error"
  );
}

// ---- Agent Runtime wire payload shapes (legacy app-server v2 protocol) -----------------------------

type WireItem = { id: string; type: string } & Record<string, unknown>;

interface TurnWire {
  id: string;
  status: string;
  items?: WireItem[];
  error?: { message?: string } | null;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
}

interface WireFileChange {
  path: string;
  kind: { type: string; movePath?: string };
  diff: string;
}

export const MAX_MCP_PROGRESS_MESSAGES = 100;
export const MAX_MCP_PROGRESS_MESSAGE_LENGTH = 2_000;
export const MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS = 1_000_000;
export const COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER = "\n[truncated]";

/**
 * Fold one raw chat notification into the threads map. Returns a new threads map when a thread
 * changed, or `null` when nothing applied (unknown method, missing thread/turn/item). The thread
 * must already exist (seeded via snapshot on open); this never fabricates a ThreadResource.
 */
export function foldChatNotification(
  threads: Record<string, ThreadResource>,
  method: string,
  params: unknown,
): Record<string, ThreadResource> | null {
  const p = (params ?? {}) as Record<string, unknown>;
  const threadId = typeof p.threadId === "string" ? p.threadId : undefined;
  if (!threadId) return null;

  switch (method) {
    case "turn/started":
      return withThread(threads, threadId, (t) =>
        applyTurnStarted(t, p.turn as TurnWire),
      );
    case "turn/completed":
      return withThread(threads, threadId, (t) =>
        applyTurnCompleted(t, p.turn as TurnWire),
      );
    case "item/started":
      return withTurn(threads, threadId, p.turnId, (turn) =>
        applyItemStarted(turn, p.item as WireItem),
      );
    case "item/completed":
      return withTurn(threads, threadId, p.turnId, (turn) =>
        applyItemCompleted(turn, p.item as WireItem),
      );
    case "item/agentMessage/delta":
    case "item/plan/delta":
      return withItem(threads, threadId, p.turnId, p.itemId, (item) =>
        appendText(item, "text", p.delta),
      );
    case "item/commandExecution/outputDelta":
      return withItem(threads, threadId, p.turnId, p.itemId, (item) =>
        appendCommandOutput(item, p.delta),
      );
    case "item/reasoning/summaryTextDelta":
      return withItem(threads, threadId, p.turnId, p.itemId, (item) =>
        appendIndexed(item, "reasoningSummary", p.summaryIndex, p.delta),
      );
    case "item/reasoning/textDelta":
      return withItem(threads, threadId, p.turnId, p.itemId, (item) =>
        appendIndexed(item, "reasoningContent", p.contentIndex, p.delta),
      );
    case "item/commandExecution/terminalInteraction":
      return withItem(threads, threadId, p.turnId, p.itemId, (item) =>
        applyTerminalInteraction(item, p.processId),
      );
    case "item/fileChange/patchUpdated":
      return withItem(threads, threadId, p.turnId, p.itemId, (item) =>
        applyFilePatch(item, p.changes),
      );
    case "item/mcpToolCall/progress":
      return withItem(threads, threadId, p.turnId, p.itemId, (item) =>
        appendProgress(item, p.message),
      );
    case "error":
      return withThread(threads, threadId, (t) =>
        applyError(t, p.turnId, p.error, p.willRetry === true),
      );
    default:
      return null;
  }
}

// ---- turn-level ------------------------------------------------------------------------------------

function applyTurnStarted(
  thread: ThreadResource,
  wire: TurnWire | undefined,
): ThreadResource | null {
  if (!wire || typeof wire.id !== "string") return null;
  const existing = thread.turns.find((t) => t.id === wire.id);
  if (existing) {
    // Keep incrementally-built items; refresh lifecycle fields.
    const next: TurnResource = {
      ...existing,
      state: wireTurnStatusToState(wire.status),
      startedAt: wire.startedAt ?? existing.startedAt,
      errorMessage: wire.error?.message ?? existing.errorMessage,
    };
    return replaceTurn(thread, next);
  }
  return { ...thread, turns: [...thread.turns, wireTurnToResource(wire)] };
}

function applyTurnCompleted(
  thread: ThreadResource,
  wire: TurnWire | undefined,
): ThreadResource | null {
  if (!wire || typeof wire.id !== "string") return null;
  const existing = thread.turns.find((t) => t.id === wire.id);
  if (!existing) {
    return { ...thread, turns: [...thread.turns, wireTurnToResource(wire)] };
  }
  // Official desktop only stamps status/error/duration on turn/completed; items were built live.
  const next: TurnResource = {
    // A settled turn has no reconnect in flight, so any notice still standing is stale.
    ...clearPendingRetries(existing),
    state: wireTurnStatusToState(wire.status),
    errorMessage: wire.error?.message ?? existing.errorMessage,
    completedAt: wire.completedAt ?? existing.completedAt,
    durationMs: wire.durationMs ?? existing.durationMs,
  };
  return replaceTurn(thread, next);
}

function wireTurnToResource(wire: TurnWire): TurnResource {
  const seenItemIds = new Set<string>();
  const uniqueItems: WireItem[] = [];
  for (let index = (wire.items?.length ?? 0) - 1; index >= 0; index -= 1) {
    const item = wire.items?.[index];
    if (!item || seenItemIds.has(item.id)) continue;
    seenItemIds.add(item.id);
    uniqueItems.push(item);
  }
  uniqueItems.reverse();
  return {
    id: wire.id,
    state: wireTurnStatusToState(wire.status),
    items: uniqueItems.map((item) => rawWireItemToResource(item, "completed")),
    startedAt: wire.startedAt,
    completedAt: wire.completedAt,
    durationMs: wire.durationMs,
    errorMessage: wire.error?.message,
  };
}

// ---- item lifecycle --------------------------------------------------------------------------------

function applyItemStarted(
  turn: TurnResource,
  wire: WireItem | undefined,
): TurnResource | null {
  if (!wire || typeof wire.id !== "string") return null;
  if (turn.items.some((i) => i.id === wire.id)) return null;
  const started = rawWireItemToResource(wire, "streaming");
  const retainedItems =
    started.kind === "agentMessage"
      ? turn.items.filter(
          (item) => item.kind !== "agentMessage" || item.state !== "streaming",
        )
      : turn.items;
  return { ...turn, items: [...retainedItems, started] };
}

function applyItemCompleted(
  turn: TurnResource,
  wire: WireItem | undefined,
): TurnResource | null {
  if (!wire || typeof wire.id !== "string") return null;
  const authoritative = rawWireItemToResource(wire, "completed");
  const idx = turn.items.findIndex((i) => i.id === wire.id);
  if (idx === -1) {
    const retainedItems =
      authoritative.kind === "agentMessage"
        ? turn.items.filter(
            (item) =>
              item.kind !== "agentMessage" || item.state !== "streaming",
          )
        : turn.items;
    return { ...turn, items: [...retainedItems, authoritative] };
  }
  const items = turn.items.slice();
  items[idx] = authoritative;
  return { ...turn, items };
}

// ---- item deltas / updates -------------------------------------------------------------------------

function appendText(
  item: ItemResource,
  field: "text" | "output",
  delta: unknown,
): ItemResource | null {
  if (typeof delta !== "string" || delta.length === 0) return null;
  return { ...item, [field]: (item[field] ?? "") + delta };
}

/**
 * The renderer contract admits at most one million UTF-16 code units per item text field. Unlike
 * the other deltas, command output can arrive in many 8 KiB chunks, so enforce that same limit as
 * the live item is folded rather than waiting for a later hydrate. Once truncated, ignore future
 * deltas: this keeps the marker terminal and prevents it from accumulating on every notification.
 */
function appendCommandOutput(
  item: ItemResource,
  delta: unknown,
): ItemResource | null {
  if (
    item.kind !== "commandExecution" ||
    typeof delta !== "string" ||
    delta.length === 0
  ) {
    return null;
  }
  const current = item.output ?? "";
  if (current.endsWith(COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER)) return item;
  const output = boundedCommandExecutionText(current + delta);
  return output === current ? item : { ...item, output };
}

function rawWireItemToResource(
  wire: WireItem,
  state: "completed" | "streaming",
): ItemResource {
  return boundCommandExecutionItem(wireItemToResource(wire, state));
}

/** Bound the three commandExecution fields that share the renderer's one-million-unit contract. */
function boundCommandExecutionItem(item: ItemResource): ItemResource {
  if (item.kind !== "commandExecution") return item;
  const fields = ["command", "inputSummary", "output"] as const;
  let next: ItemResource | undefined;
  for (const field of fields) {
    const value = item[field];
    if (typeof value !== "string") continue;
    const bounded = boundedCommandExecutionText(value);
    if (bounded === value) continue;
    const updated = next ?? { ...item };
    updated[field] = bounded;
    next = updated;
  }
  return next ?? item;
}

function boundedCommandExecutionText(value: string): string {
  if (value.length <= MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS) return value;

  // A value previously folded by this module already carries its terminal marker. Remove it before
  // recomputing the cap so an authoritative update can never append a second marker.
  const content = value.endsWith(COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER)
    ? value.slice(0, -COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER.length)
    : value;
  const contentLimit =
    MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS -
    COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER.length;
  let end = contentLimit;
  // String#slice indexes UTF-16 code units. Do not retain a lone high surrogate if the boundary
  // falls between an astral character's two code units.
  if (
    isHighSurrogate(content.charCodeAt(end - 1)) &&
    isLowSurrogate(content.charCodeAt(end))
  ) {
    end -= 1;
  }
  return content.slice(0, end) + COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function appendIndexed(
  item: ItemResource,
  field: "reasoningSummary" | "reasoningContent",
  index: unknown,
  delta: unknown,
): ItemResource | null {
  if (typeof delta !== "string" || delta.length === 0) return null;
  const i = typeof index === "number" && index >= 0 ? index : 0;
  const parts = (item[field] ?? []).slice();
  while (parts.length <= i) parts.push("");
  parts[i] = parts[i] + delta;
  return { ...item, [field]: parts };
}

function appendProgress(
  item: ItemResource,
  message: unknown,
): ItemResource | null {
  if (typeof message !== "string" || message.length === 0) return null;
  const latest = (item.progressMessages ?? [])
    .slice(-(MAX_MCP_PROGRESS_MESSAGES - 1))
    .map((entry) => entry.slice(0, MAX_MCP_PROGRESS_MESSAGE_LENGTH));
  return {
    ...item,
    progressMessages: [
      ...latest,
      message.slice(0, MAX_MCP_PROGRESS_MESSAGE_LENGTH),
    ],
  };
}

function applyTerminalInteraction(
  item: ItemResource,
  processId: unknown,
): ItemResource | null {
  const next: ItemResource = {
    ...item,
    terminalInteractionCount: (item.terminalInteractionCount ?? 0) + 1,
  };
  if (typeof processId === "string")
    next.details = setDetail(item.details, "Process", processId);
  return next;
}

function applyFilePatch(
  item: ItemResource,
  changes: unknown,
): ItemResource | null {
  if (!Array.isArray(changes) || !changes.every(isWireFileChange)) return null;
  const fileChanges = changes.map(mapWireFileChange);
  return {
    ...item,
    fileChanges,
    inputSummary: fileChangeSummary(fileChanges.length),
  };
}

function isWireFileChange(value: unknown): value is WireFileChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const change = value as Record<string, unknown>;
  if (typeof change.path !== "string" || typeof change.diff !== "string")
    return false;
  if (
    !change.kind ||
    typeof change.kind !== "object" ||
    Array.isArray(change.kind)
  )
    return false;
  const kind = change.kind as Record<string, unknown>;
  return (
    typeof kind.type === "string" &&
    (kind.movePath === undefined || typeof kind.movePath === "string")
  );
}

// ---- error ----------------------------------------------------------------------------------------

function applyError(
  thread: ThreadResource,
  turnId: unknown,
  error: unknown,
  willRetry: boolean,
): ThreadResource | null {
  if (typeof turnId !== "string") return null; // global error not tied to a turn — nothing to attach
  const existing = thread.turns.find((t) => t.id === turnId);
  if (!existing) return null;
  const message =
    (error &&
    typeof error === "object" &&
    typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "") || "发生错误";
  const presentation = presentConversationError(message);
  // A disconnected sampling attempt is restarted from scratch. Its streamed assistant text is not
  // authoritative and keeping it would render every retry as another answer after the turn settles.
  const retainedItems = willRetry
    ? existing.items.filter(
        (item) => item.kind !== "agentMessage" || item.state !== "streaming",
      )
    : existing.items;
  // A retry sequence emits one notification per attempt (`Reconnecting... 1/5`, `2/5`, …). Appending
  // each one stacks a wall of near-identical rows that pushes the live turn off screen. They are
  // successive readings of one condition, not separate events, so the newest supersedes the pending
  // one — including the terminal error that ends the sequence, which replaces the last attempt rather
  // than trailing it. Reusing the superseded row's id keeps React updating in place, so the counter
  // ticks without the row remounting or shifting.
  const previous = retainedItems[retainedItems.length - 1];
  const supersedes = previous !== undefined && isPendingRetry(previous);
  const errorItem: ItemResource = {
    id: supersedes ? previous.id : `error-${turnId}-${nextErrorSeq()}`,
    kind: "error",
    state: "completed",
    errorMessage: presentation.message,
    willRetry,
    ...(presentation.diagnosticCode
      ? { diagnosticCode: presentation.diagnosticCode }
      : {}),
    ...readCodexErrorInfo(error),
  };
  const items = supersedes
    ? [...retainedItems.slice(0, -1), errorItem]
    : [...retainedItems, errorItem];
  let next: TurnResource = { ...existing, items };
  // Terminal error with no turn/completed to follow: fail the still-running turn (idempotent — a turn
  // already settled is left untouched). Mirrors the backend projection's TurnError handling.
  if (!willRetry && existing.state === "inProgress") {
    next = {
      ...next,
      state: "failed",
      errorMessage: existing.errorMessage ?? presentation.message,
    };
  }
  return replaceTurn(thread, next);
}

const NON_RETRYABLE_PROTOCOL_CODES = [
  "CATALYST_DIRECT_RESPONSES_PROTOCOL_INVALID",
  "CATALYST_ADAPTER_PROTOCOL_INVALID",
] as const;

function presentConversationError(message: string): {
  message: string;
  diagnosticCode?: string;
} {
  const diagnosticCode = NON_RETRYABLE_PROTOCOL_CODES.find((code) =>
    message.includes(code),
  );
  if (!diagnosticCode) return { message };
  return {
    message:
      "模型服务返回了当前版本暂不支持的数据格式。请更新 Cata 后重试；若已是最新版，请导出诊断包。",
    diagnosticCode,
  };
}

/** An error item announcing an in-flight reconnect, as opposed to one that settled the turn. */
function isPendingRetry(item: ItemResource): boolean {
  return item.kind === "error" && item.willRetry === true;
}

/**
 * Drop reconnect notices once the stream proves it recovered.
 *
 * `Reconnecting... 3/5` is a statement about right now, not a fact worth keeping: the moment any
 * other notification lands on the turn the reconnect evidently succeeded, and leaving the notice
 * behind reads as a failure that never got resolved. A retry that instead runs out of attempts is
 * superseded in `applyError` by the terminal error, which does stay.
 */
function clearPendingRetries(turn: TurnResource): TurnResource {
  if (!turn.items.some(isPendingRetry)) return turn;
  return { ...turn, items: turn.items.filter((item) => !isPendingRetry(item)) };
}

/**
 * Pull the structured half of `TurnError` onto the item.
 *
 * `message` alone collapses every failure into the same sentence — a retry notice reads
 * `Reconnecting... 1/5` whether the credential is dead, the upstream is rate limiting, or the SSE
 * connection was culled. `codexErrorInfo` separates those, and unlike the sibling `additionalDetails`
 * it is safe to show: the schema admits only a fixed set of discriminants plus an integer status, so
 * no upstream vendor, host, or model name can ride along. `additionalDetails` is deliberately left
 * on the wire and not surfaced — it renders raw upstream error text, including URLs and request ids.
 */
function readCodexErrorInfo(
  error: unknown,
): Pick<ItemResource, "errorKind" | "errorStatusCode"> {
  if (!error || typeof error !== "object") return {};
  const record = error as { codexErrorInfo?: unknown; message?: unknown };
  const messageStatus = parseHttpStatusFromErrorMessage(record.message);
  const info = record.codexErrorInfo;
  // Variants with no payload serialise as a bare string; the rest as a single-key wrapper object.
  if (typeof info === "string") {
    return {
      ...(info ? { errorKind: info } : {}),
      ...(messageStatus ? { errorStatusCode: messageStatus } : {}),
    };
  }
  if (!info || typeof info !== "object" || Array.isArray(info)) {
    return messageStatus ? { errorStatusCode: messageStatus } : {};
  }
  const entry = Object.entries(info as Record<string, unknown>)[0];
  if (!entry) {
    return messageStatus ? { errorStatusCode: messageStatus } : {};
  }
  const [kind, payload] = entry;
  const payloadStatus =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as { httpStatusCode?: unknown }).httpStatusCode
      : undefined;
  const status =
    typeof payloadStatus === "number" &&
    Number.isInteger(payloadStatus) &&
    payloadStatus > 0
      ? payloadStatus
      : messageStatus;
  return {
    errorKind: kind,
    ...(status ? { errorStatusCode: status } : {}),
  };
}

function parseHttpStatusFromErrorMessage(message: unknown): number | undefined {
  if (typeof message !== "string") return undefined;
  const match = /\bunexpected status (\d{3})\b/i.exec(message);
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599
    ? parsed
    : undefined;
}

let errorSeq = 0;
function nextErrorSeq(): number {
  errorSeq += 1;
  return errorSeq;
}

// ---- immutable navigation helpers ------------------------------------------------------------------

function withThread(
  threads: Record<string, ThreadResource>,
  threadId: string,
  fn: (thread: ThreadResource) => ThreadResource | null,
): Record<string, ThreadResource> | null {
  const thread = threads[threadId];
  if (!thread) return null;
  const next = fn(thread);
  if (!next || next === thread) return null;
  return { ...threads, [threadId]: next };
}

function withTurn(
  threads: Record<string, ThreadResource>,
  threadId: string,
  turnId: unknown,
  fn: (turn: TurnResource) => TurnResource | null,
): Record<string, ThreadResource> | null {
  if (typeof turnId !== "string") return null;
  return withThread(threads, threadId, (thread) => {
    const turn = thread.turns.find((t) => t.id === turnId);
    if (!turn) return null;
    const nextTurn = fn(turn);
    if (!nextTurn || nextTurn === turn) return null;
    // Every caller here folds a non-error notification, so reaching this point is itself the proof
    // that the stream is alive again.
    return replaceTurn(thread, clearPendingRetries(nextTurn));
  });
}

function withItem(
  threads: Record<string, ThreadResource>,
  threadId: string,
  turnId: unknown,
  itemId: unknown,
  fn: (item: ItemResource) => ItemResource | null,
): Record<string, ThreadResource> | null {
  if (typeof itemId !== "string") return null;
  return withTurn(threads, threadId, turnId, (turn) => {
    const idx = turn.items.findIndex((i) => i.id === itemId);
    if (idx === -1) return null;
    const nextItem = fn(turn.items[idx]);
    if (!nextItem || nextItem === turn.items[idx]) return null;
    const items = turn.items.slice();
    items[idx] = nextItem;
    return { ...turn, items };
  });
}

function replaceTurn(
  thread: ThreadResource,
  turn: TurnResource,
): ThreadResource {
  const idx = thread.turns.findIndex((t) => t.id === turn.id);
  if (idx === -1) return { ...thread, turns: [...thread.turns, turn] };
  const turns = thread.turns.slice();
  turns[idx] = turn;
  return { ...thread, turns };
}

function setDetail(
  details: ItemResource["details"],
  label: string,
  value: string,
): ItemResource["details"] {
  const list = details ? details.slice() : [];
  const idx = list.findIndex((d) => d.label === label);
  if (idx === -1) list.push({ label, value });
  else list[idx] = { label, value };
  return list;
}

function mapWireFileChange(change: WireFileChange): FileChangeResource {
  const kind = ["add", "delete", "update"].includes(change.kind.type)
    ? change.kind.type
    : "unknown";
  const movePath = kind === "update" ? change.kind.movePath : undefined;
  return { path: change.path, kind, diff: change.diff, movePath };
}

function fileChangeSummary(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}
