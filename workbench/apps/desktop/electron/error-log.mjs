// Boundary: durable Electron diagnostics; accepts only bounded scalar records and never request data.

import callbackFileSystem from "node:fs";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import properLockfile from "proper-lockfile";
import { sanitizeDiagnosticLocations } from "./safe-diagnostic-location.mjs";

export const ERROR_LOG_MAX_BYTES = 4 * 1024 * 1024;
export const ERROR_LOG_QUEUE_CAPACITY = 256;
export const ERROR_LOG_RECORD_SCHEMA_VERSION = 2;

export function installProcessOutputErrorGuards(processTarget) {
  const streams = [...new Set([processTarget?.stdout, processTarget?.stderr])]
    .filter((stream) => typeof stream?.on === "function");
  const ignoreOutputFailure = () => {};
  for (const stream of streams) stream.on("error", ignoreOutputFailure);
  return () => {
    for (const stream of streams) stream.removeListener?.("error", ignoreOutputFailure);
  };
}

export function reportDiagnosticSinkFailure(operation) {
  const message = `[catalyst-diagnostics] ${operation}:diagnostic_sink_failed`;
  try {
    const stderr = process.stderr;
    // A blocked diagnostic fallback must drop evidence instead of growing the output queue.
    if (stderr?.destroyed || stderr?.writableEnded || stderr?.writableNeedDrain) return;
    stderr?.write?.(`${message}\n`);
    return;
  } catch {
    try {
      console.error(message);
    } catch {
      // The error log and both static fallbacks are unavailable; do not recurse or throw.
    }
  }
}

const DEFAULT_FILE_SYSTEM = { lstat, mkdir, open, realpath, rename, stat, unlink };

const MAX_DIAGNOSTIC_CHARS = 2_048;
const MAX_UNTRUSTED_INPUT_CODE_UNITS = MAX_DIAGNOSTIC_CHARS * 8;
const REDACTED = "[REDACTED]";
const LEVELS = new Set(["error", "warn"]);
const SOURCES = new Set(["runtime", "local-core", "core", "local-api", "renderer", "electron", "native"]);
const RECORD_KEYS = new Set([
  "timestamp",
  "level",
  "source",
  "operation",
  "status",
  "code",
  "message",
  "action",
  "retryable",
  "diagnostic",
  "errorId",
  "context",
]);
const DIAGNOSTIC_KEYS = new Set(["rawCode", "rawMessage", "rawAction"]);
const CONTEXT_KEYS = new Set([
  "diagnosticSessionId", "navigationGeneration", "navigationId", "processInstanceId",
  "serviceGeneration", "serviceInstanceId", "operationId",
]);
const SAFE_IDENTITY = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|[A-Za-z0-9][A-Za-z0-9_-]{7,63})$/u;
const SAFE_CODE = /^[A-Za-z0-9_]{1,64}$/u;
const SAFE_RAW_CODE = /^(?:[A-Za-z0-9_]{1,64}|-[0-9]{1,10})$/u;
const SAFE_OPERATION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SENSITIVE_KEYS = [
  "refresh_token",
  "authorization",
  "access_token",
  "set-cookie",
  "passphrase",
  "password",
  "api_key",
  "session",
  "secret",
  "cookie",
  "token",
];
const WHOLE_LINE_KEYS = new Set(["authorization", "cookie", "set-cookie"]);
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainRecord(value) {
  if (!isRecord(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function hasOnlyKeys(value, allowed) {
  try {
    return Object.keys(value).every((key) => allowed.has(key));
  } catch {
    return false;
  }
}

function invalidRecord() {
  return new TypeError("Invalid diagnostic record.");
}

function codePointSize(value, index) {
  return value.codePointAt(index) > 0xffff ? 2 : 1;
}

function skipCsi(value, index, limit) {
  while (index < limit) {
    const code = value.codePointAt(index);
    index += codePointSize(value, index);
    if (code >= 0x40 && code <= 0x7e) break;
  }
  return index;
}

function skipControlString(value, index, limit, allowBell) {
  while (index < limit) {
    const code = value.codePointAt(index);
    if (allowBell && code === 0x07) return index + 1;
    if (code === 0x9c) return index + 1;
    if (code === 0x1b && index + 1 < limit && value.charCodeAt(index + 1) === 0x5c) {
      return index + 2;
    }
    index += codePointSize(value, index);
  }
  return limit;
}

function skipEscape(value, index, limit) {
  const afterEscape = index + 1;
  if (afterEscape >= limit) return limit;
  const code = value.codePointAt(afterEscape);
  const next = afterEscape + codePointSize(value, afterEscape);
  if (code === 0x5b) return skipCsi(value, next, limit);
  if (code === 0x5d) return skipControlString(value, next, limit, true);
  if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
    return skipControlString(value, next, limit, false);
  }

  let cursor = afterEscape;
  while (cursor < limit) {
    const current = value.codePointAt(cursor);
    if (current < 0x20 || current > 0x2f) break;
    cursor += codePointSize(value, cursor);
  }
  if (cursor < limit) {
    const final = value.codePointAt(cursor);
    if (final >= 0x30 && final <= 0x7e) return cursor + codePointSize(value, cursor);
  }
  return next;
}

/**
 * Read one logical display character without ever building an unredacted intermediary. ECMA-48
 * control strings are skipped as units, so their payload cannot manufacture text delimiters.
 */
function nextVisible(value, index, limit) {
  while (index < limit) {
    const code = value.codePointAt(index);
    const size = codePointSize(value, index);
    if (code === 0x1b) {
      index = skipEscape(value, index, limit);
      continue;
    }
    if (code === 0x9b) {
      index = skipCsi(value, index + size, limit);
      continue;
    }
    if (code === 0x9d) {
      index = skipControlString(value, index + size, limit, true);
      continue;
    }
    if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      index = skipControlString(value, index + size, limit, false);
      continue;
    }

    const character = String.fromCodePoint(code);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || DEFAULT_IGNORABLE.test(character)) {
      index += size;
      continue;
    }
    return { character, start: index, next: index + size };
  }
  return null;
}

function isWhitespace(character) {
  return /^\s$/u.test(character);
}

function isKeyCharacter(character) {
  return /^[A-Za-z0-9_-]$/u.test(character);
}

function matchVisibleToken(value, index, token, limit) {
  let cursor = index;
  for (const expected of token) {
    const visible = nextVisible(value, cursor, limit);
    if (visible === null || visible.character.toLowerCase() !== expected) return null;
    cursor = visible.next;
  }
  return cursor;
}

