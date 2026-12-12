import type {
  FileChangeResource,
  ItemDetailResource,
  ItemKind,
  ItemResource,
  SelectedSkill,
  SkillReference,
  ThreadResource,
  ThreadHistoryPageResource,
  ThreadSummaryListResource,
  ThreadSummaryResource,
  TurnAttachment,
  TurnInputResource,
  TurnResource,
  TurnStartResource,
  VisibleSkill,
} from "./contracts";

const MAXIMUM_TIMESTAMP = 8_640_000_000_000_000;
const ITEM_KINDS: readonly ItemKind[] = [
  "userMessage",
  "hookPrompt",
  "agentMessage",
  "reasoning",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "userInput",
  "collabAgentToolCall",
  "subAgentActivity",
  "webSearch",
  "plan",
  "imageView",
  "sleep",
  "imageGeneration",
  "reviewMode",
  "contextCompaction",
  "error",
  "unknown",
];

export function decodeThreadResource(value: unknown): ThreadResource {
  const root = exact(
    value,
    ["id", "name", "preview", "ephemeral", "modelProvider", "cwd", "turns"],
    ["model", "reasoningEffort", "threadSource", "updatedAt", "recencyAt"],
  );
  const turns = array(root.turns, 10_000).map(decodeTurnResource);
  const updatedAt = optionalTimestamp(root.updatedAt);
  const recencyAt = optionalTimestamp(root.recencyAt);
  unique(turns.map((turn) => turn.id));
  return {
    id: id(root.id),
    name: nullableText(root.name, 1_000),
    preview: text(root.preview, 100_000),
    ephemeral: boolean(root.ephemeral),
    modelProvider: boundedString(root.modelProvider, 100),
    ...(root.model === undefined
      ? {}
      : { model: boundedString(root.model, 500) }),
    ...(root.reasoningEffort === undefined
      ? {}
      : {
          reasoningEffort: oneOf(root.reasoningEffort, [
            "none",
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
          ] as const),
        }),
    cwd: string(root.cwd, 32_768),
    ...(root.threadSource === undefined
      ? {}
      : { threadSource: boundedString(root.threadSource, 1_000) }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(recencyAt === undefined ? {} : { recencyAt }),
    turns,
  };
}

export function decodeThreadHistoryPageResource(
  value: unknown,
): ThreadHistoryPageResource {
  const candidate =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  if (candidate !== null && !("representation" in candidate)) {
    const thread = decodeThreadResource(value);
    return {
      representation: "history.v1",
      thread,
      nextCursor: null,
      activeTurnId:
        [...thread.turns].reverse().find((turn) => turn.state === "inProgress")
          ?.id ?? null,
    };
  }
  const root = exact(value, [
    "representation",
    "thread",
    "nextCursor",
    "activeTurnId",
  ]);
  oneOf(root.representation, ["history.v1"] as const);
  const thread = decodeThreadResource(root.thread);
  const activeTurnId =
    root.activeTurnId === null ? null : id(root.activeTurnId);
  return {
    representation: "history.v1",
    thread,
    nextCursor: nullableCursor(root.nextCursor),
    activeTurnId,
  };
}

export function decodeThreadSummaryListResource(
  value: unknown,
): ThreadSummaryListResource {
  const candidate =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const legacy = candidate !== null && !("representation" in candidate);
  const root = legacy
    ? exact(value, ["data", "nextCursor"])
    : exact(value, ["representation", "data", "nextCursor"]);
  if (!legacy) oneOf(root.representation, ["summary.v1"] as const);
  const data = array(root.data, 50_000).map(
    legacy ? decodeLegacyThreadSummary : decodeThreadSummaryResource,
  );
  unique(data.map((thread) => thread.id));
  return {
    representation: "summary.v1",
    data,
    nextCursor: nullableCursor(root.nextCursor),
  };
}

function decodeLegacyThreadSummary(value: unknown): ThreadSummaryResource {
  return threadSummary(decodeThreadResource(value));
}

function decodeThreadSummaryResource(value: unknown): ThreadSummaryResource {
  const root = exact(
    value,
    ["id", "name", "preview", "ephemeral", "modelProvider", "cwd"],
    ["model", "reasoningEffort", "threadSource", "updatedAt", "recencyAt"],
  );
  return threadSummary(decodeThreadResource({ ...root, turns: [] }));
}

function threadSummary(thread: ThreadResource): ThreadSummaryResource {
  return {
    id: thread.id,
    name: thread.name,
    preview: thread.preview,
    ephemeral: thread.ephemeral,
    modelProvider: thread.modelProvider,
    ...(thread.model === undefined ? {} : { model: thread.model }),
    ...(thread.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: thread.reasoningEffort }),
    cwd: thread.cwd,
    ...(thread.threadSource === undefined
      ? {}
      : { threadSource: thread.threadSource }),
    ...(thread.updatedAt === undefined ? {} : { updatedAt: thread.updatedAt }),
    ...(thread.recencyAt === undefined ? {} : { recencyAt: thread.recencyAt }),
  };
}

