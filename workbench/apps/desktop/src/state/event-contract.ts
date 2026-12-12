import type {
  AccountUsageResource,
  ContextUsageResource,
  EventEnvelope,
  PendingInteraction,
  ProductState,
  ThreadResource,
} from "../local-backend/contracts";
import {
  decodeAccountSnapshot,
  decodeAccountUsageResource,
} from "../local-backend/contracts";
import { decodeThreadResource } from "../local-backend/conversation-contracts";
import { decodeMeetingTranscriptionResource } from "../local-backend/client/runtime-client";
import { decodeSettingsResource } from "../local-backend/client/settings-client";
import { decodeTransferStationSnapshot } from "../local-backend/transfer-station";
import { decodeCompanyUpdateStatusResource } from "../local-backend/selected-channel/followed-companies/contracts";
import { decodeRssSyncStatus } from "../local-backend/selected-channel/rss/contracts";
import { decodeWechatRefreshStatus } from "../local-backend/selected-channel/wechat";

export type EventConsumer =
  | "automation"
  | "integration"
  | "meeting"
  | "recovery"
  | "researchRepository"
  | "rootProjection"
  | "selectedChannel"
  | "settings"
  | "transferStation"
  | "workspace";

interface EventContractEntry {
  consumer: EventConsumer;
  decode: (payload: unknown) => unknown;
}

export interface ThreadUpdatedIdentity {
  threadId: string;
  turnId: string;
}

export type ThreadUpdatedPayload = ThreadResource | ThreadUpdatedIdentity;

export interface AccountUsageUpdatedPayload {
  accountEpoch: number;
  usage: AccountUsageResource;
}

const passthrough = (payload: unknown): unknown => payload;

export const EVENT_CONTRACT_REGISTRY = {
  "account.updated": entry("rootProjection", decodeAccountSnapshot),
  "account.usageUpdated": entry("rootProjection", decodeAccountUsageUpdated),
  "automation.updated": entry("automation", passthrough),
  "automation.run.updated": entry("automation", passthrough),
  "catalog.updated": entry("settings", decodeCatalogUpdated),
  "integrations.updated": entry("integration", decodeIntegrationUpdated),
  "interaction.updated": entry("rootProjection", decodeInteractionUpdated),
  "legacyHistory.claimed": entry("recovery", decodeLegacyHistoryClaimed),
  "meeting.updated": entry("meeting", decodeMeetingUpdated),
  "meetingTranscription.updated": entry(
    "rootProjection",
    decodeMeetingTranscriptionResource,
  ),
  "researchRepository.brokerReports.downloadProgress": entry(
    "researchRepository",
    decodeDownloadProgress,
  ),
  "researchRepository.brokerReports.openProgress": entry(
    "researchRepository",
    decodeOpenProgress,
  ),
  "runtime.resyncRequired": entry("rootProjection", passthrough),
  "runtime.stateChanged": entry("rootProjection", decodeRuntimeStateChanged),
  "selectedChannel.followedCompanies.progress": entry(
    "selectedChannel",
    decodeCompanyUpdateStatusResource,
  ),
  "selectedChannel.followedCompanies.updated": entry(
    "selectedChannel",
    passthrough,
  ),
  "selectedChannel.rss.syncProgress": entry(
    "selectedChannel",
    decodeRssSyncStatus,
  ),
  "selectedChannel.rss.updated": entry("selectedChannel", decodeRssSyncStatus),
  "selectedChannel.wechat.refreshProgress": entry(
    "selectedChannel",
    decodeWechatRefreshStatus,
  ),
  "selectedChannel.wechat.subscriptionOperationsUpdated": entry(
    "selectedChannel",
    decodeWechatSubscriptionIds("operationIds", "wsi_"),
  ),
  "selectedChannel.wechat.subscriptionNotificationsUpdated": entry(
    "selectedChannel",
    decodeWechatSubscriptionIds("notificationIds", "wxn_"),
  ),
  "selectedChannel.wechat.updated": entry("selectedChannel", passthrough),
  "settings.updated": entry("settings", decodeSettingsResource),
  "thread.archived": entry("rootProjection", decodeThreadIdentity),
  "thread.compactionChanged": entry(
    "rootProjection",
    decodeThreadCompactionChanged,
  ),
  "thread.contextUsageUpdated": entry(
    "rootProjection",
    decodeThreadContextUsage,
  ),
  "thread.unarchived": entry("rootProjection", decodeThreadIdentity),
  "thread.updated": entry("rootProjection", decodeThreadUpdatedPayload),
  "transferStation.updated": entry(
    "transferStation",
    decodeTransferStationSnapshot,
  ),
  "workspace.updated": entry("workspace", decodeWorkspaceUpdated),
} as const satisfies Record<string, EventContractEntry>;

