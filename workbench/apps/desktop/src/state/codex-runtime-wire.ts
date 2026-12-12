import type {
  FileChangeResource,
  ItemDetailResource,
  ItemKind,
  ItemResource,
  ItemState,
  TurnState,
  WebSearchActionKind,
} from "../local-backend/contracts";

/**
 * A raw Agent Runtime wire "item" from the legacy app-server v2 protocol, as it appears in the `item`
 * field of `item/started` / `item/completed` notification params.
 *
 * This module collapses the three-stage backend pipeline
 * (wire JSON -> ItemSnapshot -> ItemView -> ItemResource) into a single pure
 * function. It mirrors:
 *   - crates/protocol/src/conversation.rs   (RawItem deserialize + helpers)
 *   - crates/projections/src/store.rs       (item_view shaping)
 *   - crates/core-service/src/mapping.rs     (ItemView -> ItemResource rename)
 */
export type WireItem = { id: string; type: string } & Record<string, unknown>;

type ExecStatus =
  "inProgress" | "completed" | "failed" | "declined" | "unknown";

// -- primitive accessors ----------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optStr(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optNum(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function optBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function anyArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// -- text bounding / sanitization (ported from conversation.rs) --------------

const MAX_DISPLAY_CHARS = 8_000;
const TRUNCATION_MARKER = "\n[truncated]";

function boundedText(value: string): string {
  // NOTE: Rust counts Unicode scalar values via chars().count(); Array.from
  // iterates by code point, which matches for all realistic payloads.
  const chars = Array.from(value);
  if (chars.length <= MAX_DISPLAY_CHARS) {
    return value;
  }
  const contentLimit = MAX_DISPLAY_CHARS - Array.from(TRUNCATION_MARKER).length;
  return chars.slice(0, contentLimit).join("") + TRUNCATION_MARKER;
}

function valueName(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (isObject(value)) {
    return typeof value.type === "string" ? value.type : "unknown";
  }
  return "unknown";
}

function executionStatus(value: unknown): ExecStatus {
  switch (valueName(value)) {
    case "inProgress":
      return "inProgress";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "declined":
      return "declined";
    default:
      return "unknown";
  }
}

function normalizeAsciiKey(key: string): string {
  let normalized = "";
  for (const character of key) {
    if (/[A-Za-z0-9]/.test(character)) {
      normalized += character.toLowerCase();
    }
  }
  return normalized;
}

const SENSITIVE_KEY_PARTS = [
  "password",
  "secret",
  "token",
  "authorization",
  "authkey",
  "apikey",
  "credential",
  "cookie",
];

function sensitiveJsonKey(key: string): boolean {
  const normalized = normalizeAsciiKey(key);
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part));
}

function isMcpMediaType(value: string): boolean {
  const lowered = value.toLowerCase();
  return lowered === "image" || lowered === "audio" || lowered === "blob";
}

function isMcpPayloadKey(key: string): boolean {
  const normalized = normalizeAsciiKey(key);
  return (
    normalized === "data" ||
    normalized === "blob" ||
    normalized === "bytes" ||
    normalized === "base64" ||
    normalized === "image" ||
    normalized === "imageurl" ||
    normalized === "audio"
  );
}

function isDataUrl(value: string): boolean {
  return value.slice(0, 5).toLowerCase() === "data:";
}

function looksLikeBase64(value: string): boolean {
  const MIN_BASE64_PAYLOAD_CHARS = 64;
  // Rust filters ASCII whitespace bytes (space, \t, \n, \x0C, \r). All valid
  // base64 characters are single-byte ASCII, so operating per code point is
  // byte-equivalent for any candidate that passes the character test.
  const stripped = [...value].filter(
    (character) => !/[ \t\n\f\r]/.test(character),
  );
  if (stripped.length < MIN_BASE64_PAYLOAD_CHARS) {
    return false;
  }
  if (stripped.length % 4 !== 0) {
    return false;
  }
  return stripped.every((character) => /[A-Za-z0-9+/=\-_]/.test(character));
}