function skipVisibleWhitespace(value, index, limit) {
  let cursor = index;
  while (true) {
    const visible = nextVisible(value, cursor, limit);
    if (visible === null || !isWhitespace(visible.character)) return visible;
    cursor = visible.next;
  }
}

function quotedExtent(value, opening, limit) {
  let cursor = opening.next;
  let escaped = false;
  while (true) {
    const visible = nextVisible(value, cursor, limit);
    if (visible === null) {
      return { contentStart: opening.next, end: limit, suffixStart: null, suffixEnd: null };
    }
    if (!escaped && visible.character === opening.character) {
      return {
        contentStart: opening.next,
        end: visible.next,
        suffixStart: visible.start,
        suffixEnd: visible.next,
      };
    }
    if (visible.character === "\\" && !escaped) {
      escaped = true;
    } else {
      escaped = false;
    }
    cursor = visible.next;
  }
}

function parenthesizedExtent(value, opening, limit) {
  let cursor = opening.next;
  let depth = 1;
  let quote = null;
  let escaped = false;
  while (true) {
    const visible = nextVisible(value, cursor, limit);
    if (visible === null) {
      return { contentStart: opening.next, end: limit, suffixStart: null, suffixEnd: null };
    }
    if (quote !== null) {
      if (!escaped && visible.character === quote) quote = null;
      if (visible.character === "\\" && !escaped) escaped = true;
      else escaped = false;
      cursor = visible.next;
      continue;
    }
    if (visible.character === '"' || visible.character === "'") {
      quote = visible.character;
      cursor = visible.next;
      continue;
    }
    if (visible.character === "(") depth += 1;
    if (visible.character === ")") {
      depth -= 1;
      if (depth === 0) {
        return {
          contentStart: opening.next,
          end: visible.next,
          suffixStart: visible.start,
          suffixEnd: visible.next,
        };
      }
    }
    cursor = visible.next;
  }
}

function isUnquotedDelimiter(character) {
  return isWhitespace(character)
    || character === ","
    || character === ";"
    || character === "}"
    || character === "]"
    || character === "&";
}

function unquotedExtent(value, start, limit) {
  const redactedEnd = matchVisibleToken(value, start, REDACTED.toLowerCase(), limit);
  if (redactedEnd !== null) {
    const afterMarker = nextVisible(value, redactedEnd, limit);
    if (afterMarker === null || isUnquotedDelimiter(afterMarker.character)) {
      return { contentStart: start, end: redactedEnd, suffixStart: null, suffixEnd: null };
    }
  }
  let cursor = redactedEnd ?? start;
  while (true) {
    const visible = nextVisible(value, cursor, limit);
    if (visible === null) return { contentStart: start, end: limit, suffixStart: null, suffixEnd: null };
    if (isUnquotedDelimiter(visible.character)) {
      return { contentStart: start, end: visible.start, suffixStart: null, suffixEnd: null };
    }
    cursor = visible.next;
  }
}

function scalarExtent(value, start, limit) {
  const opening = nextVisible(value, start, limit);
  if (opening?.character === '"' || opening?.character === "'") {
    return quotedExtent(value, opening, limit);
  }
  if (opening?.character === "(") return parenthesizedExtent(value, opening, limit);
  return unquotedExtent(value, start, limit);
}

function bearerCredentialStart(value, start, limit) {
  const afterToken = matchVisibleToken(value, start, "bearer", limit);
  if (afterToken === null) return null;
  let visible = nextVisible(value, afterToken, limit);
  if (visible === null) return null;
  const hasHiddenSeparator = visible.start > afterToken;
  if (!hasHiddenSeparator && !isWhitespace(visible.character)) return null;
  if (isWhitespace(visible.character)) visible = skipVisibleWhitespace(value, afterToken, limit);
  return visible?.start ?? null;
}

function assignedValueExtent(value, start, limit, wholeLine) {
  if (wholeLine) {
    return { contentStart: start, end: limit, suffixStart: null, suffixEnd: null };
  }
  const credentialStart = bearerCredentialStart(value, start, limit);
  if (credentialStart !== null) {
    return {
      ...scalarExtent(value, credentialStart, limit),
      contentStart: start,
      suffixStart: null,
      suffixEnd: null,
    };
  }
  return scalarExtent(value, start, limit);
}

function matchAssignment(value, start, limit, previousVisible) {
  if (previousVisible !== null && isKeyCharacter(previousVisible)) return null;
  const first = nextVisible(value, start, limit);
  if (first === null) return null;
  const keyQuote = first.character === '"' || first.character === "'" ? first.character : null;
  const keyStart = keyQuote === null ? start : first.next;

  for (const key of SENSITIVE_KEYS) {
    let cursor = matchVisibleToken(value, keyStart, key, limit);
    if (cursor === null) continue;
    let visible = nextVisible(value, cursor, limit);
    if (keyQuote !== null) {
      if (visible?.character !== keyQuote) continue;
      cursor = visible.next;
      visible = nextVisible(value, cursor, limit);
    }
    if (visible !== null && isKeyCharacter(visible.character)) continue;
    visible = skipVisibleWhitespace(value, cursor, limit);
    if (visible === null || (visible.character !== "=" && visible.character !== ":")) continue;
    visible = skipVisibleWhitespace(value, visible.next, limit);
    if (visible === null) continue;
    const extent = assignedValueExtent(value, visible.start, limit, WHOLE_LINE_KEYS.has(key));
    return { ...extent, key, prefixEnd: extent.contentStart };
  }
  return null;
}

function matchBearer(value, start, limit, previousVisible) {
  if (previousVisible !== null && isKeyCharacter(previousVisible)) return null;
  const credentialStart = bearerCredentialStart(value, start, limit);
  if (credentialStart === null) return null;
  return {
    contentStart: credentialStart,
    end: limit,
    prefixEnd: credentialStart,
    suffixStart: null,
    suffixEnd: null,
  };
}