function decodeWechatSubscriptionIds(key: string, prefix: string) {
  return (payload: unknown): unknown => {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new EventContractError();
    }
    const record = payload as Record<string, unknown>;
    const keys = Object.keys(record);
    const ids = record[key];
    if (
      keys.length !== 2
      || !keys.includes("accountEpoch")
      || !keys.includes(key)
      || !Number.isSafeInteger(record.accountEpoch)
      || (record.accountEpoch as number) < 0
      || !Array.isArray(ids)
      || ids.length > 100
      || ids.some((id) => (
        typeof id !== "string"
        || !id.startsWith(prefix)
        || id.length < prefix.length + 16
        || id.length > prefix.length + 64
        || !/^[A-Za-z0-9_-]+$/u.test(id.slice(prefix.length))
      ))
    ) {
      throw new EventContractError();
    }
    return payload;
  };
}

export type KnownEventKind = keyof typeof EVENT_CONTRACT_REGISTRY;

export class EventContractError extends Error {
  constructor(
    readonly recoverySequence?: number,
    readonly compatibilityFailure = false,
  ) {
    super("Cata Local Backend returned an invalid event payload.");
    this.name = "EventContractError";
  }
}

export function decodeEventEnvelope(value: unknown): EventEnvelope {
  const root = record(value);
  if (
    !nonEmptyString(root.serviceInstanceId)
    || !nonNegativeSafeInteger(root.sequence)
    || !nonNegativeSafeInteger(root.revision)
    || !nonEmptyString(root.kind)
    || !("payload" in root)
  ) invalid();
  const kind = root.kind;
  const contract = EVENT_CONTRACT_REGISTRY[kind as KnownEventKind];
  let payload = root.payload;
  if (contract) {
    try {
      payload = contract.decode(payload);
    } catch {
      throw new EventContractError(root.sequence, true);
    }
  }
  return {
    serviceInstanceId: root.serviceInstanceId,
    sequence: root.sequence,
    revision: root.revision,
    kind,
    payload,
  };
}

export function isKnownEventKind(kind: string): kind is KnownEventKind {
  return Object.hasOwn(EVENT_CONTRACT_REGISTRY, kind);
}

function entry(
  consumer: EventConsumer,
  decode: (payload: unknown) => unknown,
): EventContractEntry {
  return { consumer, decode };
}

function decodeLegacyHistoryClaimed(
  value: unknown,
): { schemaVersion: 1; resourceCount: number } {
  const root = record(value);
  if (
    Object.keys(root).length !== 2
    || root.schemaVersion !== 1
    || !positiveSafeInteger(root.resourceCount)
  ) invalid();
  return { schemaVersion: 1, resourceCount: root.resourceCount };
}

function decodeAccountUsageUpdated(value: unknown): AccountUsageUpdatedPayload {
  const root = record(value);
  if (!nonNegativeSafeInteger(root.accountEpoch)) invalid();
  return {
    accountEpoch: root.accountEpoch,
    usage: decodeAccountUsageResource(root.usage),
  };
}

function positiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function decodeThreadUpdatedPayload(value: unknown): ThreadUpdatedPayload {
  const root = record(value);
  if (Object.hasOwn(root, "threadId")) return decodeExactThreadUpdatedIdentity(root);
  return decodeAdditiveThreadResource(root);
}

function decodeExactThreadUpdatedIdentity(
  root: Record<string, unknown>,
): ThreadUpdatedIdentity {
  if (
    Object.keys(root).length !== 2
    || !nonEmptyString(root.threadId)
    || !nonEmptyString(root.turnId)
  ) invalid();
  return { threadId: root.threadId, turnId: root.turnId };
}

function decodeAdditiveThreadResource(value: unknown): ThreadResource {
  return decodeThreadResource(sanitizeThread(value));
}

export function threadUpdatedPayloadId(payload: ThreadUpdatedPayload): string {
  return "threadId" in payload ? payload.threadId : payload.id;
}

function sanitizeThread(value: unknown): Record<string, unknown> {
  const root = record(value);
  return {
    ...pick(root, ["id", "name", "preview", "ephemeral", "modelProvider", "cwd"]),
    ...pickOptional(root, [
      "model",
      "reasoningEffort",
      "threadSource",
      "updatedAt",
      "recencyAt",
    ]),
    turns: array(root.turns).map(sanitizeTurn),
  };
}