export function decodeTurnStartResource(value: unknown): TurnStartResource {
  const root = exact(
    value,
    ["clientRequestId", "threadId", "turnId", "presentation"],
    ["input"],
  );
  const clientRequestId = id(root.clientRequestId);
  const input =
    root.input === undefined ? undefined : decodeTurnInput(root.input);
  if (input && input.clientRequestId !== clientRequestId) invalid();
  return {
    clientRequestId,
    threadId: id(root.threadId),
    turnId: id(root.turnId),
    presentation: decodePresentation(root.presentation),
    ...(input === undefined ? {} : { input }),
  };
}

function decodeTurnResource(value: unknown): TurnResource {
  const root = exact(
    value,
    ["id", "state", "items"],
    ["input", "startedAt", "completedAt", "durationMs", "errorMessage"],
  );
  const startedAt = optionalTimestamp(root.startedAt);
  const completedAt = optionalTimestamp(root.completedAt);
  const items = array(root.items, 100_000).map(decodeItemResource);
  if (
    startedAt !== undefined &&
    completedAt !== undefined &&
    completedAt < startedAt
  )
    invalid();
  unique(items.map((item) => item.id));
  return {
    id: id(root.id),
    state: oneOf(root.state, [
      "inProgress",
      "completed",
      "interrupted",
      "failed",
    ] as const),
    items,
    ...(root.input === undefined ? {} : { input: decodeTurnInput(root.input) }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(root.durationMs === undefined
      ? {}
      : { durationMs: nonNegativeInteger(root.durationMs) }),
    ...(root.errorMessage === undefined
      ? {}
      : { errorMessage: text(root.errorMessage, 100_000) }),
  };
}

function decodeItemResource(value: unknown): ItemResource {
  const root = exact(
    value,
    ["id", "kind", "state"],
    [
      "text",
      "reasoningSummary",
      "reasoningContent",
      "command",
      "cwd",
      "output",
      "exitCode",
      "inputSummary",
      "errorMessage",
      "willRetry",
      "details",
      "fileChanges",
      "progressMessages",
      "terminalInteractionCount",
      "toolNamespace",
      "toolName",
      "toolSuccess",
      "webSearchAction",
      "webSearchQueries",
      "webSearchUrl",
      "webSearchPattern",
      "durationMs",
      "activityStatus",
      "savedPath",
      "resultAvailable",
      "diagnosticCode",
      "errorKind",
      "errorStatusCode",
    ],
  );
  for (const key of [
    "text",
    "command",
    "output",
    "inputSummary",
    "errorMessage",
    "webSearchPattern",
  ] as const) {
    if (root[key] !== undefined) text(root[key], 1_000_000);
  }
  for (const key of [
    "cwd",
    "toolNamespace",
    "toolName",
    "webSearchUrl",
    "activityStatus",
    "savedPath",
    "diagnosticCode",
    "errorKind",
  ] as const) {
    if (root[key] !== undefined) string(root[key], 1_000_000);
  }
  for (const key of [
    "reasoningSummary",
    "reasoningContent",
    "progressMessages",
    "webSearchQueries",
  ] as const) {
    if (root[key] !== undefined) textArray(root[key], 100_000, 1_000_000);
  }
  if (root.exitCode !== undefined) integer(root.exitCode);
  if (root.errorStatusCode !== undefined)
    nonNegativeInteger(root.errorStatusCode);
  if (root.durationMs !== undefined) nonNegativeInteger(root.durationMs);
  if (root.terminalInteractionCount !== undefined) {
    nonNegativeInteger(root.terminalInteractionCount);
  }
  if (root.toolSuccess !== undefined) boolean(root.toolSuccess);
  if (root.resultAvailable !== undefined) boolean(root.resultAvailable);
  if (root.willRetry !== undefined) boolean(root.willRetry);
  if (root.webSearchAction !== undefined) {
    oneOf(root.webSearchAction, [
      "search",
      "openPage",
      "findInPage",
      "other",
    ] as const);
  }
  if (root.details !== undefined)
    array(root.details, 100_000).map(decodeDetail);
  if (root.fileChanges !== undefined)
    array(root.fileChanges, 100_000).map(decodeFileChange);
  id(root.id);
  oneOf(root.kind, ITEM_KINDS);
  oneOf(root.state, ["streaming", "completed"] as const);
  return root as unknown as ItemResource;
}

function decodeDetail(value: unknown): ItemDetailResource {
  const root = exact(value, ["label", "value"]);
  return {
    label: text(root.label, 10_000),
    value: text(root.value, 1_000_000),
  };
}

function decodeFileChange(value: unknown): FileChangeResource {
  const root = exact(value, ["path", "kind", "diff"], ["movePath"]);
  return {
    path: string(root.path, 32_768),
    kind: boundedString(root.kind, 100),
    diff: text(root.diff, 5_000_000),
    ...(root.movePath === undefined
      ? {}
      : { movePath: string(root.movePath, 32_768) }),
  };
}

function decodeTurnInput(value: unknown): TurnInputResource {
  const root = exact(value, ["clientRequestId", "attachments"]);
  return {
    clientRequestId: id(root.clientRequestId),
    attachments: array(root.attachments, 32).map(decodeAttachment),
  };
}

function decodeAttachment(value: unknown): TurnAttachment {
  const root = exact(
    value,
    ["name", "path", "kind"],
    ["entryKind", "previewUrl", "draftRole", "files"],
  );
  return {
    name: string(root.name, 32_768),
    path: string(root.path, 32_768),
    kind: oneOf(root.kind, ["file", "image"] as const),
    ...(root.entryKind === undefined
      ? {}
      : { entryKind: oneOf(root.entryKind, ["file", "directory"] as const) }),
    ...(root.previewUrl === undefined
      ? {}
      : { previewUrl: string(root.previewUrl, 1_000_000) }),
    ...(root.draftRole === undefined
      ? {}
      : { draftRole: oneOf(root.draftRole, ["imageEditTarget"] as const) }),
    ...(root.files === undefined
      ? {}
      : { files: array(root.files, 32).map(decodeAttachment) }),
  };
}

function decodePresentation(value: unknown): TurnStartResource["presentation"] {
  const root = exact(value, ["visibleSkills", "selectedSkills"]);
  const visibleSkills = array(root.visibleSkills, 10_000).map(
    decodeVisibleSkill,
  );
  const selectedSkills = array(root.selectedSkills, 10_000).map(
    decodeSelectedSkill,
  );
  unique(visibleSkills.map(skillKey));
  unique(selectedSkills.map(skillKey));
  return { visibleSkills, selectedSkills };
}

function decodeVisibleSkill(value: unknown): VisibleSkill {
  const root = exact(value, ["id", "version", "displayName"]);
  return {
    id: id(root.id),
    version: boundedString(root.version, 500),
    displayName: boundedString(root.displayName, 1_000),
  };
}

function decodeSelectedSkill(value: unknown): SelectedSkill {
  const root = exact(value, ["id", "version", "displayName", "source"]);
  return {
    ...decodeVisibleSkill({
      id: root.id,
      version: root.version,
      displayName: root.displayName,
    }),
    source: boundedString(root.source, 1_000),
  };
}

function skillKey(skill: SkillReference): string {
  return `${skill.id}\0${skill.version}`;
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
    required.some((key) => !(key in root)) ||
    Object.keys(root).some((key) => !allowed.has(key))
  )
    invalid();
  return root;
}