function redactSensitiveText(value) {
  const limit = Math.min(value.length, MAX_UNTRUSTED_INPUT_CODE_UNITS);
  const output = [];
  let outputLength = 0;
  let cursor = 0;
  let previousVisible = null;

  const appendCharacter = (character) => {
    if (outputLength >= MAX_DIAGNOSTIC_CHARS) return;
    output.push(character);
    outputLength += 1;
    previousVisible = character;
  };
  const appendRange = (start, end) => {
    let rangeCursor = start;
    while (rangeCursor < end && outputLength < MAX_DIAGNOSTIC_CHARS) {
      const visible = nextVisible(value, rangeCursor, Math.min(end, limit));
      if (visible === null) break;
      appendCharacter(visible.character);
      rangeCursor = visible.next;
    }
  };
  const appendRedaction = (match) => {
    appendRange(cursor, match.prefixEnd);
    for (const character of REDACTED) appendCharacter(character);
    if (match.suffixStart !== null) appendRange(match.suffixStart, match.suffixEnd);
    cursor = match.end;
  };

  while (cursor < limit && outputLength < MAX_DIAGNOSTIC_CHARS) {
    const visible = nextVisible(value, cursor, limit);
    if (visible === null) break;
    const assignment = matchAssignment(value, visible.start, limit, previousVisible);
    if (assignment !== null) {
      cursor = visible.start;
      appendRedaction(assignment);
      continue;
    }
    const bearer = matchBearer(value, visible.start, limit, previousVisible);
    if (bearer !== null) {
      cursor = visible.start;
      appendRedaction(bearer);
      continue;
    }
    appendCharacter(visible.character);
    cursor = visible.next;
  }
  return output.join("").trim();
}

function boundSanitizedText(value, limit) {
  let output = "";
  let length = 0;
  for (const character of value) {
    if (length >= limit) break;
    output += character;
    length += 1;
  }
  return output;
}

function sanitizeOptionalString(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalidRecord();
  const sanitized = redactSensitiveText(value);
  return sanitized || undefined;
}

function normalizeDiagnostic(value) {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value) || !hasOnlyKeys(value, DIAGNOSTIC_KEYS)) throw invalidRecord();
  const diagnostic = {};
  if (value.rawCode !== undefined) {
    if (typeof value.rawCode !== "string" || !SAFE_RAW_CODE.test(value.rawCode)) throw invalidRecord();
    diagnostic.rawCode = value.rawCode;
  }
  const rawMessage = sanitizeOptionalString(value.rawMessage);
  const rawAction = sanitizeOptionalString(value.rawAction);
  if (rawMessage !== undefined) {
    diagnostic.rawMessage = sanitizeDiagnosticLocations(rawMessage);
  }
  if (rawAction !== undefined) {
    diagnostic.rawAction = sanitizeDiagnosticLocations(rawAction);
  }
  return Object.keys(diagnostic).length > 0 ? diagnostic : undefined;
}

export function validateDiagnosticRecordInput(value) {
  try {
    if (!isPlainRecord(value) || !hasOnlyKeys(value, RECORD_KEYS)) throw invalidRecord();
    if (!LEVELS.has(value.level) || !SOURCES.has(value.source)) throw invalidRecord();
    if (typeof value.operation !== "string" || !SAFE_OPERATION.test(value.operation)) {
      throw invalidRecord();
    }
    if (value.status !== undefined
      && (!Number.isInteger(value.status) || value.status < 0 || value.status > 599)) {
      throw invalidRecord();
    }
    if (typeof value.code !== "string" || !SAFE_CODE.test(value.code)) throw invalidRecord();
    if (value.message !== undefined && typeof value.message !== "string") throw invalidRecord();
    if (value.action !== undefined && typeof value.action !== "string") throw invalidRecord();
    if (value.retryable !== undefined && typeof value.retryable !== "boolean") throw invalidRecord();
    if (value.diagnostic !== undefined) {
      if (!isPlainRecord(value.diagnostic) || !hasOnlyKeys(value.diagnostic, DIAGNOSTIC_KEYS)) {
        throw invalidRecord();
      }
      if (value.diagnostic.rawCode !== undefined
        && (typeof value.diagnostic.rawCode !== "string"
          || !SAFE_RAW_CODE.test(value.diagnostic.rawCode))) {
        throw invalidRecord();
      }
      if (value.diagnostic.rawMessage !== undefined
        && typeof value.diagnostic.rawMessage !== "string") {
        throw invalidRecord();
      }
      if (value.diagnostic.rawAction !== undefined
        && typeof value.diagnostic.rawAction !== "string") {
        throw invalidRecord();
      }
    }
    if (value.errorId !== undefined
      && (typeof value.errorId !== "string" || !SAFE_IDENTITY.test(value.errorId))) {
      throw invalidRecord();
    }
    if (value.context !== undefined) {
      if (!isPlainRecord(value.context) || !hasOnlyKeys(value.context, CONTEXT_KEYS)
        || Object.keys(value.context).length !== CONTEXT_KEYS.size) throw invalidRecord();
      for (const key of ["diagnosticSessionId", "processInstanceId"]) {
        if (typeof value.context[key] !== "string" || !SAFE_IDENTITY.test(value.context[key])) {
          throw invalidRecord();
        }
      }
      for (const key of ["navigationId", "serviceInstanceId", "operationId"]) {
        if (value.context[key] !== null
          && (typeof value.context[key] !== "string" || !SAFE_IDENTITY.test(value.context[key]))) {
          throw invalidRecord();
        }
      }
      for (const key of ["navigationGeneration", "serviceGeneration"]) {
        if (!Number.isSafeInteger(value.context[key]) || value.context[key] < 0) throw invalidRecord();
      }
    }
  } catch {
    throw invalidRecord();
  }
}

function normalizeRecord(value) {
  validateDiagnosticRecordInput(value);

  const boundedMessage = sanitizeOptionalString(value.message);
  const boundedAction = sanitizeOptionalString(value.action);
  const message = boundedMessage === undefined
    ? undefined
    : sanitizeDiagnosticLocations(boundedMessage);
  const action = boundedAction === undefined
    ? undefined
    : sanitizeDiagnosticLocations(boundedAction);
  const diagnostic = normalizeDiagnostic(value.diagnostic);
  const record = {
    timestamp: new Date().toISOString(),
    level: value.level,
    source: value.source,
    operation: value.operation,
    ...(value.status === undefined ? {} : { status: value.status }),
    code: value.code,
  };
  if (message !== undefined) record.message = message;
  if (action !== undefined) record.action = action;
  if (value.retryable !== undefined) record.retryable = value.retryable;
  if (diagnostic !== undefined) record.diagnostic = diagnostic;
  if (value.errorId !== undefined) record.errorId = value.errorId;
  if (value.context !== undefined) record.context = { ...value.context };
  return record;
}

export function sanitizeDiagnosticRecordInput(value) {
  return normalizeRecord(value);
}

export function validatePersistedDiagnosticRecord(value) {
  try {
    if (!isPlainRecord(value)
      || typeof value.timestamp !== "string"
      || new Date(value.timestamp).toISOString() !== value.timestamp) return null;
    const input = { ...value };
    delete input.timestamp;
    const normalized = normalizeRecord(input);
    delete normalized.timestamp;
    return JSON.stringify(normalized) === JSON.stringify(input) ? { ...value } : null;
  } catch {
    return null;
  }
}