function sanitizeTurn(value: unknown): Record<string, unknown> {
  const root = record(value);
  return {
    ...pick(root, ["id", "state"]),
    ...pickOptional(root, ["startedAt", "completedAt", "durationMs", "errorMessage"]),
    ...(root.input === undefined ? {} : { input: sanitizeTurnInput(root.input) }),
    items: array(root.items).map(sanitizeItem),
  };
}

function sanitizeTurnInput(value: unknown): Record<string, unknown> {
  const root = record(value);
  return {
    clientRequestId: root.clientRequestId,
    attachments: array(root.attachments).map(sanitizeAttachment),
  };
}

function sanitizeAttachment(value: unknown): Record<string, unknown> {
  const root = record(value);
  return {
    ...pick(root, ["name", "path", "kind"]),
    ...pickOptional(root, ["entryKind", "previewUrl", "draftRole"]),
    ...(root.files === undefined
      ? {}
      : { files: array(root.files).map(sanitizeAttachment) }),
  };
}

const ITEM_OPTIONAL_FIELDS = [
  "text", "reasoningSummary", "reasoningContent", "command", "cwd", "output",
  "exitCode", "inputSummary", "errorMessage", "willRetry", "progressMessages",
  "terminalInteractionCount", "toolNamespace", "toolName", "toolSuccess",
  "webSearchAction", "webSearchQueries", "webSearchUrl", "webSearchPattern",
  "durationMs", "activityStatus", "savedPath", "resultAvailable", "diagnosticCode",
  "errorKind", "errorStatusCode",
] as const;

function sanitizeItem(value: unknown): Record<string, unknown> {
  const root = record(value);
  return {
    ...pick(root, ["id", "kind", "state"]),
    ...pickOptional(root, ITEM_OPTIONAL_FIELDS),
    ...(root.details === undefined
      ? {}
      : { details: array(root.details).map((detail) => pick(record(detail), ["label", "value"])) }),
    ...(root.fileChanges === undefined
      ? {}
      : {
          fileChanges: array(root.fileChanges).map((change) => {
            const candidate = record(change);
            return {
              ...pick(candidate, ["path", "kind", "diff"]),
              ...pickOptional(candidate, ["movePath"]),
            };
          }),
        }),
  };
}

function decodeThreadIdentity(value: unknown): { threadId: string } {
  const root = record(value);
  if (!nonEmptyString(root.threadId)) invalid();
  return { threadId: root.threadId };
}

function decodeThreadCompactionChanged(
  value: unknown,
): { threadId: string; compacting: boolean } {
  const root = record(value);
  if (!nonEmptyString(root.threadId) || typeof root.compacting !== "boolean") invalid();
  return { threadId: root.threadId, compacting: root.compacting };
}

function decodeThreadContextUsage(
  value: unknown,
): { threadId: string; usage: ContextUsageResource } {
  const root = record(value);
  if (!nonEmptyString(root.threadId)) invalid();
  return { threadId: root.threadId, usage: decodeContextUsage(root.usage) };
}

function decodeContextUsage(value: unknown): ContextUsageResource {
  const root = record(value);
  if (!safeInteger(root.activeContextTokens) || !safeInteger(root.autoCompactScopeTokens)) invalid();
  for (const key of [
    "autoCompactScopeLimit",
    "fullContextWindowLimit",
    "tokensUntilCompaction",
  ] as const) {
    if (root[key] !== undefined && !safeInteger(root[key])) invalid();
  }
  return {
    activeContextTokens: root.activeContextTokens,
    autoCompactScopeTokens: root.autoCompactScopeTokens,
    ...pickOptional(root, [
      "autoCompactScopeLimit",
      "fullContextWindowLimit",
      "tokensUntilCompaction",
    ]),
  } as ContextUsageResource;
}

function decodeInteractionUpdated(
  value: unknown,
): { data: PendingInteraction[] } {
  const root = record(value);
  return { data: array(root.data).map(decodeInteraction) };
}