function array(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid();
  return value;
}

function id(value: unknown): string {
  return boundedString(value, 512);
}

function boundedString(value: unknown, maximum: number): string {
  const result = string(value, maximum);
  if (result.length === 0) invalid();
  return result;
}

function nullableText(value: unknown, maximum: number): string | null {
  if (value === null) return null;
  const result = text(value, maximum);
  if (result.length === 0) invalid();
  return result;
}

function nullableCursor(value: unknown): string | null {
  return value === null ? null : boundedString(value, 4_096);
}

function string(value: unknown, maximum: number): string {
  const result = text(value, maximum);
  if (result.includes("\0")) invalid();
  return result;
}

// Content may contain terminal/PDF control characters; rendering owns their display.
// Identifiers, paths, and other structured strings still use the NUL-free validator.
function text(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length > maximum) invalid();
  return value;
}

function textArray(
  value: unknown,
  maximum: number,
  maximumString: number,
): string[] {
  return array(value, maximum).map((entry) => text(entry, maximumString));
}

function optionalTimestamp(value: unknown): number | undefined {
  if (value === undefined) return undefined;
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

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalid();
  return value;
}

function oneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) invalid();
  return value as T;
}

function unique(values: string[]): void {
  if (new Set(values).size !== values.length) invalid();
}

function invalid(): never {
  throw new Error("Invalid conversation response contract.");
}