function safeMcpText(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || isDataUrl(trimmed) || looksLikeBase64(trimmed)) {
    return undefined;
  }
  return boundedText(value);
}

const MAX_JSON_DEPTH = 6;
const MAX_COLLECTION_ITEMS = 40;

function sanitizeJson(value: unknown, depth: number): unknown {
  if (depth >= MAX_JSON_DEPTH) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_COLLECTION_ITEMS)
      .map((entry) => sanitizeJson(entry, depth + 1));
  }
  if (isObject(value)) {
    const output: Record<string, unknown> = {};
    let count = 0;
    // NOTE: serde_json Value is backed by BTreeMap (sorted keys). JS objects
    // preserve insertion order, so key ordering may differ from the backend.
    for (const [key, entry] of Object.entries(value)) {
      if (key === "_meta") {
        continue;
      }
      if (count >= MAX_COLLECTION_ITEMS) {
        break;
      }
      count += 1;
      output[key] = sensitiveJsonKey(key)
        ? "[REDACTED]"
        : sanitizeJson(entry, depth + 1);
    }
    return output;
  }
  if (typeof value === "string") {
    return boundedText(value);
  }
  return value;
}

function sanitizeMcpJson(value: unknown, depth: number): unknown | undefined {
  if (depth >= MAX_JSON_DEPTH) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    for (const entry of value.slice(0, MAX_COLLECTION_ITEMS)) {
      const sanitized = sanitizeMcpJson(entry, depth + 1);
      if (sanitized !== undefined) {
        output.push(sanitized);
      }
    }
    return output;
  }
  if (isObject(value)) {
    if (typeof value.type === "string" && isMcpMediaType(value.type)) {
      return undefined;
    }
    const output: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      if (key === "_meta" || isMcpPayloadKey(key)) {
        continue;
      }
      if (count >= MAX_COLLECTION_ITEMS) {
        break;
      }
      count += 1;
      const sanitized = sensitiveJsonKey(key)
        ? "[REDACTED]"
        : sanitizeMcpJson(entry, depth + 1);
      if (sanitized === undefined) {
        continue;
      }
      output[key] = sanitized;
    }
    return output;
  }
  if (typeof value === "string") {
    return safeMcpText(value);
  }
  return value;
}

function safeJsonText(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  return boundedText(JSON.stringify(sanitizeJson(value, 0), null, 2));
}

function safeJsonKeysText(value: unknown): string | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  // NOTE: backend reads BTreeMap keys (sorted); JS preserves insertion order.
  const keys = Object.keys(value).slice(0, MAX_COLLECTION_ITEMS);
  return keys.length > 0 ? boundedText(keys.join(", ")) : undefined;
}

function mcpTextContent(value: unknown): string | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  if (value.type !== "text") {
    return undefined;
  }
  if (typeof value.text !== "string") {
    return undefined;
  }
  return safeMcpText(value.text);
}

function mcpResultText(value: unknown): string | undefined {
  const parts: string[] = [];
  if (isObject(value) && Array.isArray(value.content)) {
    for (const entry of value.content) {
      const text = mcpTextContent(entry);
      if (text !== undefined) {
        parts.push(text);
      }
    }
  }
  if (
    isObject(value) &&
    value.structuredContent !== undefined &&
    value.structuredContent !== null
  ) {
    const sanitized = sanitizeMcpJson(value.structuredContent, 0);
    if (sanitized !== undefined) {
      parts.push(JSON.stringify(sanitized, null, 2));
    }
  }
  return parts.length > 0 ? boundedText(parts.join("\n")) : undefined;
}

function dynamicResultText(items: unknown[]): string | undefined {
  const parts = items.map((item) => {
    if (isObject(item)) {
      if (item.type === "inputText") {
        return typeof item.text === "string" ? item.text : "";
      }
      if (item.type === "inputImage") {
        return "[image output]";
      }
    }
    return "[unsupported output]";
  });
  return parts.length > 0 ? boundedText(parts.join("\n")) : undefined;
}

// -- wire helpers -----------------------------------------------------------

