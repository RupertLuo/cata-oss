import type {
  AutoCompactSettingsRequest,
  AutoCompactSettingsResource,
  SettingsResource,
  SettingsUpdateRequest,
} from "../contracts/settings";
import { LocalApiError } from "../local-api-error";
import type { LocalApiTransport } from "./local-api-transport";

export interface SettingsClient {
  readSettings(): Promise<SettingsResource>;
  updateSettings(
    request: SettingsUpdateRequest,
    requestId: string,
  ): Promise<SettingsResource>;
  readAutoCompactSettings(): Promise<AutoCompactSettingsResource>;
  updateAutoCompactSettings(
    request: AutoCompactSettingsRequest,
    requestId: string,
  ): Promise<AutoCompactSettingsResource>;
}

export function createSettingsClient(
  transport: LocalApiTransport,
): SettingsClient {
  const { mutation, request } = transport;
  return {
    readSettings: async () => decodeSettingsResource(
      await request("/v1/settings"),
    ),
    updateSettings: async (body, requestId) => decodeSettingsResource(
      await mutation(
        "/v1/settings",
        "POST",
        requestId,
        encodeSettingsUpdateRequest(body),
      ),
    ),
    readAutoCompactSettings: () => request("/v1/context-compaction/settings"),
    updateAutoCompactSettings: (body, requestId) =>
      mutation("/v1/context-compaction/settings", "POST", requestId, body),
  };
}

// The renderer speaks the Cata theme vocabulary ("catalyst"/"catalyst-dark"),
// but the Local API protocol only accepts the canonical legacy themes
// (professional/warm/clear/night) and rejects the request body outright
// (422 settings_request_invalid) for any other value. Map outbound themes to the
// protocol vocabulary so the write path is symmetric with decodeSettingsResource,
// which maps night -> catalyst-dark (and every light theme -> catalyst) on read.
export function encodeSettingsUpdateRequest(
  request: SettingsUpdateRequest,
): unknown {
  const theme = request.appearance.theme === "catalyst-dark"
    ? "night"
    : "professional";
  return {
    ...request,
    appearance: { ...request.appearance, theme },
  };
}

export function decodeSettingsResource(value: unknown): SettingsResource {
  const root = exactRecord(value, [
    "revision",
    "appearance",
    "privacy",
    "permissions",
  ]);
  const appearance = exactRecord(root?.appearance, ["theme", "language"]);
  const privacy = exactRecord(root?.privacy, ["showReasoning"]);
  const permissions = exactRecord(root?.permissions, [
    "approvalPolicy",
    "sandbox",
  ]);
  if (
    !root
    || !appearance
    || !privacy
    || !permissions
    || !isPositiveSafeInteger(root.revision)
    || !isOneOf(appearance.theme, [
      "professional",
      "warm",
      "clear",
      "night",
      "catalyst",
      "catalyst-dark",
      "system",
      "light",
      "dark",
    ])
    || !isOneOf(appearance.language, ["zh-CN", "en-US"])
    || typeof privacy.showReasoning !== "boolean"
    || !isOneOf(permissions.approvalPolicy, ["untrusted", "onRequest", "never"])
    || !isOneOf(permissions.sandbox, [
      "readOnly",
      "workspaceWrite",
      "dangerFullAccess",
    ])
  ) {
    throw LocalApiError.contract();
  }
  return {
    revision: root.revision,
    appearance: {
      theme: appearance.theme === "dark" || appearance.theme === "night"
        ? "catalyst-dark"
        : appearance.theme === "catalyst" || appearance.theme === "catalyst-dark"
          ? appearance.theme
          : "catalyst",
      language: appearance.language,
    },
    privacy: { showReasoning: privacy.showReasoning },
    permissions: {
      approvalPolicy: permissions.approvalPolicy,
      sandbox: permissions.sandbox,
    },
  };
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const actual = Object.keys(value);
  if (actual.length !== keys.length || !keys.every((key) => key in value)) {
    return null;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
