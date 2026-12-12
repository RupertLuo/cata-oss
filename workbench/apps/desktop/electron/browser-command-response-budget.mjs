const SMALL_RESPONSE_BYTES = 256 * 1024;
const EXTRACT_RESPONSE_BYTES = 1024 * 1024;
const GENERAL_RESULT_BYTES = 4 * 1024 * 1024;
const LARGE_RESULT_BYTES = 16 * 1024 * 1024;

const LARGE_CDP_METHODS = /^(?:DOMSnapshot\.|HeapProfiler\.|IO\.read$|Network\.getResponseBody$|Page\.captureScreenshot$|Profiler\.|Tracing\.)/u;

export const BROWSER_RESPONSE_TOO_LARGE_ERROR = "Browser command response exceeds the allowed size.";

export function browserCommandResponseLimit(command = {}) {
  const action = String(command.action || "");
  if (action === "browser-use-js" || action === "browser-use-reset") return LARGE_RESULT_BYTES;
  if (action === "extract") return EXTRACT_RESPONSE_BYTES;
  if (action === "network-capture-read") return LARGE_RESULT_BYTES;
  if (action === "cdp") {
    return LARGE_CDP_METHODS.test(String(command.cdpMethod || ""))
      ? LARGE_RESULT_BYTES
      : GENERAL_RESULT_BYTES;
  }
  if (action === "exec" || action === "screenshot") return GENERAL_RESULT_BYTES;
  return SMALL_RESPONSE_BYTES;
}

export function enforceBrowserCommandResponseBudget(command, result, maxBytes = browserCommandResponseLimit(command)) {
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(result ?? null));
  } catch {
    return responseFailure(command, result, "Browser command response is not serializable.");
  }
  if (size <= maxBytes) return result;
  return responseFailure(
    command,
    result,
    BROWSER_RESPONSE_TOO_LARGE_ERROR,
  );
}

function responseFailure(command, result, error) {
  return {
    id: boundedString(result?.id ?? command?.id, 256),
    ok: false,
    error,
    ...copyBoundedString(result, "session", 128),
    ...copyBoundedString(result, "surface", 64),
    ...copyBoundedString(result, "window_mode", 32),
    ...copyBrowserScope(result?.browserScope),
  };
}

function copyBoundedString(value, key, maxBytes) {
  const bounded = boundedString(value?.[key], maxBytes);
  return bounded ? { [key]: bounded } : {};
}

function copyBrowserScope(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const serviceInstanceId = boundedString(value.serviceInstanceId, 128);
  const ownerNamespaceId = boundedString(value.ownerNamespaceId, 128);
  if (!serviceInstanceId || !ownerNamespaceId || !Number.isSafeInteger(value.accountEpoch)) return {};
  return { browserScope: { serviceInstanceId, accountEpoch: value.accountEpoch, ownerNamespaceId } };
}

function boundedString(value, maxBytes) {
  if (typeof value !== "string" || Buffer.byteLength(value) > maxBytes || value.includes("\0")) return "";
  return value;
}
