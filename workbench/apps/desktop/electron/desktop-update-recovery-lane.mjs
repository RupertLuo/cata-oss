export function isDesktopUpdateRecoveryRead(descriptor) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) return false;
  if (Object.hasOwn(descriptor, "body") && descriptor.body !== null && descriptor.body !== undefined) {
    return false;
  }
  if (String(descriptor.method || "GET").toUpperCase() !== "GET") return false;
  const requestPath = String(descriptor.path || "");
  return requestPath === "/v1/bootstrap"
    || requestPath === "/v1/snapshot"
    || /^\/v1\/threads\/[^/?#]{1,512}$/u.test(requestPath);
}
