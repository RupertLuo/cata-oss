import path from "node:path";

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const TRANSCRIPTION_START_REQUESTS = new Set([
  "/v1/meetings/live/start",
  "/v1/meeting-transcription/start",
  "/v1/meeting-transcription/resume",
]);
const TRANSCRIPTION_START_PATTERNS = [
  /^\/v1\/meetings\/[0-9a-f]{32}\/live\/resume$/u,
  /^\/v1\/meetings\/[0-9a-f]{32}\/generate$/u,
  /^\/v1\/meetings\/[0-9a-f]{32}\/jobs\/[0-9a-f]{32}\/continue$/u,
];
const EMPTY_BODY_PATTERNS = [
  /^\/v1\/meetings\/[0-9a-f]{32}\/live\/resume$/u,
  /^\/v1\/meetings\/[0-9a-f]{32}\/jobs\/[0-9a-f]{32}\/continue$/u,
];
const MAX_MEETING_BODY_BYTES = 128 * 1024;
const MAX_TRANSCRIPTION_BODY_BYTES = 16 * 1024;
const MEETING_KINDS = new Set(["offlineLive", "onlineLive"]);
const TRANSCRIPTION_SOURCES = new Set(["audioUpload", "offlineLive", "onlineLive"]);
const MINUTE_KINDS = new Set(["detailed", "brief", "redacted"]);
const REASONING_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

const UNAVAILABLE_BODY = JSON.stringify({
  code: "meeting_transcription_unavailable",
  message: "Meeting transcription is unavailable.",
  action: "Voice models are being prepared in the background. Try again shortly.",
});
const SCREEN_RECORDING_PERMISSION_BODY = JSON.stringify({
  code: "meeting_screen_recording_permission_required",
  message: "Screen Recording permission is required to capture system audio for online meetings.",
  action: "Allow Screen & System Audio Recording in macOS System Settings and restart Cata, or switch to offline meeting mode.",
});

export async function gateMeetingTranscriptionStart(request, {
  enabled,
  ensurePrepared,
  isPrepared = undefined,
  hasOnlineLivePermission = () => true,
  forward,
}) {
  if (isOnlineLiveStart(request) && !(await hasOnlineLivePermission())) {
    return screenRecordingPermissionResponse();
  }
  if (!enabled || !requiresTranscriptionStartup(request)) return forward();
  if (isPrepared?.()) return forward();
  if (isPrepared) {
    // Never hold a meeting request open while an 835 MB model download is running. The shared
    // preparation task continues in the background and a later user action can retry it.
    void ensurePrepared().catch((error) => {
      recordElectronBestEffortFailure("meeting.models.prepare", error);
    });
    return unavailableResponse();
  }
  try {
    await ensurePrepared();
  } catch (error) {
    // error-policy: best-effort readiness diagnostics accompany the authoritative unavailable response
    recordElectronBestEffortFailure("meeting.models.prepare", error);
    return unavailableResponse();
  }
  return forward();
}

function unavailableResponse() {
  return {
    status: 503,
    headers: [["content-type", "application/json"]],
    body: new TextEncoder().encode(UNAVAILABLE_BODY),
  };
}

function screenRecordingPermissionResponse() {
  return {
    status: 403,
    headers: [["content-type", "application/json"]],
    body: new TextEncoder().encode(SCREEN_RECORDING_PERMISSION_BODY),
  };
}

function isOnlineLiveStart(request) {
  const requestPath = String(request?.path).split("?", 1)[0];
  if (String(request?.method).toUpperCase() !== "POST" || !hasMutationRequestId(request?.headers)) {
    return false;
  }
  if (requestPath === "/v1/meetings/live/start") {
    const value = decodeJsonBody(request?.body, MAX_MEETING_BODY_BYTES);
    return value !== null && validLiveStart(value) && value.kind === "onlineLive";
  }
  if (requestPath === "/v1/meeting-transcription/start") {
    const value = decodeJsonBody(request?.body, MAX_TRANSCRIPTION_BODY_BYTES);
    return value !== null && validTranscriptionStart(value) && value.source === "onlineLive";
  }
  return false;
}

