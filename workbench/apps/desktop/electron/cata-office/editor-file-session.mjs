import { normalizeEditorOpenOptions } from "./editor-open-options.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { convertDelimitedWorkbook } from "./delimited-conversion.mjs";
import { CSV_MAX_BYTES, CSV_LIMIT_MESSAGE } from "./delimited-limits.mjs";

const KIND_BY_EXTENSION = Object.freeze({
  ".docx": "document",
  ".pptx": "presentation",
  ".xlsx": "spreadsheet",
  ".csv": "spreadsheet",
  ".tsv": "spreadsheet",
  ".xls": "spreadsheet",
  ".xlsm": "spreadsheet",
});

const DEFAULT_MAXIMUM_BYTES = 128 * 1024 * 1024;

/**
 * Main-process-only file sessions for the embedded human Office editors.
 *
 * This is deliberately not a transport abstraction. It has no ports, tokens, routes,
 * remote commands, or agent revision stream. The host binds a session to one WebContents
 * and only exposes load/save through its own IPC handlers.
 */
export function createCataOfficeEditorFileSessions({
  fileSystem = {
    lstat,
    readFile,
    realpath,
    rename,
    unlink,
    writeFile,
  },
  maximumBytes = DEFAULT_MAXIMUM_BYTES,
  sessionIdFactory = randomUUID,
  temporaryIdFactory = randomUUID,
  pathApi = path,
} = {}) {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new TypeError("Cata Office maximum file size is invalid.");
  }
  const sessions = new Map();

  async function open(candidatePath, options) {
    const policy = normalizeEditorOpenOptions(options);
    assertAbsolutePath(candidatePath, pathApi);
    const canonicalPath = await fileSystem.realpath(candidatePath);
    assertAbsolutePath(canonicalPath, pathApi);
    const kind = kindForPath(canonicalPath, pathApi);
    const stats = await fileSystem.lstat(canonicalPath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error("Cata Office editor requires a regular Office file.");
    }
    const extension = pathApi.extname(canonicalPath).toLowerCase();
    const legacy = extension === ".xls";
    const delimited = extension === ".csv" || extension === ".tsv";
    if ([".xls", ".xlsm", ".tsv"].includes(extension) && !policy.readOnly)
      throw new Error("此格式仅支持只读预览。");
    if ((delimited || legacy) && stats.size > CSV_MAX_BYTES) throw new Error(CSV_LIMIT_MESSAGE);
    const bytes = await readOfficeBytes(canonicalPath, kind, delimited || legacy);
    if (policy.expectedDigest && digestOf(bytes) !== `sha256:${policy.expectedDigest}`) {
      throw new Error("source_snapshot_integrity_failed");
    }
    const converted = delimited
      ? await convertDelimitedWorkbook("import", bytes, { delimiter: extension === ".tsv" ? "\t" : "," })
      : legacy ? await convertDelimitedWorkbook("legacyImport", bytes) : null;
    if (converted) assertOfficeBytes(converted.bytes, kind, maximumBytes);
    const id = sessionIdFactory();
    if (typeof id !== "string" || id.length === 0 || sessions.has(id)) {
      throw new Error("Cata Office editor session id is invalid.");
    }
    const session = {
      id,
      canonicalPath,
      readOnly: policy.readOnly,
      kind,
      revision: 0,
      digest: digestOf(bytes),
      bytes: converted?.bytes ?? bytes,
      delimitedFormat: converted?.format ?? null,
      closed: false,
    };
    sessions.set(id, session);
    // This result is Main-process-only. The Host uses canonicalPath solely to deduplicate native
    // BrowserViews; it must never be sent through the preload bridge.
    return Object.freeze({ ...publicSession(session), canonicalPath });
  }

  async function load(id) {
    const session = requireSession(id);
    return {
      ...publicSession(session),
      bytes: Buffer.from(session.bytes),
    };
  }

  async function save(id, { expectedRevision, bytes } = {}) {
    const session = requireSession(id);
    if (session.readOnly) throw new CataOfficeEditorFileSessionError("READ_ONLY", "来源快照为只读，不能保存修改。");
    if (
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      expectedRevision !== session.revision
    ) {
      throw new CataOfficeEditorFileSessionError(
        "STALE_REVISION",
        "Cata Office editor save revision is stale.",
      );
    }
    const normalizedBytes = normalizeBytes(bytes);
    assertOfficeBytes(normalizedBytes, session.kind, maximumBytes);
    const sourceBytes = session.delimitedFormat
      ? (await convertDelimitedWorkbook("export", normalizedBytes, session.delimitedFormat)).bytes
      : normalizedBytes;
    // A document may be closed while its worker is converting; never write after close.
    requireSession(id);
    assertOfficeBytes(sourceBytes, session.kind, maximumBytes, Boolean(session.delimitedFormat));

    // Check the canonical path again before replacing it. An external writer wins over a stale
    // editor session; the renderer receives a conflict instead of silently overwriting content.
    const resolvedNow = await fileSystem.realpath(session.canonicalPath);
    if (normalizePath(resolvedNow, pathApi) !== normalizePath(session.canonicalPath, pathApi)) {
      throw new CataOfficeEditorFileSessionError(
        "PATH_CHANGED",
        "Cata Office editor file path changed outside the session.",
      );
    }
    const existingBytes = await readOfficeBytes(session.canonicalPath, session.kind, Boolean(session.delimitedFormat));
    if (digestOf(existingBytes) !== session.digest) {
      throw new CataOfficeEditorFileSessionError(
        "EXTERNAL_MODIFICATION",
        "Cata Office editor file changed outside the editor.",
      );
    }

    const temporaryPath = pathApi.join(
      pathApi.dirname(session.canonicalPath),
      `.${pathApi.basename(session.canonicalPath)}.cata-office-${temporaryIdFactory()}.tmp`,
    );
    try {
      await fileSystem.writeFile(temporaryPath, sourceBytes, { flag: "wx" });
      await fileSystem.rename(temporaryPath, session.canonicalPath);
    } catch (error) {
      await fileSystem.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    session.bytes = Buffer.from(normalizedBytes);
    session.digest = digestOf(sourceBytes);
    session.revision += 1;
    return publicSession(session);
  }

  function close(id) {
    const session = sessions.get(id);
    if (!session || session.closed) return false;
    session.closed = true;
    sessions.delete(id);
    return true;
  }

  function requireSession(id) {
    if (typeof id !== "string") {
      throw new CataOfficeEditorFileSessionError(
        "UNKNOWN_SESSION",
        "Cata Office editor session is unavailable.",
      );
    }
    const session = sessions.get(id);
    if (!session || session.closed) {
      throw new CataOfficeEditorFileSessionError(
        "UNKNOWN_SESSION",
        "Cata Office editor session is unavailable.",
      );
    }
    return session;
  }

  async function readOfficeBytes(filePath, kind, delimited = false) {
    const bytes = Buffer.from(await fileSystem.readFile(filePath));
    if (delimited && bytes.length > CSV_MAX_BYTES) throw new Error(CSV_LIMIT_MESSAGE);
    assertOfficeBytes(bytes, kind, maximumBytes, delimited);
    return bytes;
  }

  return Object.freeze({ close, load, open, save });
}

export class CataOfficeEditorFileSessionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CataOfficeEditorFileSessionError";
    this.code = code;
  }
}

function publicSession(session) {
  return Object.freeze({
    id: session.id,
    kind: session.kind,
    revision: session.revision,
    digest: session.digest,
    ...(session.readOnly ? { readOnly: true } : {}),
  });
}

function assertAbsolutePath(value, pathApi) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !pathApi.isAbsolute(value)
  ) {
    throw new TypeError("Cata Office editor path must be absolute.");
  }
}

function kindForPath(filePath, pathApi) {
  const extension = pathApi.extname(filePath).toLowerCase();
  const kind = KIND_BY_EXTENSION[extension];
  if (!kind) {
    throw new Error("Cata Office editor supports only DOCX, XLSX, PPTX, and CSV files.");
  }
  return kind;
}

function normalizeBytes(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  throw new TypeError("Cata Office editor save bytes are invalid.");
}

function assertOfficeBytes(bytes, kind, maximumBytes, delimited = false) {
  if ((!delimited && bytes.length === 0) || bytes.length > maximumBytes) {
    throw new CataOfficeEditorFileSessionError(
      "INVALID_SIZE",
      "Cata Office editor file size is invalid.",
    );
  }
  if (delimited) return;
  // DOCX, XLSX and PPTX are Open Packaging Convention ZIP packages. This intentionally performs
  // only an inexpensive boundary check; each editor remains the authority for parsing its format.
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new CataOfficeEditorFileSessionError(
      "INVALID_PACKAGE",
      `Cata Office editor received an invalid ${kind} package.`,
    );
  }
}

function digestOf(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function normalizePath(value, pathApi) {
  const normalized = pathApi.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
