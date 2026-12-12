import type {
  AutomationDefinition,
  AutomationDefinitionPageResource,
  AutomationDraft,
  AutomationListResource,
  AutomationMutationRecovery,
  AutomationMutationRecoveryListResource,
  AutomationRevisionRequest,
  AutomationRun,
  AutomationRunListResource,
  AutomationRunPageResource,
  AutomationUpdateRequest,
} from "../contracts/automations";
import { decodeFailureSnapshot } from "../app-failure";
import { LocalApiError } from "../local-api-error";
import type { LocalApiTransport } from "./local-api-transport";

export interface AutomationClient {
  listAutomations(): Promise<AutomationListResource>;
  listAutomationPage(
    cursor?: string,
    pageSize?: number,
  ): Promise<AutomationDefinitionPageResource>;
  listAutomationMutationRecoveries(): Promise<
    AutomationMutationRecoveryListResource
  >;
  acknowledgeAutomationMutationRecovery(
    recoveryId: string,
    requestId: string,
  ): Promise<void>;
  acknowledgeAutomationMutationDelivery(requestId: string): Promise<void>;
  createAutomation(
    request: AutomationDraft,
    requestId: string,
  ): Promise<AutomationDefinition>;
  readAutomation(id: string): Promise<AutomationDefinition>;
  updateAutomation(
    id: string,
    request: AutomationUpdateRequest,
    requestId: string,
  ): Promise<AutomationDefinition>;
  deleteAutomation(
    id: string,
    request: AutomationRevisionRequest,
    requestId: string,
  ): Promise<AutomationDefinition>;
  pauseAutomation(
    id: string,
    request: AutomationRevisionRequest,
    requestId: string,
  ): Promise<AutomationDefinition>;
  resumeAutomation(
    id: string,
    request: AutomationRevisionRequest,
    requestId: string,
  ): Promise<AutomationDefinition>;
  runAutomation(id: string, requestId: string): Promise<AutomationRun>;
  cancelAutomation(id: string, requestId: string): Promise<AutomationRun>;
  listAutomationRuns(
    id: string,
    limit?: number,
  ): Promise<AutomationRunListResource>;
  listAutomationRunsPage(
    id: string,
    cursor?: string,
    pageSize?: number,
  ): Promise<AutomationRunPageResource>;
  readAutomationRun(runId: string): Promise<AutomationRun>;
}

export function createAutomationClient(
  transport: LocalApiTransport,
): AutomationClient {
  const { mutation, request } = transport;
  return {
    listAutomations: async () => decodeAutomationList(
      await request("/v1/automations"),
    ),
    listAutomationPage: async (cursor, pageSize = 50) =>
      decodeAutomationDefinitionPage(await request(pageUrl(
        "/v1/automations",
        cursor,
        pageSize,
      ))),
    listAutomationMutationRecoveries: async () =>
      decodeAutomationMutationRecoveryList(
        await request("/v1/automation-mutation-recoveries"),
      ),
    acknowledgeAutomationMutationRecovery: async (recoveryId, requestId) => {
      await mutation(
        `/v1/automation-mutation-recoveries/${segment(recoveryId)}/ack`,
        "POST",
        requestId,
      );
    },
    acknowledgeAutomationMutationDelivery: async (requestId) => {
      await mutation(
        "/v1/automation-mutation-recoveries/ack",
        "POST",
        requestId,
      );
    },
    createAutomation: async (body, requestId) => decodeAutomationDefinition(
      await mutation("/v1/automations", "POST", requestId, body),
    ),
    readAutomation: async (id) => decodeAutomationDefinition(
      await request(`/v1/automations/${segment(id)}`),
    ),
    updateAutomation: async (id, body, requestId) => decodeAutomationDefinition(
      await mutation(`/v1/automations/${segment(id)}`, "PUT", requestId, body),
    ),
    deleteAutomation: async (id, body, requestId) => decodeAutomationDefinition(
      await mutation(`/v1/automations/${segment(id)}`, "DELETE", requestId, body),
    ),
    pauseAutomation: async (id, body, requestId) => decodeAutomationDefinition(
      await mutation(
        `/v1/automations/${segment(id)}/pause`,
        "POST",
        requestId,
        body,
      ),
    ),
    resumeAutomation: async (id, body, requestId) => decodeAutomationDefinition(
      await mutation(
        `/v1/automations/${segment(id)}/resume`,
        "POST",
        requestId,
        body,
      ),
    ),
    runAutomation: async (id, requestId) => decodeAutomationRun(
      await mutation(`/v1/automations/${segment(id)}/run`, "POST", requestId),
    ),
    cancelAutomation: async (id, requestId) => decodeAutomationRun(
      await mutation(`/v1/automations/${segment(id)}/cancel`, "POST", requestId),
    ),
    listAutomationRuns: async (id, limit = 100) => decodeAutomationRunList(
      await request(
        `/v1/automations/${segment(id)}/runs?limit=${Math.max(1, Math.trunc(limit))}`,
      ),
    ),
    listAutomationRunsPage: async (id, cursor, pageSize = 50) =>
      decodeAutomationRunPage(await request(pageUrl(
        `/v1/automations/${segment(id)}/runs`,
        cursor,
        pageSize,
      ))),
    readAutomationRun: async (runId) => decodeAutomationRun(
      await request(`/v1/automation-runs/${segment(runId)}`),
    ),
  };
}

