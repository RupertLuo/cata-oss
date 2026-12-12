export function createRequestId(prefix = "request"): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9-]/g, "-") || "request";
  return `${safePrefix}-${globalThis.crypto.randomUUID()}`;
}
