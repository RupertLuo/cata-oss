import { createHash } from "node:crypto";

function bytes(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

function normalizeLineEndings(value) {
  return Buffer.from(bytes(value).toString("utf8").replace(/\r\n?|\n/gu, "\n"), "utf8");
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function desktopRuntimeLockDigest(value) {
  return sha256(normalizeLineEndings(value));
}

export function desktopRuntimeLockDigestVariants(value) {
  const lf = normalizeLineEndings(value);
  const crlf = Buffer.from(lf.toString("utf8").replaceAll("\n", "\r\n"), "utf8");
  return new Set([sha256(lf), sha256(crlf)]);
}