function userMessageText(content: unknown[]): string {
  return content
    .filter((entry) => isObject(entry) && entry.type === "text")
    .map((entry) => (isObject(entry) ? entry.text : undefined))
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

function commandActionSummary(action: unknown): string {
  if (!isObject(action)) {
    return "other command action";
  }
  switch (action.type) {
    case "read":
      return `read ${str(action.name)} at ${str(action.path)}`;
    case "listFiles": {
      const path = optStr(action.path);
      return path !== undefined ? `list files in ${path}` : "list files";
    }
    case "search": {
      const query = optStr(action.query);
      const path = optStr(action.path);
      if (query !== undefined && path !== undefined) {
        return `search ${query} in ${path}`;
      }
      if (query !== undefined) {
        return `search ${query}`;
      }
      if (path !== undefined) {
        return `search in ${path}`;
      }
      return "search";
    }
    default:
      return "other command action";
  }
}

function fileChangeView(change: unknown): FileChangeResource {
  const source = isObject(change) ? change : {};
  const kindSource = source.kind;
  const kindType = isObject(kindSource) ? kindSource.type : undefined;
  let kind: string;
  let movePath: string | undefined;
  switch (kindType) {
    case "add":
      kind = "add";
      break;
    case "delete":
      kind = "delete";
      break;
    case "update":
      kind = "update";
      movePath = isObject(kindSource) ? optStr(kindSource.movePath) : undefined;
      break;
    default:
      kind = "unknown";
      break;
  }
  const result: FileChangeResource = {
    path: str(source.path),
    kind,
    diff: str(source.diff),
  };
  if (movePath !== undefined) {
    result.movePath = movePath;
  }
  return result;
}

// -- status / error synthesis (store.rs) ------------------------------------

function statusError(status: ExecStatus, subject: string): string | undefined {
  if (status === "failed") {
    return `${subject} failed`;
  }
  if (status === "declined") {
    return `${subject} was declined`;
  }
  return undefined;
}

function commandError(
  status: ExecStatus,
  exitCode: number | undefined,
): string | undefined {
  if (status === "failed") {
    return exitCode !== undefined
      ? `Command failed with exit code ${exitCode}`
      : "Command failed";
  }
  if (status === "declined") {
    return "Command was declined";
  }
  return undefined;
}

function fileChangeSummary(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

function pushDetail(
  details: ItemDetailResource[],
  label: string,
  value: string,
): void {
  details.push({ label, value });
}

function pushOptionalDetail(
  details: ItemDetailResource[],
  label: string,
  value: string | undefined,
): void {
  if (value !== undefined) {
    details.push({ label, value });
  }
}

// -- public API -------------------------------------------------------------

export function wireItemToResource(
  wire: WireItem,
  state: ItemState,
): ItemResource {
  const view: ItemResource = {
    id: wire.id,
    kind: "unknown",
    state,
    reasoningSummary: [],
    reasoningContent: [],
    details: [],
    fileChanges: [],
    progressMessages: [],
    terminalInteractionCount: 0,
    webSearchQueries: [],
  };
  const details = view.details as ItemDetailResource[];

  switch (wire.type) {
    case "userMessage": {
      view.kind = "userMessage";
      view.text = userMessageText(anyArray(wire.content));
      break;
    }
    case "hookPrompt": {
      view.kind = "hookPrompt";
      const fragments = anyArray(wire.fragments);
      view.text = fragments
        .map((fragment) => (isObject(fragment) ? str(fragment.text) : ""))
        .join("\n");
      for (const fragment of fragments) {
        pushDetail(
          details,
          "Hook run",
          isObject(fragment) ? str(fragment.hookRunId) : "",
        );
      }
      break;
    }
    case "agentMessage": {
      view.kind = "agentMessage";
      view.text = str(wire.text);
      break;
    }
    case "reasoning": {
      view.kind = "reasoning";
      view.reasoningSummary = stringArray(wire.summary);
      view.reasoningContent = stringArray(wire.content);
      break;
    }
    case "commandExecution": {
      const status = executionStatus(wire.status);
      const command = str(wire.command);
      const cwd = str(wire.cwd);
      const exitCode = optNum(wire.exitCode);
      view.kind = "commandExecution";
      view.inputSummary = command;
      view.command = command;
      view.cwd = cwd;
      view.output = optStr(wire.aggregatedOutput);
      view.exitCode = exitCode;
      view.durationMs = optNum(wire.durationMs);
      view.activityStatus = status;
      view.errorMessage = commandError(status, exitCode);
      pushDetail(details, "Working directory", cwd);
      pushDetail(
        details,
        "Source",
        str(wire.source).length === 0 ? "unknown" : str(wire.source),
      );
      pushOptionalDetail(details, "Process", optStr(wire.processId));
      for (const action of anyArray(wire.commandActions)) {
        pushDetail(details, "Action", commandActionSummary(action));
      }
      break;
    }
    case "fileChange": {
      const status = executionStatus(wire.status);
      view.kind = "fileChange";
      view.activityStatus = status;
      view.fileChanges = anyArray(wire.changes).map(fileChangeView);
      view.inputSummary = fileChangeSummary(view.fileChanges.length);
      view.errorMessage = statusError(status, "File change");
      break;
    }
    case "mcpToolCall": {
      const status = executionStatus(wire.status);
      const server = str(wire.server);
      const tool = str(wire.tool);
      const appContext = isObject(wire.appContext) ? wire.appContext : {};
      const errorSource = isObject(wire.error)
        ? str(wire.error.message)
        : undefined;
      view.kind = "mcpToolCall";
      view.toolNamespace = server;
      view.toolName = tool;
      view.activityStatus = status;
      view.inputSummary = safeJsonText(wire.arguments);
      view.output = mcpResultText(wire.result);
      view.errorMessage = errorSource ?? statusError(status, "Tool call");
      view.durationMs = optNum(wire.durationMs);
      pushDetail(details, "Server", server);
      pushDetail(details, "Tool", tool);
      pushOptionalDetail(details, "Plugin", optStr(wire.pluginId));
      pushOptionalDetail(details, "Resource", optStr(appContext.resourceUri));
      pushOptionalDetail(details, "App", optStr(appContext.appName));
      pushOptionalDetail(details, "Action", optStr(appContext.actionName));
      break;
    }
    case "functionCallOutput": {
      view.diagnosticCode = "unsupported_item_type";
      if (wire.name !== "request_user_input") break;
      view.diagnosticCode = "invalid_user_input_history";
      if (typeof wire.output !== "string") break;
      try {
        const history: unknown = JSON.parse(wire.output);
        if (!isObject(history) || !Array.isArray(history.questions)) break;
        const answers: ItemDetailResource[] = [];
        for (const question of history.questions) {
          if (
            !isObject(question) ||
            typeof question.question !== "string" ||
            typeof question.isSecret !== "boolean" ||
            !Array.isArray(question.answers) ||
            !question.answers.every(
              (answer: unknown) => typeof answer === "string",
            )
          )
            throw new Error("Invalid answer history");
          answers.push({
            label: question.question,
            value: question.isSecret
              ? "[provided]"
              : question.answers.join("、"),
          });
        }
        view.kind = "userInput";
        delete view.diagnosticCode;
        details.push(...answers);
      } catch {
        /* An unsupported history payload remains an unknown item. */
      }
      break;
    }
    case "dynamicToolCall": {
      const status = executionStatus(wire.status);
      const namespace = optStr(wire.namespace);
      const tool = str(wire.tool);
      const success = optBool(wire.success);
      view.kind = "dynamicToolCall";
      view.toolNamespace = namespace;
      view.toolName = tool;
      view.toolSuccess = success;
      view.activityStatus = status;
      view.inputSummary = safeJsonKeysText(wire.arguments);
      view.output = dynamicResultText(anyArray(wire.contentItems));
      view.durationMs = optNum(wire.durationMs);
      view.errorMessage =
        success === false
          ? "Tool call reported failure"
          : statusError(status, "Tool call");
      pushOptionalDetail(details, "Namespace", namespace);
      pushDetail(details, "Tool", tool);
      break;
    }
    case "collabAgentToolCall": {
      const status = executionStatus(wire.status);
      view.kind = "collabAgentToolCall";
      view.toolName = str(wire.tool);
      view.activityStatus = status;
      view.inputSummary = optStr(wire.prompt);
      view.errorMessage = statusError(status, "Collaboration tool");
      pushDetail(details, "Sender", str(wire.senderThreadId));
      const receivers = stringArray(wire.receiverThreadIds);
      if (receivers.length > 0) {
        pushDetail(details, "Receivers", receivers.join(", "));
      }
      pushOptionalDetail(details, "Model", optStr(wire.model));
      pushOptionalDetail(
        details,
        "Reasoning effort",
        optStr(wire.reasoningEffort),
      );
      const agentStates = isObject(wire.agentsStates) ? wire.agentsStates : {};
      // BTreeMap iterates by sorted key; mirror that ordering here.
      for (const threadId of Object.keys(agentStates).sort()) {
        const agent = agentStates[threadId];
        const agentStatus = valueName(
          isObject(agent) ? agent.status : undefined,
        );
        const message = isObject(agent) ? optStr(agent.message) : undefined;
        const value =
          message !== undefined ? `${agentStatus} · ${message}` : agentStatus;
        pushDetail(details, `Agent ${threadId}`, value);
      }
      break;
    }
    case "subAgentActivity": {
      view.kind = "subAgentActivity";
      view.text = str(wire.agentPath);
      view.activityStatus = str(wire.kind);
      pushDetail(details, "Agent thread", str(wire.agentThreadId));
      break;
    }
    case "webSearch": {
      view.kind = "webSearch";
      view.text = str(wire.query);
      const action = wire.action;
      if (isObject(action)) {
        switch (action.type) {
          case "search": {
            view.webSearchAction = "search";
            const queries = stringArray(action.queries);
            if (queries.length > 0) {
              view.webSearchQueries = queries;
            } else {
              const query = optStr(action.query);
              view.webSearchQueries = query !== undefined ? [query] : [];
            }
            break;
          }
          case "openPage": {
            view.webSearchAction = "openPage";
            view.webSearchUrl = optStr(action.url);
            break;
          }
          case "findInPage": {
            view.webSearchAction = "findInPage";
            view.webSearchUrl = optStr(action.url);
            view.webSearchPattern = optStr(action.pattern);
            break;
          }
          default: {
            view.webSearchAction = "other";
            break;
          }
        }
      }
      break;
    }
    case "plan": {
      view.kind = "plan";
      view.text = str(wire.text);
      break;
    }
    case "imageView": {
      view.kind = "imageView";
      view.text = str(wire.path);
      break;
    }
    case "sleep": {
      view.kind = "sleep";
      view.durationMs = optNum(wire.durationMs) ?? 0;
      break;
    }
    case "imageGeneration": {
      view.kind = "imageGeneration";
      view.text = optStr(wire.revisedPrompt);
      view.activityStatus = valueName(wire.status);
      view.savedPath = optStr(wire.savedPath);
      view.resultAvailable = wire.result !== undefined && wire.result !== null;
      break;
    }
    case "enteredReviewMode": {
      view.kind = "reviewMode";
      view.text = str(wire.review);
      view.activityStatus = "entered";
      break;
    }
    case "exitedReviewMode": {
      view.kind = "reviewMode";
      view.text = str(wire.review);
      view.activityStatus = "exited";
      break;
    }
    case "contextCompaction": {
      view.kind = "contextCompaction";
      break;
    }
    default: {
      view.kind = "unknown";
      view.diagnosticCode = "unsupported_item_type";
      break;
    }
  }

  return view;
}

export function wireTurnStatusToState(status: string): TurnState {
  switch (status) {
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "inProgress":
      return "inProgress";
    default:
      return "inProgress";
  }
}

// Re-exported for callers that switch on the produced discriminant.
export type { ItemKind, WebSearchActionKind };