function decodeInteraction(value: unknown): PendingInteraction {
  const root = record(value);
  if (
    !nonEmptyString(root.id)
    || !nonNegativeSafeInteger(root.expiresAtMs)
    || !isInteractionKind(root.kind)
    || !nonEmptyString(root.threadId)
  ) invalid();
  for (const key of [
    "turnId", "itemId", "command", "cwd", "reason", "grantRoot", "serverName",
    "message", "url",
  ] as const) {
    if (root[key] !== undefined && typeof root[key] !== "string") invalid();
  }
  for (const key of ["requestedNetwork", "elicitationRenderable"] as const) {
    if (root[key] !== undefined && typeof root[key] !== "boolean") invalid();
  }
  if (root.elicitationMode !== undefined && !isElicitationMode(root.elicitationMode)) invalid();
  const questions = root.questions === undefined
    ? undefined
    : array(root.questions).map(decodeUserInputQuestion);
  const readPaths = root.readPaths === undefined
    ? undefined
    : decodeStringArray(root.readPaths);
  const writePaths = root.writePaths === undefined
    ? undefined
    : decodeStringArray(root.writePaths);
  const elicitationFields = root.elicitationFields === undefined
    ? undefined
    : array(root.elicitationFields).map(decodeElicitationField);
  const approvalChoices = root.approvalChoices === undefined
    ? undefined
    : array(root.approvalChoices).map(decodeApprovalChoice);
  return {
    ...root,
    id: root.id,
    expiresAtMs: root.expiresAtMs,
    kind: root.kind,
    threadId: root.threadId,
    ...(questions === undefined ? {} : { questions }),
    ...(readPaths === undefined ? {} : { readPaths }),
    ...(writePaths === undefined ? {} : { writePaths }),
    ...(elicitationFields === undefined ? {} : { elicitationFields }),
    ...(approvalChoices === undefined ? {} : { approvalChoices }),
  } as PendingInteraction;
}

function decodeUserInputQuestion(
  value: unknown,
): NonNullable<PendingInteraction["questions"]>[number] {
  const root = record(value);
  if (
    typeof root.id !== "string"
    || typeof root.header !== "string"
    || typeof root.question !== "string"
    || typeof root.isOther !== "boolean"
    || typeof root.isSecret !== "boolean"
  ) invalid();
  const options = root.options === undefined
    ? undefined
    : array(root.options).map((option) => {
      const candidate = record(option);
      if (typeof candidate.label !== "string" || typeof candidate.description !== "string") {
        invalid();
      }
      return { ...candidate, label: candidate.label, description: candidate.description };
    });
  return {
    ...root,
    id: root.id,
    header: root.header,
    question: root.question,
    isOther: root.isOther,
    isSecret: root.isSecret,
    ...(options === undefined ? {} : { options }),
  };
}

function decodeElicitationField(
  value: unknown,
): NonNullable<PendingInteraction["elicitationFields"]>[number] {
  const root = record(value);
  if (
    typeof root.id !== "string"
    || typeof root.title !== "string"
    || (root.description !== undefined && typeof root.description !== "string")
    || typeof root.required !== "boolean"
    || !isElicitationFieldKind(root.kind)
    || (root.format !== undefined && !isElicitationFormat(root.format))
  ) invalid();
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (root[key] !== undefined && !nonNegativeSafeInteger(root[key])) invalid();
  }
  for (const key of ["minimum", "maximum"] as const) {
    if (root[key] !== undefined && !finiteNumber(root[key])) invalid();
  }
  const options = root.options === undefined
    ? []
    : array(root.options).map((option) => {
      const candidate = record(option);
      if (typeof candidate.value !== "string" || typeof candidate.label !== "string") invalid();
      return { ...candidate, value: candidate.value, label: candidate.label };
    });
  return {
    ...root,
    id: root.id,
    title: root.title,
    required: root.required,
    kind: root.kind,
    options,
  } as NonNullable<PendingInteraction["elicitationFields"]>[number];
}

function decodeApprovalChoice(
  value: unknown,
): NonNullable<PendingInteraction["approvalChoices"]>[number] {
  const root = record(value);
  if (
    !isApprovalDecision(root.id)
    || typeof root.label !== "string"
    || (root.persistenceScope !== undefined && !isPersistenceScope(root.persistenceScope))
  ) invalid();
  const persistenceMatch = root.persistenceMatch === undefined
    ? undefined
    : decodePersistenceMatch(root.persistenceMatch);
  return {
    ...root,
    id: root.id,
    label: root.label,
    ...(persistenceMatch === undefined ? {} : { persistenceMatch }),
  } as NonNullable<PendingInteraction["approvalChoices"]>[number];
}

function decodePersistenceMatch(
  value: unknown,
): NonNullable<
  NonNullable<PendingInteraction["approvalChoices"]>[number]["persistenceMatch"]
> {
  const root = record(value);
  if (root.type === "execPolicy") {
    return { ...root, type: "execPolicy", pattern: decodeStringArray(root.pattern) };
  }
  if (
    root.type === "networkPolicy"
    && typeof root.host === "string"
    && (root.action === "allow" || root.action === "deny")
  ) {
    return { ...root, type: "networkPolicy", host: root.host, action: root.action };
  }
  invalid();
}