function decodeAutomationMutationRecoveryList(
  value: unknown,
): AutomationMutationRecoveryListResource {
  const root = exactRecord(value, ["data"]);
  if (!root || !Array.isArray(root.data) || root.data.length > 10_000) {
    throw LocalApiError.contract();
  }
  return { data: root.data.map(decodeAutomationMutationRecovery) };
}

function decodeAutomationMutationRecovery(
  value: unknown,
): AutomationMutationRecovery {
  const root = exactRecord(value, ["recoveryId", "automationId", "operation"]);
  if (
    !root
    || typeof root.recoveryId !== "string"
    || !/^delivery_[0-9a-f]{32}$/.test(root.recoveryId)
    || !automationId(root.automationId)
    || !isOneOf(root.operation, ["create", "update", "delete", "pause", "resume"])
  ) throw LocalApiError.contract();
  return {
    recoveryId: root.recoveryId,
    automationId: root.automationId,
    operation: root.operation,
  };
}

function decodeAutomationList(value: unknown): AutomationListResource {
  const root = exactRecord(value, ["data"]);
  if (!root || !Array.isArray(root.data) || root.data.length > 10_000) {
    throw LocalApiError.contract();
  }
  return { data: root.data.map(decodeAutomationDefinition) };
}

function decodeAutomationDefinitionPage(
  value: unknown,
): AutomationDefinitionPageResource {
  const root = decodePageRoot(value);
  return { ...root, data: root.data.map(decodeAutomationDefinition) };
}

function decodeAutomationDefinition(value: unknown): AutomationDefinition {
  const root = exactRecord(value, [
    "id", "revision", "paused", "nextRunAtMs", "createdAtMs", "updatedAtMs", "draft",
  ]);
  if (
    !root
    || !automationId(root.id)
    || !isPositiveSafeInteger(root.revision)
    || typeof root.paused !== "boolean"
    || !nullableTimestamp(root.nextRunAtMs)
    || !timestamp(root.createdAtMs)
    || !timestamp(root.updatedAtMs)
  ) throw LocalApiError.contract();
  return {
    id: root.id,
    revision: root.revision,
    paused: root.paused,
    nextRunAtMs: root.nextRunAtMs,
    createdAtMs: root.createdAtMs,
    updatedAtMs: root.updatedAtMs,
    draft: decodeAutomationDraft(root.draft),
  };
}

function decodeAutomationDraft(value: unknown): AutomationDraft {
  const root = exactRecord(value, [
    "name", "workspace", "prompt", "model", "permissionProfileId", "privateSkills",
    "timeoutSeconds", "overlapPolicy", "maxConcurrency", "failurePolicy",
    "schedule",
  ]);
  const model = root && exactRecord(root.model, ["providerId", "modelId"]);
  if (
    !root
    || !model
    || !nonEmptyString(root.name)
    || !nonEmptyString(root.workspace)
    || !nonEmptyString(root.prompt)
    || !nonEmptyString(model.providerId)
    || !nonEmptyString(model.modelId)
    || !nonEmptyString(root.permissionProfileId)
    || !stringArray(root.privateSkills, 128)
    || !isPositiveSafeInteger(root.timeoutSeconds)
    || !isOneOf(root.overlapPolicy, ["skip", "queue"])
    || !isPositiveSafeInteger(root.maxConcurrency)
  ) throw LocalApiError.contract();
  return {
    name: root.name,
    workspace: root.workspace,
    prompt: root.prompt,
    model: { providerId: model.providerId, modelId: model.modelId },
    permissionProfileId: root.permissionProfileId,
    privateSkills: root.privateSkills,
    timeoutSeconds: root.timeoutSeconds,
    overlapPolicy: root.overlapPolicy,
    maxConcurrency: root.maxConcurrency,
    failurePolicy: decodeAutomationFailurePolicy(root.failurePolicy),
    schedule: decodeAutomationSchedule(root.schedule),
  };
}

function decodeAutomationSchedule(value: unknown): AutomationDraft["schedule"] {
  if (!isRecord(value) || !isOneOf(value.kind, ["once", "cron"])) {
    throw LocalApiError.contract();
  }
  if (value.kind === "once") {
    const root = exactRecord(value, ["kind", "at"]);
    if (!root || !nonEmptyString(root.at)) throw LocalApiError.contract();
    return { kind: "once", at: root.at };
  }
  const root = exactRecord(value, ["kind", "expression", "timezone"]);
  if (!root || !nonEmptyString(root.expression) || !nonEmptyString(root.timezone)) {
    throw LocalApiError.contract();
  }
  return { kind: "cron", expression: root.expression, timezone: root.timezone };
}

