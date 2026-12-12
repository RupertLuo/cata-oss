// Boundary: strict Renderer contracts for the dedicated PPT Pro local API.

export type PptProScenario =
  | "investmentCommittee"
  | "industryCompanyResearch"
  | "fundraisingRoadshow"
  | "managementReport"
  | "other";

export type PptProFocus =
  | "technicalDetails"
  | "competitiveLandscape"
  | "industryTrends"
  | "businessModel"
  | "custom";

export type PptProPagePlan =
  | { type: "adaptive" }
  | { type: "range"; range: "upTo10" | "from10To20" | "over20" }
  | { type: "exact"; pages: number };

export type PptProTemplateSelection =
  | { type: "smartDesign"; surface: "auto" | "light" | "dark" }
  | { type: "template"; templateId: string };

export interface PptProTemplate {
  id: string;
  kind: "builtin" | "personal";
  displayName: string;
  sourceSha256: string;
  sizeBytes: number;
  createdAt?: string;
  status: "ready" | "compiling" | "needsCompile" | "invalid";
  compilerVersion?: string;
  availableRoles: Array<"cover" | "body" | "toc" | "section" | "ending">;
  compiledAt?: string;
}

export interface PptProFile {
  id: string;
  name: string;
  sha256: string;
  sizeBytes: number;
}

export interface PptProTemplateImportRequest {
  fileId: string;
  displayName: string;
}

export interface PptProTemplateRenameRequest {
  displayName: string;
}

export interface PptProCreateStartRequest {
  mode: "create";
  scenario: PptProScenario;
  otherScenario?: string;
  focuses: PptProFocus[];
  customFocus?: string;
  pages: PptProPagePlan;
  template: PptProTemplateSelection;
  referenceFileIds: string[];
  otherRequirements: string;
}

export interface PptProReviseExistingStartRequest {
  mode: "reviseExisting";
  sourcePptxFileId: string;
  referenceFileIds: string[];
  otherRequirements: string;
}

export type PptProStartRequest =
  | PptProCreateStartRequest
  | PptProReviseExistingStartRequest;

export interface PptProModelOptions {
  model?: string;
  reasoningEffort?: "high" | "max";
}

export interface PptProConversationStartRequest extends PptProModelOptions {
  intake: PptProStartRequest;
}

export type PptProCapabilityReason =
  | "accountRequired"
  | "localBackendUnavailable"
  | "modelUnavailable"
  | "skillUnavailable"
  | "templateStoreUnavailable";

export interface PptProCapability {
  available: boolean;
  reason?: PptProCapabilityReason;
}

export interface PptProConversationStart {
  threadId: string;
  turnId: string;
}

export function decodePptProTemplate(value: unknown): PptProTemplate {
  const metadataKeys = [
    "id",
    "kind",
    "displayName",
    "sourceSha256",
    "sizeBytes",
    "createdAt",
    "status",
    "compilerVersion",
    "availableRoles",
    "compiledAt",
  ];
  const candidate = record(value);
  const legacy = Object.hasOwn(candidate, "previewBase64")
    || Object.hasOwn(candidate, "previewMediaType");
  const root = exact(value, legacy
    ? [...metadataKeys, "previewBase64", "previewMediaType"]
    : metadataKeys);
  if (legacy) {
    const encoded = boundedString(root.previewBase64, 4, 14 * 1024 * 1024);
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) invalid();
    oneOf(root.previewMediaType, ["image/png", "image/svg+xml"] as const);
  }
  const id = boundedString(root.id, 1, 80);
  const kind = oneOf(root.kind, ["builtin", "personal"] as const);
  const displayName = boundedString(root.displayName, 1, 120);
  const sourceSha256 = boundedString(root.sourceSha256, 64, 64);
  if (!/^[0-9a-f]{64}$/u.test(sourceSha256)) invalid();
  const sizeBytes = positiveInteger(root.sizeBytes);
  const createdAt = root.createdAt === null
    ? undefined
    : boundedString(root.createdAt, 1, 64);
  const status = oneOf(root.status, ["ready", "compiling", "needsCompile", "invalid"] as const);
  const compilerVersion = root.compilerVersion === null
    ? undefined
    : boundedString(root.compilerVersion, 1, 32);
  const availableRoles = array(root.availableRoles, 5).map((role) => oneOf(
    role,
    ["cover", "body", "toc", "section", "ending"] as const,
  ));
  if (new Set(availableRoles).size !== availableRoles.length) invalid();
  const compiledAt = root.compiledAt === null
    ? undefined
    : boundedString(root.compiledAt, 1, 64);
  return {
    id,
    kind,
    displayName,
    sourceSha256,
    sizeBytes,
    ...(createdAt === undefined ? {} : { createdAt }),
    status,
    ...(compilerVersion === undefined ? {} : { compilerVersion }),
    availableRoles,
    ...(compiledAt === undefined ? {} : { compiledAt }),
  };
}

