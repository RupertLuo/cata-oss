const ALLOWED_DESCRIPTOR_KEYS = new Set(["method", "path", "headers", "body"]);
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const RESERVED_HEADERS = new Set([
  "authorization",
  "origin",
  "x-catalyst-desktop-host-capability-token",
  "x-catalyst-diagnostic-operation-id",
]);

export const MAX_RENDERER_REQUEST_BODY_BYTES = 100 * 1024 * 1024;
const MAX_RENDERER_REQUEST_BODY_BASE64_BYTES = Math.ceil(MAX_RENDERER_REQUEST_BODY_BYTES / 3) * 4;
export const MAX_RENDERER_REQUEST_METHOD_BYTES = 32;
export const MAX_RENDERER_REQUEST_PATH_BYTES = 64 * 1024;
export const MAX_RENDERER_REQUEST_HEADER_COUNT = 128;
export const MAX_RENDERER_REQUEST_HEADER_NAME_BYTES = 256;
export const MAX_RENDERER_REQUEST_HEADER_VALUE_BYTES = 8 * 1024;
export const MAX_RENDERER_REQUEST_HEADERS_BYTES = 64 * 1024;

export const LOCAL_BACKEND_REQUEST_INVALID = "local_backend_request_invalid";
export const LOCAL_BACKEND_REQUEST_TOO_LARGE = "local_backend_request_too_large";

export class LocalBackendRequestPolicyError extends Error {
  constructor(status, code) {
    super(code);
    this.name = "LocalBackendRequestPolicyError";
    this.status = status;
    this.code = code;
  }
}

export function normalizeRendererLocalBackendRequest(value) {
  if (!plainObject(value)) invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string" || !ALLOWED_DESCRIPTOR_KEYS.has(key))
    || !Object.hasOwn(value, "method")
    || !Object.hasOwn(value, "path")) invalid();

  const method = boundedString(value.method, MAX_RENDERER_REQUEST_METHOD_BYTES);
  if (!method || !HTTP_TOKEN.test(method)) invalid();

  const path = boundedString(value.path, MAX_RENDERER_REQUEST_PATH_BYTES);
  if (!path || !path.startsWith("/") || path.includes("#") || containsUnsafeText(path)) invalid();

  const headers = normalizeHeaders(value.headers);
  const body = normalizeBody(value.body);
  return { method, path, headers, body };
}

export function isMainOwnedLocalBackendRequestHeader(name) {
  return typeof name === "string" && RESERVED_HEADERS.has(name.toLowerCase());
}

function normalizeHeaders(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid();
  if (value.length > MAX_RENDERER_REQUEST_HEADER_COUNT) tooLarge();

  let totalBytes = 0;
  const headers = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) invalid();
    const [name, headerValue] = entry;
    if (typeof name !== "string" || typeof headerValue !== "string") invalid();
    const nameBytes = Buffer.byteLength(name, "utf8");
    const valueBytes = Buffer.byteLength(headerValue, "utf8");
    if (nameBytes > MAX_RENDERER_REQUEST_HEADER_NAME_BYTES
      || valueBytes > MAX_RENDERER_REQUEST_HEADER_VALUE_BYTES) tooLarge();
    if (!name || !HTTP_TOKEN.test(name) || containsUnsafeHeaderValue(headerValue)) invalid();
    totalBytes += nameBytes + valueBytes;
    if (totalBytes > MAX_RENDERER_REQUEST_HEADERS_BYTES) tooLarge();
    if (!isMainOwnedLocalBackendRequestHeader(name)) headers.push([name, headerValue]);
  }
  return headers;
}

function normalizeBody(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid();
  if (value.length > MAX_RENDERER_REQUEST_BODY_BASE64_BYTES) tooLarge();
  const decodedBytes = canonicalBase64DecodedSize(value);
  if (decodedBytes === null) invalid();
  if (decodedBytes > MAX_RENDERER_REQUEST_BODY_BYTES) tooLarge();
  return value;
}

export function canonicalBase64DecodedSize(value) {
  if (typeof value !== "string") return null;
  if (value.length === 0) return 0;
  if (value.length % 4 !== 0) return null;

  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  const contentLength = value.length - padding;
  for (let index = 0; index < contentLength; index += 1) {
    const code = value.charCodeAt(index);
    if (!base64Code(code)) return null;
  }
  for (let index = contentLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return null;
  }
  if (padding === 2 && (base64Value(value.charCodeAt(contentLength - 1)) & 0x0f) !== 0) return null;
  if (padding === 1 && (base64Value(value.charCodeAt(contentLength - 1)) & 0x03) !== 0) return null;
  return (value.length / 4) * 3 - padding;
}

function base64Code(code) {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 43
    || code === 47;
}

function base64Value(code) {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  return code === 43 ? 62 : 63;
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function boundedString(value, maximumBytes) {
  if (typeof value !== "string") invalid();
  if (Buffer.byteLength(value, "utf8") > maximumBytes) tooLarge();
  return value;
}

function containsUnsafeText(value) {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function containsUnsafeHeaderValue(value) {
  return /[\u0000-\u0008\u000a-\u001f\u007f]/u.test(value);
}

function invalid() {
  throw new LocalBackendRequestPolicyError(400, LOCAL_BACKEND_REQUEST_INVALID);
}

function tooLarge() {
  throw new LocalBackendRequestPolicyError(413, LOCAL_BACKEND_REQUEST_TOO_LARGE);
}