function decodeStringArray(value: unknown): string[] {
  return array(value).map((item) => {
    if (typeof item !== "string") invalid();
    return item;
  });
}

function isElicitationMode(value: unknown): value is NonNullable<PendingInteraction["elicitationMode"]> {
  return value === "form" || value === "openAiForm" || value === "url";
}

function isElicitationFieldKind(
  value: unknown,
): value is NonNullable<PendingInteraction["elicitationFields"]>[number]["kind"] {
  return value === "text"
    || value === "number"
    || value === "integer"
    || value === "boolean"
    || value === "select"
    || value === "multiSelect";
}

function isElicitationFormat(
  value: unknown,
): value is NonNullable<
  NonNullable<PendingInteraction["elicitationFields"]>[number]["format"]
> {
  return value === "email" || value === "uri" || value === "date" || value === "date-time";
}

function isApprovalDecision(
  value: unknown,
): value is NonNullable<PendingInteraction["approvalChoices"]>[number]["id"] {
  return value === "accept"
    || value === "acceptForSession"
    || value === "acceptWithExecpolicyAmendment"
    || value === "applyNetworkPolicyAmendment"
    || value === "decline"
    || value === "cancel";
}

function isPersistenceScope(
  value: unknown,
): value is NonNullable<
  NonNullable<PendingInteraction["approvalChoices"]>[number]["persistenceScope"]
> {
  return value === "execPolicy" || value === "networkPolicy";
}

function isInteractionKind(value: unknown): value is PendingInteraction["kind"] {
  return value === "commandApproval"
    || value === "fileApproval"
    || value === "userInput"
    || value === "permissionApproval"
    || value === "mcpElicitation";
}

function decodeRuntimeStateChanged(value: unknown): { state: ProductState } {
  const root = record(value);
  const state = root.state === "starting" ? "booting" : root.state;
  if (!isProductState(state)) invalid();
  return { state };
}

function isProductState(value: unknown): value is ProductState {
  return value === "booting"
    || value === "signedOut"
    || value === "inviteRequired"
    || value === "expired"
    || value === "revoked"
    || value === "switching"
    || value === "ready"
    || value === "degraded"
    || value === "fatal";
}

function decodeDownloadProgress(value: unknown): Record<string, unknown> {
  return decodeProgress(value, false);
}

function decodeOpenProgress(value: unknown): Record<string, unknown> {
  return decodeProgress(value, true);
}

function decodeProgress(value: unknown, requiresLoadId: boolean): Record<string, unknown> {
  const root = record(value);
  if (
    !nonEmptyString(root.reportId)
    || (requiresLoadId && !nonEmptyString(root.loadId))
    || !nonNegativeSafeInteger(root.receivedBytes)
    || !nonNegativeSafeInteger(root.totalBytes)
    || root.totalBytes <= 0
    || root.receivedBytes > root.totalBytes
  ) invalid();
  return {
    ...(requiresLoadId ? { loadId: root.loadId } : {}),
    reportId: root.reportId,
    receivedBytes: root.receivedBytes,
    totalBytes: root.totalBytes,
  };
}

function decodeIntegrationUpdated(value: unknown): Record<string, unknown> {
  const root = record(value);
  if (
    root.scope === "plugin"
    || root.scope === "skill"
    || root.scope === "mcp"
    || root.scope === "mcpOauth"
  ) return root;
  if (
    (root.scope === "skillDefaults" || root.scope === "pluginGrants")
    && nonEmptyString(root.threadId)
  ) return root;
  invalid();
}

function decodeWorkspaceUpdated(value: unknown): Record<string, unknown> {
  const root = record(value);
  if (root.scope === "project" && nonEmptyString(root.projectId)) return root;
  if (
    root.scope === "task"
    && nonEmptyString(root.taskId)
    && (root.projectId === undefined || nonEmptyString(root.projectId))
  ) return root;
  if (root.scope === "placement" && nonEmptyString(root.threadId)) return root;
  invalid();
}

function decodeCatalogUpdated(value: unknown): Record<string, unknown> {
  const root = record(value);
  if (!nonEmptyString(root.providerId)) invalid();
  return root;
}

function decodeMeetingUpdated(value: unknown): Record<string, unknown> {
  const root = record(value);
  if (!nonEmptyString(root.meetingId)) invalid();
  return root;
}

function pick(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, source[key]]));
}

function pickOptional(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]),
  );
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) invalid();
  return value;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return safeInteger(value) && value >= 0;
}

function invalid(recoverySequence?: number): never {
  throw new EventContractError(recoverySequence);
}