function decodeAutomationFailurePolicy(
  value: unknown,
): AutomationDraft["failurePolicy"] {
  if (!isRecord(value) || !isOneOf(value.kind, ["stop", "retry"])) {
    throw LocalApiError.contract();
  }
  if (value.kind === "stop") {
    if (!exactRecord(value, ["kind"])) throw LocalApiError.contract();
    return { kind: "stop" };
  }
  const root = exactRecord(value, ["kind", "maxAttempts", "backoffSeconds"]);
  if (
    !root
    || !isPositiveSafeInteger(root.maxAttempts)
    || !isPositiveSafeInteger(root.backoffSeconds)
  ) throw LocalApiError.contract();
  return {
    kind: "retry",
    maxAttempts: root.maxAttempts,
    backoffSeconds: root.backoffSeconds,
  };
}

function decodeAutomationRunList(value: unknown): AutomationRunListResource {
  const root = exactRecord(value, ["data"]);
  if (!root || !Array.isArray(root.data) || root.data.length > 500) {
    throw LocalApiError.contract();
  }
  return { data: root.data.map(decodeAutomationRun) };
}

function decodeAutomationRunPage(value: unknown): AutomationRunPageResource {
  const root = decodePageRoot(value);
  return { ...root, data: root.data.map(decodeAutomationRun) };
}

function decodePageRoot(value: unknown): {
  representation: "page.v1";
  data: unknown[];
  nextCursor: string | null;
} {
  const root = exactRecord(value, ["representation", "data", "nextCursor"]);
  if (
    !root
    || root.representation !== "page.v1"
    || !Array.isArray(root.data)
    || root.data.length > 100
    || (root.nextCursor !== null && (
      typeof root.nextCursor !== "string"
      || root.nextCursor.length === 0
      || root.nextCursor.length > 256
    ))
  ) throw LocalApiError.contract();
  return {
    representation: "page.v1",
    data: root.data,
    nextCursor: root.nextCursor,
  };
}

function decodeAutomationRun(value: unknown): AutomationRun {
  const includesFailure = isRecord(value) && Object.hasOwn(value, "failure");
  const root = exactRecord(value, [
    "id", "automationId", "definitionRevision", "attempt", "state", "scheduledForMs",
    "threadId", "turnId", "errorCode", ...(includesFailure ? ["failure"] : []),
    "createdAtMs", "updatedAtMs", "completedAtMs",
  ]);
  if (
    !root
    || !automationRunId(root.id)
    || !automationId(root.automationId)
    || !isPositiveSafeInteger(root.definitionRevision)
    || !nonNegativeSafeInteger(root.attempt)
    || !isOneOf(root.state, [
      "queued", "claimed", "running", "reconcileRequired", "completed", "failed",
      "interrupted", "attentionRequired",
    ])
    || !timestamp(root.scheduledForMs)
    || !nullableStringValue(root.threadId)
    || !nullableStringValue(root.turnId)
    || !nullableStringValue(root.errorCode)
    || !timestamp(root.createdAtMs)
    || !timestamp(root.updatedAtMs)
    || !nullableTimestamp(root.completedAtMs)
  ) throw LocalApiError.contract();
  try {
    const failure = decodeFailureSnapshot(root.failure, {
        code: root.errorCode as string | null,
        message: "The automation run failed.",
        action: "Review the error code and retry the run.",
        occurredAtMs: (root.completedAtMs ?? root.updatedAtMs) as number,
      });
    return {
      ...(root as unknown as Omit<AutomationRun, "failure">),
      ...(includesFailure || failure !== null ? { failure } : {}),
    };
  } catch {
    throw LocalApiError.contract();
  }
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const actual = Object.keys(value);
  if (actual.length !== keys.length || !keys.every((key) => key in value)) return null;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function automationId(value: unknown): value is string {
  return typeof value === "string" && /^automation_[0-9a-f]{32}$/.test(value);
}

function automationRunId(value: unknown): value is string {
  return typeof value === "string" && /^run_[0-9a-f]{32}$/.test(value);
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nullableTimestamp(value: unknown): value is number | null {
  return value === null || timestamp(value);
}

function nullableStringValue(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function stringArray(value: unknown, limit: number): value is string[] {
  return Array.isArray(value) && value.length <= limit && value.every(nonEmptyString);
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

function segment(value: string): string {
  return encodeURIComponent(value);
}

function pageUrl(path: string, cursor: string | undefined, pageSize: number): string {
  const query = new URLSearchParams({
    representation: "page.v1",
    pageSize: String(Math.min(100, Math.max(1, Math.trunc(pageSize)))),
  });
  if (cursor !== undefined) query.set("cursor", cursor);
  return `${path}?${query}`;
}