function diagnosticRecordForExport(record) {
  return {
    ...record,
    ...(record.message === undefined
      ? {}
      : { message: sanitizeDiagnosticLocations(record.message) }),
    ...(record.action === undefined
      ? {}
      : { action: sanitizeDiagnosticLocations(record.action) }),
    ...(record.diagnostic === undefined
      ? {}
      : {
          diagnostic: {
            ...record.diagnostic,
            ...(record.diagnostic.rawMessage === undefined
              ? {}
              : { rawMessage: sanitizeDiagnosticLocations(record.diagnostic.rawMessage) }),
            ...(record.diagnostic.rawAction === undefined
              ? {}
              : { rawAction: sanitizeDiagnosticLocations(record.diagnostic.rawAction) }),
          },
        }),
  };
}

function parsePersistedDiagnosticLine(line) {
  try {
    return { status: "parsed", value: JSON.parse(line) };
  } catch {
    return { status: "corrupt" };
  }
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function identityBoundLockFileSystem(lockFile) {
  const expectedPath = path.resolve(lockFile);
  const markerName = `.catalyst-owner-${randomUUID()}`;
  const markerPath = path.join(expectedPath, markerName);
  let ownsMarker = false;
  let observedStale = null;
  const isLockPath = (candidate) => path.resolve(candidate) === expectedPath;
  const missing = () => Object.assign(new Error("The acquired diagnostic lock was replaced."), {
    code: "ENOENT",
  });
  const sameDirectory = (linked, identity) => linked.isDirectory()
    && !linked.isSymbolicLink()
    && linked.dev === identity.dev
    && linked.ino === identity.ino;
  const failAcquisition = (candidate, identity, failure, callback) => {
    callbackFileSystem.unlink(markerPath, (unlinkError) => {
      if (unlinkError && unlinkError.code !== "ENOENT") return callback(failure);
      callbackFileSystem.lstat(candidate, (identityError, linked) => {
        if (identityError || !sameDirectory(linked, identity)) return callback(failure);
        callbackFileSystem.readdir(candidate, (readError, entries) => {
          if (readError || entries.length !== 0) return callback(failure);
          callbackFileSystem.rmdir(candidate, () => callback(failure));
        });
      });
    });
  };
  const statUnownedLock = (candidate, callback) => {
    callbackFileSystem.lstat(candidate, (identityError, before) => {
      if (identityError) return callback(identityError);
      if (!before.isDirectory() || before.isSymbolicLink()) return callback(missing());
      callbackFileSystem.readdir(candidate, (readError, entries) => {
        if (readError) return callback(readError);
        const markers = entries.filter((entry) => entry.startsWith(".catalyst-owner-"));
        if (markers.length > 1) return callback(missing());
        const staleMarker = markers[0] ?? null;
        const target = staleMarker === null ? candidate : path.join(candidate, staleMarker);
        callbackFileSystem.stat(target, (statError, result) => {
          if (statError) return callback(statError);
          callbackFileSystem.lstat(candidate, (afterError, after) => {
            if (afterError
              || !after.isDirectory()
              || after.isSymbolicLink()
              || before.dev !== after.dev
              || before.ino !== after.ino) return callback(afterError ?? missing());
            observedStale = { dev: after.dev, ino: after.ino, marker: staleMarker };
            callback(null, result);
          });
        });
      });
    });
  };

  return {
    ...callbackFileSystem,
    mkdir(candidate, callback) {
      callbackFileSystem.mkdir(candidate, (error) => {
        if (error || !isLockPath(candidate)) return callback(error);
        callbackFileSystem.lstat(candidate, (identityError, linked) => {
          if (identityError
            || !linked.isDirectory()
            || linked.isSymbolicLink()) return callback(identityError ?? missing());
          const identity = { dev: linked.dev, ino: linked.ino };
          callbackFileSystem.lstat(candidate, (beforeWriteError, beforeWrite) => {
            if (beforeWriteError || !sameDirectory(beforeWrite, identity)) {
              return failAcquisition(
                candidate, identity, beforeWriteError ?? missing(), callback,
              );
            }
            callbackFileSystem.writeFile(markerPath, markerName, {
              encoding: "utf8",
              flag: "wx",
              mode: 0o600,
            }, (markerError) => {
              if (markerError) return failAcquisition(candidate, identity, markerError, callback);
              callbackFileSystem.lstat(candidate, (afterWriteError, afterWrite) => {
                if (afterWriteError || !sameDirectory(afterWrite, identity)) {
                  return failAcquisition(
                    candidate, identity, afterWriteError ?? missing(), callback,
                  );
                }
                callbackFileSystem.readdir(candidate, (readError, entries) => {
                  if (readError || entries.length !== 1 || entries[0] !== markerName) {
                    return failAcquisition(candidate, identity, readError ?? missing(), callback);
                  }
                  callbackFileSystem.lstat(markerPath, (markerStatError, marker) => {
                    if (markerStatError || !marker.isFile() || marker.isSymbolicLink() || marker.nlink !== 1) {
                      return failAcquisition(
                        candidate, identity, markerStatError ?? missing(), callback,
                      );
                    }
                    callbackFileSystem.lstat(candidate, (finalError, finalDirectory) => {
                      if (finalError || !sameDirectory(finalDirectory, identity)) {
                        return failAcquisition(
                          candidate, identity, finalError ?? missing(), callback,
                        );
                      }
                      ownsMarker = true;
                      callback(null);
                    });
                  });
                });
              });
            });
          });
        });
      });
    },
    stat(candidate, callback) {
      if (!isLockPath(candidate)) return callbackFileSystem.stat(candidate, callback);
      if (ownsMarker) return callbackFileSystem.stat(markerPath, callback);
      statUnownedLock(candidate, callback);
    },
    utimes(candidate, atime, mtime, callback) {
      if (!isLockPath(candidate)) {
        return callbackFileSystem.utimes(candidate, atime, mtime, callback);
      }
      if (!ownsMarker) return callback(missing());
      callbackFileSystem.utimes(markerPath, atime, mtime, callback);
    },
    rmdir(candidate, callback) {
      if (!isLockPath(candidate)) return callbackFileSystem.rmdir(candidate, callback);
      if (ownsMarker) {
        return callbackFileSystem.unlink(markerPath, (markerError) => {
          if (markerError) return callback(markerError);
          ownsMarker = false;
          callbackFileSystem.rmdir(candidate, callback);
        });
      }
      if (observedStale === null) return callback(missing());
      callbackFileSystem.lstat(candidate, (identityError, linked) => {
        if (identityError
          || !linked.isDirectory()
          || linked.isSymbolicLink()
          || linked.dev !== observedStale.dev
          || linked.ino !== observedStale.ino) return callback(identityError ?? missing());
        const removeDirectory = () => callbackFileSystem.rmdir(candidate, callback);
        if (observedStale.marker === null) return removeDirectory();
        callbackFileSystem.unlink(
          path.join(candidate, observedStale.marker),
          (markerError) => markerError ? callback(markerError) : removeDirectory(),
        );
      });
    },
    rmdirSync(candidate) {
      if (isLockPath(candidate) && ownsMarker) {
        try {
          callbackFileSystem.unlinkSync(markerPath);
        } catch (error) {
          if (error?.code === "ENOENT") return;
          throw error;
        }
        ownsMarker = false;
      }
      callbackFileSystem.rmdirSync(candidate);
    },
  };
}

/**
 * Open the production NDJSON error sink under the active Cata data root.
 *
 * `write` validates and enqueues only. A bounded serial worker performs every filesystem and lock
 * operation asynchronously, so a live lock owner or slow disk never stalls Electron's main turn.
 */
export function openErrorLog(dataRoot, {
  development = false,
  fileSystem = DEFAULT_FILE_SYSTEM,
  lockfile = properLockfile,
} = {}) {
  if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot)) {
    throw new TypeError("The diagnostic data root must be absolute.");
  }
  const root = path.resolve(dataRoot);
  const logDirectory = path.join(root, "logs");
  const file = path.join(logDirectory, "catalyst-errors.ndjson");
  if (!isContained(root, file)) throw new TypeError("The diagnostic log must remain inside the data root.");

  const state = {
    accepting: true,
    accepted: 0,
    closePromise: null,
    collectionCut: null,
    drainPromise: null,
    dropped: 0,
    pending: 0,
    persisted: 0,
    queue: [],
    rejected: 0,
    observedGenerations: { current: false, previous: false },
    waiters: [],
  };

  const prepareDirectory = async ({ create = true } = {}) => {
    try {
      if (create) await fileSystem.mkdir(logDirectory, { recursive: true });
      const canonicalRoot = await fileSystem.realpath(root);
      const canonicalDirectory = await fileSystem.realpath(logDirectory);
      if (!isContained(canonicalRoot, canonicalDirectory)) return null;
      const rootIdentity = await fileSystem.stat(canonicalRoot);
      const directoryIdentity = await fileSystem.stat(canonicalDirectory);
      if (!rootIdentity.isDirectory() || !directoryIdentity.isDirectory()) return null;
      const currentFile = path.join(canonicalDirectory, path.basename(file));
      return {
        canonicalRoot,
        canonicalDirectory,
        currentFile,
        previousFile: `${currentFile}.1`,
        lockFile: `${currentFile}.lock`,
        lockKey: `${currentFile}::${directoryIdentity.dev}:${directoryIdentity.ino}`,
        rootDev: rootIdentity.dev,
        rootIno: rootIdentity.ino,
        directoryDev: directoryIdentity.dev,
        directoryIno: directoryIdentity.ino,
      };
    } catch {
      reportDiagnosticSinkFailure("error-log.directory.prepare");
      return null;
    }
  };

  const sameContainment = (before, after) => after !== null
    && before.canonicalRoot === after.canonicalRoot
    && before.canonicalDirectory === after.canonicalDirectory
    && before.rootDev === after.rootDev
    && before.rootIno === after.rootIno
    && before.directoryDev === after.directoryDev
    && before.directoryIno === after.directoryIno;

  const ownsLock = (containment) => !containment.isCompromised();

  const inspectGeneration = async (candidate, containment) => {
    if (!ownsLock(containment)) return { exists: false, valid: false, size: 0 };
    try {
      const linked = await fileSystem.lstat(candidate);
      if (!ownsLock(containment)) return { exists: true, valid: false, size: 0 };
      if (!linked.isFile() || linked.isSymbolicLink() || linked.nlink !== 1) {
        return { exists: true, valid: false, size: linked.size };
      }
      const canonical = await fileSystem.realpath(candidate);
      if (!ownsLock(containment) || !isContained(containment.canonicalRoot, canonical)) {
        return { exists: true, valid: false, size: linked.size };
      }
      const named = await fileSystem.stat(candidate);
      if (!ownsLock(containment)
        || !named.isFile()
        || named.nlink !== 1
        || linked.dev !== named.dev
        || linked.ino !== named.ino) {
        return { exists: true, valid: false, size: named.size };
      }
      return {
        dev: named.dev,
        exists: true,
        ino: named.ino,
        valid: true,
        size: named.size,
      };
    } catch (error) {
      if (error?.code === "ENOENT" && ownsLock(containment)) {
        return { exists: false, valid: true, size: 0 };
      }
      return { exists: false, valid: false, size: 0 };
    }
  };

  const removeIfOversized = async (candidate, containment) => {
    const generation = await inspectGeneration(candidate, containment);
    if (!generation.valid) return false;
    if (!generation.exists || generation.size <= ERROR_LOG_MAX_BYTES) return true;
    if (!ownsLock(containment)) return false;
    try {
      await fileSystem.unlink(candidate);
      return ownsLock(containment);
    } catch {
      reportDiagnosticSinkFailure("error-log.generation.remove");
      return false;
    }
  };

  const rotate = async (containment) => {
    try {
      const current = await inspectGeneration(containment.currentFile, containment);
      if (!current.valid) return false;
      if (!current.exists) return true;
      if (!await removeIfOversized(containment.previousFile, containment)) return false;
      const previous = await inspectGeneration(containment.previousFile, containment);
      if (!previous.valid) return false;
      if (previous.exists) {
        if (!ownsLock(containment)) return false;
        await fileSystem.unlink(containment.previousFile);
        if (!ownsLock(containment)) return false;
      }
      const currentBeforeRename = await inspectGeneration(containment.currentFile, containment);
      if (!currentBeforeRename.valid || !currentBeforeRename.exists || !ownsLock(containment)) {
        return false;
      }
      await fileSystem.rename(containment.currentFile, containment.previousFile);
      if (!ownsLock(containment)) return false;
      const rotated = await inspectGeneration(containment.previousFile, containment);
      if (!rotated.valid
        || !rotated.exists
        || rotated.dev !== currentBeforeRename.dev
        || rotated.ino !== currentBeforeRename.ino) return false;
      return true;
    } catch {
      reportDiagnosticSinkFailure("error-log.rotation");
      return false;
    }
  };

  const withLock = async (operation, { retry = true } = {}) => {
    const beforeLock = await prepareDirectory();
    if (beforeLock === null) return false;
    let release = null;
    let compromised = false;
    const lockFileSystem = identityBoundLockFileSystem(beforeLock.lockFile);
    try {
      release = await lockfile.lock(beforeLock.lockKey, {
        fs: lockFileSystem,
        lockfilePath: beforeLock.lockFile,
        onCompromised: () => { compromised = true; },
        realpath: false,
        retries: retry
          ? {
              retries: 240,
              factor: 1,
              minTimeout: 5,
              maxTimeout: 5,
              randomize: false,
            }
          : 0,
        stale: 10_000,
      });
      const afterLock = await prepareDirectory({ create: false });
      if (!sameContainment(beforeLock, afterLock) || compromised) return false;
      const result = await operation({ ...beforeLock, isCompromised: () => compromised });
      return compromised ? false : result;
    } catch {
      reportDiagnosticSinkFailure("error-log.lock.operation");
      return false;
    } finally {
      if (release !== null) {
        try {
          await release();
        } catch {
          reportDiagnosticSinkFailure("error-log.lock.release");
        }
      }
    }
  };

  const openCurrent = async (containment) => {
    const existing = await inspectGeneration(containment.currentFile, containment);
    if (!existing.valid || !ownsLock(containment)) {
      throw new Error("The diagnostic log is not one regular owned generation.");
    }
    const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
    const handle = await fileSystem.open(
      containment.currentFile,
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | noFollow,
      0o600,
    );
    try {
      if (!ownsLock(containment)) throw new Error("The diagnostic log lock was compromised.");
      const opened = await handle.stat();
      if (!ownsLock(containment)) throw new Error("The diagnostic log lock was compromised.");
      const named = await fileSystem.stat(containment.currentFile);
      if (!ownsLock(containment)) throw new Error("The diagnostic log lock was compromised.");
      const canonicalFile = await fileSystem.realpath(containment.currentFile);
      if (!ownsLock(containment)
        || !opened.isFile()
        || opened.nlink !== 1
        || !named.isFile()
        || named.nlink !== 1
        || opened.dev !== named.dev
        || opened.ino !== named.ino
        || !isContained(containment.canonicalRoot, canonicalFile)) {
        throw new Error("The diagnostic log changed while it was being opened.");
      }
      return handle;
    } catch (error) {
      try {
        await handle.close();
      } catch {
        reportDiagnosticSinkFailure("error-log.containment.close");
      }
      throw error;
    }
  };

  const initialize = () => withLock(async (containment) => {
    if (!await removeIfOversized(containment.previousFile, containment)) return false;
    const current = await inspectGeneration(containment.currentFile, containment);
    if (!current.valid) return false;
    if (current.exists && current.size > ERROR_LOG_MAX_BYTES) {
      if (!ownsLock(containment)) return false;
      await fileSystem.unlink(containment.currentFile);
      if (!ownsLock(containment)) return false;
    } else if (current.exists
      && current.size === ERROR_LOG_MAX_BYTES
      && !await rotate(containment)) {
      return false;
    }
    if (!ownsLock(containment)) return false;
    const handle = await openCurrent(containment);
    await handle.close();
    const [openedCurrent, openedPrevious] = await Promise.all([
      inspectGeneration(containment.currentFile, containment),
      inspectGeneration(containment.previousFile, containment),
    ]);
    if (openedCurrent.valid && openedCurrent.exists) state.observedGenerations.current = true;
    if (openedPrevious.valid && openedPrevious.exists) state.observedGenerations.previous = true;
    return ownsLock(containment);
  }, { retry: false });

  const appendOne = async (bytes, containment) => {
    if (!ownsLock(containment)) return false;
    if (!await removeIfOversized(containment.previousFile, containment)) return false;
    let current = await inspectGeneration(containment.currentFile, containment);
    if (!current.valid) return false;
    if (current.exists && current.size > ERROR_LOG_MAX_BYTES) {
      if (!ownsLock(containment)) return false;
      await fileSystem.unlink(containment.currentFile);
      if (!ownsLock(containment)) return false;
      current = { exists: false, valid: true, size: 0 };
    }
    if (current.size + bytes.length > ERROR_LOG_MAX_BYTES
      && !await rotate(containment)) return false;

    let handle = null;
    let initialSize = null;
    let appended = false;
    let identity = null;
    try {
      handle = await openCurrent(containment);
      const opened = await handle.stat();
      initialSize = opened.size;
      identity = { dev: opened.dev, ino: opened.ino };
      if (!ownsLock(containment)) throw new Error("The diagnostic log lock was compromised.");
      if (initialSize + bytes.length > ERROR_LOG_MAX_BYTES) {
        throw new Error("The diagnostic record no longer fits in the current generation.");
      }
      let offset = 0;
      while (offset < bytes.length) {
        if (!ownsLock(containment)) throw new Error("The diagnostic log lock was compromised.");
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null);
        if (!ownsLock(containment)) throw new Error("The diagnostic log lock was compromised.");
        if (bytesWritten <= 0) throw new Error("Diagnostic append made no progress.");
        offset += bytesWritten;
      }
      if (!ownsLock(containment)) throw new Error("The diagnostic log lock was compromised.");
      appended = true;
    } catch {
      reportDiagnosticSinkFailure("error-log.append");
      if (handle !== null
        && Number.isSafeInteger(initialSize)
        && ownsLock(containment)) {
        try {
          await handle.truncate(initialSize);
          if (ownsLock(containment)) await handle.datasync();
        } catch {
          reportDiagnosticSinkFailure("error-log.append.rollback");
        }
      }
      appended = false;
    }
    if (!appended && handle !== null) {
      try {
        await handle.close();
      } catch {
        reportDiagnosticSinkFailure("error-log.append.close");
      }
    }
    return appended ? { handle, ...identity } : false;
  };

  const identityKey = ({ dev, ino }) => `${dev}:${ino}`;

  const namedGenerationIdentities = async (containment) => {
    const identities = new Set();
    for (const candidate of [containment.previousFile, containment.currentFile]) {
      const generation = await inspectGeneration(candidate, containment);
      if (!generation.valid) return null;
      if (generation.exists) identities.add(identityKey(generation));
    }
    return identities;
  };

  const makeDurableAndClose = async (written, containment) => {
    let durable = ownsLock(containment);
    const unique = new Map(written.map((entry) => [identityKey(entry), entry]));
    try {
      const before = await namedGenerationIdentities(containment);
      if (before === null || [...unique.keys()].some((key) => !before.has(key))) durable = false;
      if (durable) {
        for (const entry of unique.values()) {
          if (!ownsLock(containment)) {
            durable = false;
            break;
          }
          await entry.handle.datasync();
          if (!ownsLock(containment)) {
            durable = false;
            break;
          }
        }
      }
    } catch {
      reportDiagnosticSinkFailure("error-log.durability");
      durable = false;
    } finally {
      for (const entry of written) {
        try {
          await entry.handle.close();
          if (!ownsLock(containment)) durable = false;
        } catch {
          reportDiagnosticSinkFailure("error-log.durability.close");
          durable = false;
        }
      }
    }
    try {
      const after = await namedGenerationIdentities(containment);
      if (after === null || [...unique.keys()].some((key) => !after.has(key))) durable = false;
    } catch {
      reportDiagnosticSinkFailure("error-log.durability.identity");
      durable = false;
    }
    return durable;
  };

  const appendBatch = (batch) => withLock(async (containment) => {
    const written = [];
    for (const bytes of batch) {
      const result = await appendOne(bytes, containment);
      if (result === false) break;
      written.push(result);
    }
    const persisted = written.length > 0
      && await makeDurableAndClose(written, containment) ? written.length : 0;
    const [current, previous] = await Promise.all([
      inspectGeneration(containment.currentFile, containment),
      inspectGeneration(containment.previousFile, containment),
    ]);
    return {
      persisted,
      observedGenerations: {
        current: current.valid && current.exists,
        previous: previous.valid && previous.exists,
      },
    };
  });

  const ready = initialize().catch(() => {
    reportDiagnosticSinkFailure("error-log.initialize");
    return false;
  });

  const resolveIdleWaiters = () => {
    if (state.pending !== 0) return;
    for (const resolve of state.waiters.splice(0)) resolve();
  };
  const drain = async () => {
    await ready;
    while (state.queue.length > 0) {
      // Keep the cross-process lock interval below the bounded retry window even when a
      // durability barrier is slow. Smaller batches also give competing writers a chance
      // to acquire the lock between barriers.
      const batch = state.queue.splice(0, 8);
      let result = false;
      try {
        result = await appendBatch(batch);
      } catch {
        reportDiagnosticSinkFailure("error-log.batch");
      }
      const persisted = result === false ? 0 : result.persisted;
      state.persisted += persisted;
      if (result?.observedGenerations) {
        state.observedGenerations.current ||= result.observedGenerations.current;
        state.observedGenerations.previous ||= result.observedGenerations.previous;
      }
      state.dropped += batch.length - persisted;
      state.pending -= batch.length;
      if (persisted !== batch.length && state.queue.length > 0) {
        state.dropped += state.queue.length;
        state.pending -= state.queue.length;
        state.queue.length = 0;
      }
      resolveIdleWaiters();
      if (persisted === batch.length && state.queue.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  };
  const scheduleDrain = () => {
    if (state.drainPromise !== null) return;
    state.drainPromise = Promise.resolve()
      .then(drain)
      .finally(() => {
        state.drainPromise = null;
        if (state.queue.length > 0) scheduleDrain();
        else resolveIdleWaiters();
      });
  };
  const flush = async () => {
    await ready;
    if (state.pending !== 0) await new Promise((resolve) => state.waiters.push(resolve));
    return {
      accepted: state.accepted,
      persisted: state.persisted,
      dropped: state.dropped,
      rejected: state.rejected,
    };
  };

  const readGenerationForExport = async (candidate, containment) => {
    const generation = await inspectGeneration(candidate, containment);
    if (!generation.valid || generation.size > ERROR_LOG_MAX_BYTES) {
      return { status: "unavailable", bytes: null };
    }
    if (!generation.exists) return { status: "not_created", bytes: null };
    const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
    let handle = null;
    try {
      handle = await fileSystem.open(candidate, constants.O_RDONLY | noFollow);
      const opened = await handle.stat();
      const named = await fileSystem.stat(candidate);
      const canonical = await fileSystem.realpath(candidate);
      if (!ownsLock(containment)
        || !opened.isFile()
        || opened.nlink !== 1
        || named.nlink !== 1
        || opened.dev !== named.dev
        || opened.ino !== named.ino
        || opened.size > ERROR_LOG_MAX_BYTES
        || !isContained(containment.canonicalRoot, canonical)) {
        return { status: "unavailable", bytes: null };
      }
      const bytes = await handle.readFile();
      const after = await handle.stat();
      const namedAfter = await fileSystem.stat(candidate);
      if (!ownsLock(containment)
        || after.dev !== opened.dev
        || after.ino !== opened.ino
        || namedAfter.dev !== opened.dev
        || namedAfter.ino !== opened.ino) {
        return { status: "unavailable", bytes: null };
      }
      return { status: "present", bytes };
    } catch {
      reportDiagnosticSinkFailure("error-log.export.read");
      return { status: "unavailable", bytes: null };
    } finally {
      try {
        await handle?.close();
      } catch {
        reportDiagnosticSinkFailure("error-log.export.close");
      }
    }
  };

  const snapshotForExport = async (frozenWriter = null) => {
    const writer = frozenWriter ?? await flush();
    const snapshot = await withLock(async (containment) => {
      const records = [];
      const missingGenerations = [];
      let corruptRecordCount = 0;
      let truncated = false;
      for (const [name, candidate] of [
        ["previous", containment.previousFile],
        ["current", containment.currentFile],
      ]) {
        const generation = await readGenerationForExport(candidate, containment);
        if (generation.status === "not_created") {
          if (state.observedGenerations[name]) missingGenerations.push(name);
          continue;
        }
        if (generation.status !== "present") {
          missingGenerations.push(name);
          continue;
        }
        const lines = generation.bytes.toString("utf8").split("\n");
        if (lines.at(-1) === "") lines.pop();
        for (const line of lines) {
          const parsed = parsePersistedDiagnosticLine(line);
          if (parsed.status === "corrupt") {
            corruptRecordCount += 1;
            truncated = true;
            break;
          }
          const record = validatePersistedDiagnosticRecord(parsed.value);
          if (record === null) corruptRecordCount += 1;
          else records.push(diagnosticRecordForExport(record));
        }
      }
      return {
        schemaVersion: 1,
        recordSchemaVersion: ERROR_LOG_RECORD_SCHEMA_VERSION,
        records,
        corruptRecordCount,
        missingGenerations,
        truncated,
        writer: {
          accepted: writer.accepted,
          forwarded: null,
          persisted: writer.persisted,
          dropped: writer.dropped,
          rejected: writer.rejected,
          completeness: "exact",
        },
      };
    }, { retry: false });
    return snapshot || {
      schemaVersion: 1,
      recordSchemaVersion: ERROR_LOG_RECORD_SCHEMA_VERSION,
      records: [],
      corruptRecordCount: 0,
      missingGenerations: ["store"],
      truncated: true,
      writer: {
        accepted: writer.accepted,
        forwarded: null,
        persisted: writer.persisted,
        dropped: writer.dropped,
        rejected: writer.rejected,
        completeness: "lower_bound",
      },
    };
  };
  const hasCapacity = () => state.accepting && (state.collectionCut === null
    ? state.pending < ERROR_LOG_QUEUE_CAPACITY
    : state.collectionCut.queue.length < ERROR_LOG_QUEUE_CAPACITY);

  const releaseCollectionCut = async (cut) => {
    if (state.collectionCut !== cut || cut.released) return false;
    cut.released = true;
    await cut.ready.catch(() => {
      reportDiagnosticSinkFailure("error-log.collection-cut.release");
    });
    if (state.collectionCut !== cut) return false;
    state.collectionCut = null;
    state.rejected += cut.rejected;
    if (!state.accepting) {
      state.rejected += cut.queue.length;
      return true;
    }
    state.queue.push(...cut.queue);
    state.accepted += cut.queue.length;
    state.pending += cut.queue.length;
    if (cut.queue.length > 0) scheduleDrain();
    return true;
  };

  const beginCollectionCut = () => {
    if (state.collectionCut !== null) throw new Error("Error-log collection cut is already active.");
    const cut = { queue: [], rejected: 0, released: false, ready: null };
    state.collectionCut = cut;
    cut.ready = flush();
    return Object.freeze({
      async snapshotForExport() {
        if (state.collectionCut !== cut || cut.released) return undefined;
        return snapshotForExport(await cut.ready);
      },
      release: () => releaseCollectionCut(cut),
    });
  };

  return {
    path: file,
    hasCapacity,
    write(value) {
      const cut = state.collectionCut;
      if (!hasCapacity()) {
        if (cut === null) state.rejected += 1;
        else cut.rejected += 1;
        return false;
      }
      const record = sanitizeDiagnosticRecordInput(value);
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
      if (bytes.length > ERROR_LOG_MAX_BYTES) {
        if (cut === null) state.rejected += 1;
        else cut.rejected += 1;
        return false;
      }
      if (cut === null) {
        state.queue.push(bytes);
        state.accepted += 1;
        state.pending += 1;
        scheduleDrain();
      } else {
        cut.queue.push(bytes);
      }
      if (development) {
        try {
          console[record.level](`[catalyst-diagnostics] ${JSON.stringify(record)}`);
        } catch {
          reportDiagnosticSinkFailure("error-log.development-console");
        }
      }
      return true;
    },
    flush,
    beginCollectionCut,
    snapshotForExport,
    close() {
      if (state.closePromise !== null) return state.closePromise;
      state.accepting = false;
      state.closePromise = flush();
      return state.closePromise;
    },
  };
}

function hostMessage(error) {
  try {
    if (error instanceof Error && typeof error.message === "string") return error.message;
    if (isRecord(error) && typeof error.message === "string") return error.message;
    if (typeof error === "string") return error;
  } catch {
    reportDiagnosticSinkFailure("error-log.host-message");
  }
  return "Electron failure did not provide a specific reason.";
}

export function fromHostError(operation, error) {
  const code = operation === "electron.unhandledRejection"
    ? "unhandled_rejection"
    : "uncaught_exception";
  return {
    level: "error",
    source: "electron",
    operation,
    code,
    message: redactSensitiveText(hostMessage(error))
      || "Electron failure did not provide a specific reason.",
  };
}

export function installHostErrorCapture(processTarget, write, { persistFatal } = {}) {
  const safelyWrite = (record) => {
    try {
      write(record);
    } catch {
      reportDiagnosticSinkFailure("error-log.host-capture");
    }
  };
  const onUncaughtException = (error) => {
    const record = fromHostError("electron.uncaughtException", error);
    try {
      persistFatal?.(record);
    } catch {
      reportDiagnosticSinkFailure("error-log.fatal-persist");
    }
    safelyWrite(record);
  };
  const onUnhandledRejection = (error) => {
    safelyWrite(fromHostError("electron.unhandledRejection", error));
  };
  processTarget.on("uncaughtExceptionMonitor", onUncaughtException);
  processTarget.on("unhandledRejection", onUnhandledRejection);
  let installed = true;
  return () => {
    if (!installed) return;
    installed = false;
    processTarget.removeListener("uncaughtExceptionMonitor", onUncaughtException);
    processTarget.removeListener("unhandledRejection", onUnhandledRejection);
  };
}

function rendererConsoleRecord(event) {
  const severity = event.level === "warning" || event.level === "warn"
    ? "warn"
    : event.level === "error"
      ? "error"
      : null;
  if (!severity) return null;
  const message = typeof event.message === "string" ? event.message : "";
  const sanitizedMessage = redactSensitiveText(message);
  const source = typeof event.sourceId === "string"
    ? boundSanitizedText(redactSensitiveText(event.sourceId), 512).trim()
    : "";
  const line = Number.isSafeInteger(event.lineNumber) && event.lineNumber >= 0
    ? event.lineNumber
    : null;
  const location = source ? ` (${source}${line === null ? "" : `:${line}`})` : "";
  return {
    level: severity,
    source: "renderer",
    operation: "renderer.console",
    code: severity === "error" ? "console_error" : "console_warning",
    message: redactSensitiveText(`${sanitizedMessage}${location}`)
      || "Renderer console message was empty.",
  };
}

export function installRendererConsoleCapture(webContents, write, {
  hasCapacity = () => true,
} = {}) {
  const onConsoleMessage = (event) => {
    try {
      if (!hasCapacity()) return;
    } catch {
      reportDiagnosticSinkFailure("error-log.console-capacity");
      return;
    }
    const record = rendererConsoleRecord(event);
    if (!record) return;
    try {
      write(record);
    } catch {
      reportDiagnosticSinkFailure("error-log.renderer-console");
    }
  };
  webContents.on("console-message", onConsoleMessage);
  let installed = true;
  return () => {
    if (!installed) return;
    installed = false;
    webContents.removeListener("console-message", onConsoleMessage);
  };
}