export function decodePptProTemplates(value: unknown): PptProTemplate[] {
  const templates = array(value, 1_000).map(decodePptProTemplate);
  if (new Set(templates.map((template) => template.id)).size !== templates.length) invalid();
  return templates;
}

export function decodePptProFile(value: unknown): PptProFile {
  const root = exact(value, ["id", "name", "sha256", "sizeBytes"]);
  const id = boundedString(root.id, 69, 69);
  if (!/^file-[0-9a-f]{64}$/u.test(id)) invalid();
  const name = boundedString(root.name, 1, 160);
  if (/[\\/]/u.test(name)) invalid();
  const sha256 = boundedString(root.sha256, 64, 64);
  if (!/^[0-9a-f]{64}$/u.test(sha256)) invalid();
  return { id, name, sha256, sizeBytes: positiveInteger(root.sizeBytes) };
}

export function decodePptProConversationStart(value: unknown): PptProConversationStart {
  const root = exact(value, ["threadId", "turnId"]);
  return {
    threadId: boundedString(root.threadId, 1, 128),
    turnId: boundedString(root.turnId, 1, 128),
  };
}

export function decodePptProCapability(value: unknown): PptProCapability {
  const root = exact(value, ["available", "reason"]);
  if (typeof root.available !== "boolean") invalid();
  const reason = root.reason === null
    ? undefined
    : oneOf(root.reason, [
      "accountRequired",
      "localBackendUnavailable",
      "modelUnavailable",
      "skillUnavailable",
      "templateStoreUnavailable",
    ] as const);
  if (root.available === (reason !== undefined)) invalid();
  return { available: root.available, ...(reason === undefined ? {} : { reason }) };
}

export function encodePptProTemplateImportRequest(
  request: PptProTemplateImportRequest,
): PptProTemplateImportRequest {
  return {
    fileId: request.fileId,
    displayName: request.displayName,
  };
}

export function encodePptProTemplateRenameRequest(
  request: PptProTemplateRenameRequest,
): PptProTemplateRenameRequest {
  return { displayName: request.displayName };
}

export function encodePptProStartRequest(request: PptProStartRequest): PptProStartRequest {
  if (request.mode === "reviseExisting") {
    return {
      mode: "reviseExisting",
      sourcePptxFileId: request.sourcePptxFileId,
      referenceFileIds: [...request.referenceFileIds],
      otherRequirements: request.otherRequirements,
    };
  }
  return {
    mode: "create",
    scenario: request.scenario,
    ...(request.otherScenario === undefined ? {} : { otherScenario: request.otherScenario }),
    focuses: [...request.focuses],
    ...(request.customFocus === undefined ? {} : { customFocus: request.customFocus }),
    pages: encodePages(request.pages),
    template: encodeTemplateSelection(request.template),
    referenceFileIds: [...request.referenceFileIds],
    otherRequirements: request.otherRequirements,
  };
}

export function encodePptProConversationStartRequest(
  request: PptProConversationStartRequest,
): PptProConversationStartRequest {
  return {
    intake: encodePptProStartRequest(request.intake),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
  };
}

function encodePages(pages: PptProPagePlan): PptProPagePlan {
  if (pages.type === "range") return { type: "range", range: pages.range };
  if (pages.type === "exact") return { type: "exact", pages: pages.pages };
  return { type: "adaptive" };
}

function encodeTemplateSelection(
  template: PptProTemplateSelection,
): PptProTemplateSelection {
  return template.type === "template"
    ? { type: "template", templateId: template.templateId }
    : { type: "smartDesign", surface: template.surface };
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const root = record(value);
  const actual = Object.keys(root).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])
  ) invalid();
  return root;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function array(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid();
  return value;
}

function boundedString(value: unknown, minimum: number, maximum: number): string {
  if (
    typeof value !== "string"
    || value.length < minimum
    || value.length > maximum
  ) invalid();
  return value;
}

function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) invalid();
  return value as number;
}

function oneOf<const T extends readonly string[]>(
  value: unknown,
  variants: T,
): T[number] {
  if (typeof value !== "string" || !variants.includes(value)) invalid();
  return value as T[number];
}

function invalid(): never {
  throw new Error("ppt_pro_response_contract_invalid");
}