function requiresTranscriptionStartup(request) {
  const requestPath = String(request?.path).split("?", 1)[0];
  return String(request?.method).toUpperCase() === "POST"
    && hasMutationRequestId(request?.headers)
    && (TRANSCRIPTION_START_REQUESTS.has(requestPath)
      || TRANSCRIPTION_START_PATTERNS.some((pattern) => pattern.test(requestPath)))
    && hasValidTriggerBody(requestPath, request?.body);
}

function hasValidTriggerBody(requestPath, body) {
  if (requestPath === "/v1/meeting-transcription/resume") return true;
  if (EMPTY_BODY_PATTERNS.some((pattern) => pattern.test(requestPath))) {
    return isEmptyBody(body);
  }
  const value = decodeJsonBody(
    body,
    requestPath === "/v1/meeting-transcription/start"
      ? MAX_TRANSCRIPTION_BODY_BYTES
      : MAX_MEETING_BODY_BYTES,
  );
  if (value === null) return false;
  if (requestPath === "/v1/meeting-transcription/start") {
    return validTranscriptionStart(value);
  }
  if (requestPath === "/v1/meetings/live/start") return validLiveStart(value);
  if (/^\/v1\/meetings\/[0-9a-f]{32}\/generate$/u.test(requestPath)) {
    return validGenerate(value);
  }
  return false;
}

function decodeJsonBody(body, maxBytes) {
  if (typeof body !== "string" || body.length === 0) return null;
  let bytes;
  try {
    bytes = Buffer.from(body, "base64");
  } catch {
    return null;
  }
  if (bytes.length === 0 || bytes.length > maxBytes) return null;
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return plainRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isEmptyBody(body) {
  if (body === null || body === undefined || body === "") return true;
  if (typeof body !== "string") return false;
  try {
    return Buffer.from(body, "base64").every((byte) => byte === 0x20
      || byte === 0x09 || byte === 0x0a || byte === 0x0d);
  } catch {
    return false;
  }
}

function validTranscriptionStart(value) {
  if (!exactKeys(value, new Set(["source", "inputPath"]), new Set(["source"]))) return false;
  if (!TRANSCRIPTION_SOURCES.has(value.source)) return false;
  if (value.source !== "audioUpload") return value.inputPath === undefined || value.inputPath === null;
  return typeof value.inputPath === "string"
    && value.inputPath.length > 0
    && path.isAbsolute(value.inputPath);
}

function validLiveStart(value) {
  if (!exactKeys(value, new Set(["kind", "title"]), new Set(["kind"]))) return false;
  if (!MEETING_KINDS.has(value.kind)) return false;
  if (value.title === undefined || value.title === null) return true;
  return typeof value.title === "string"
    && value.title.trim() === value.title
    && value.title.length > 0
    && Buffer.byteLength(value.title, "utf8") <= 256
    && !value.title.includes("\0");
}

function validGenerate(value) {
  if (!exactKeys(
    value,
    new Set(["outputs", "prompt", "modelId", "reasoningEffort"]),
    new Set(["outputs", "modelId", "reasoningEffort"]),
  )) return false;
  if (!Array.isArray(value.outputs)
    || value.outputs.length === 0
    || value.outputs.length > 3
    || new Set(value.outputs).size !== value.outputs.length
    || !value.outputs.every((output) => MINUTE_KINDS.has(output))) return false;
  const prompt = value.prompt === undefined ? "" : value.prompt;
  return typeof prompt === "string"
    && Buffer.byteLength(prompt, "utf8") <= 65_536
    && !prompt.includes("\0")
    && typeof value.modelId === "string"
    && value.modelId.length > 0
    && Buffer.byteLength(value.modelId, "utf8") <= 160
    && value.modelId.trim() === value.modelId
    && !/\p{Cc}/u.test(value.modelId)
    && REASONING_EFFORTS.has(value.reasoningEffort);
}

function exactKeys(value, allowed, required) {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.has(key))
    && [...required].every((key) => Object.hasOwn(value, key));
}

function plainRecord(value) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function hasMutationRequestId(headers) {
  if (!Array.isArray(headers)) return false;
  return headers.some((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const [name, value] = entry;
    const requestId = typeof value === "string" ? value.trim() : "";
    return String(name).toLowerCase() === "x-catalyst-request-id"
      && requestId.length > 0
      && requestId.length <= 128;
  });
}
