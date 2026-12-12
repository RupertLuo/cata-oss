// Boundary: Electron desktop host; makes legacy (moonbridge) conversations visible and
// resumable in the workbench by patching the Agent Runtime state DB (legacy app-server) + rollout headers.
//
// Phase 0 findings this encodes:
//  - thread/list filters `thread_source IS NOT NULL` (+ model_provider='catalyst'); legacy
//    rows have thread_source=NULL / model_provider='moonbridge' -> hidden.
//  - Source of truth for real user conversations is agent-session.json (schema v3), not the
//    raw threads table (which also holds internal scratch/subagent threads).
//  - New rollouts carry `thread_source` inside their session_meta header; patching the legacy
//    header the same way lets a fresh Agent Runtime index them natively on first launch.

import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";
import { normalizeMigrationRoot } from "./source-identity.mjs";

export const THREAD_SOURCE = "catalyst:standard"; // must pass valid_workbench_thread_source()
export const NEW_PROVIDER = "catalyst";
// Columns the back-fill writes. We gate on column presence (robust across Agent Runtime
// schema bumps) rather than pinning an exact _sqlx_migrations version — the `thread_source`
// column was introduced at migration v30 and the set below has been stable since.
const REQUIRED_COLUMNS = [
  "id",
  "thread_source",
  "model_provider",
  "model",
  "title",
  "rollout_path",
];

// Legacy moonbridge model id -> catalyst-provider model id. Extend as providers are learned.
const MODEL_MAP = new Map([["deepseek-v4-pro", "deepseek/deepseek-v4-pro"]]);
const DEFAULT_NEW_MODEL = "deepseek/deepseek-v4-pro";

function mapModel(oldModel) {
  if (oldModel && MODEL_MAP.has(oldModel)) return MODEL_MAP.get(oldModel);
  if (oldModel && oldModel.includes("/")) return oldModel; // already namespaced
  return DEFAULT_NEW_MODEL;
}

function relativeWithin(root, candidate) {
  if (typeof candidate !== "string" || !candidate || !path.isAbsolute(candidate)) return null;
  const relative = path.relative(
    normalizeMigrationRoot(root),
    normalizeMigrationRoot(candidate),
  );
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : null;
}

function hasSafePathChain(root, candidate, { requireFile = false } = {}) {
  const canonicalRoot = normalizeMigrationRoot(root);
  const resolvedCandidate = path.resolve(candidate);
  const lexicalRelative = path.relative(canonicalRoot, resolvedCandidate);
  const candidatePath = lexicalRelative
    && !lexicalRelative.startsWith("..")
    && !path.isAbsolute(lexicalRelative)
    ? resolvedCandidate
    : normalizeMigrationRoot(candidate);
  const relative = path.relative(canonicalRoot, candidatePath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
  let current = canonicalRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (!existsSync(current)) return !requireFile;
    const entry = lstatSync(current);
    if (entry.isSymbolicLink()) return false;
  }
  if (!requireFile) return true;
  try {
    const canonicalFile = realpathSync.native(candidatePath);
    return relativeWithin(canonicalRoot, canonicalFile) !== null
      && lstatSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function targetRolloutPath(rolloutPath, { legacyRoot, targetRoot }) {
  const legacyRelative = relativeWithin(legacyRoot, rolloutPath);
  if (legacyRelative) return path.join(targetRoot, legacyRelative);
  return relativeWithin(targetRoot, rolloutPath) ? rolloutPath : null;
}

// Read the user-facing sessions (with a backing rollout thread) from agent-session.json.
export function readUserSessions(agentSessionPath) {
  const data = JSON.parse(readFileSync(agentSessionPath, "utf8"));
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  return sessions
    .filter((s) => s && typeof s.thread_id === "string" && s.thread_id)
    .map((s) => ({
      threadId: s.thread_id,
      name: typeof s.name === "string" && s.name ? s.name : null,
    }));
}

// Rewrite a rollout's session_meta header so a fresh Agent Runtime indexes it as a native
// Cata thread. Only touches the first JSONL line. Returns true if patched.
export function patchRolloutMeta(rolloutPath, { threadSource = THREAD_SOURCE } = {}) {
  let raw;
  try {
    raw = readFileSync(rolloutPath, "utf8");
  } catch {
    return false;
  }
  const nl = raw.indexOf("\n");
  const firstLine = nl === -1 ? raw : raw.slice(0, nl);
  const rest = nl === -1 ? "" : raw.slice(nl);
  let record;
  try {
    record = JSON.parse(firstLine);
  } catch {
    return false;
  }
  if (!record || record.type !== "session_meta" || !record.payload) return false;
  if (record.payload.thread_source && record.payload.model_provider === NEW_PROVIDER) {
    return false; // already native
  }
  record.payload.thread_source = threadSource;
  record.payload.model_provider = NEW_PROVIDER;
  // The rollout is the conversation's only source of truth. Use an exclusively-created UUID
  // sibling so a pre-existing user file or symlink can never be opened, truncated, or removed.
  const original = lstatSync(rolloutPath);
  if (!original.isFile() || original.isSymbolicLink()) {
    throw new Error("Migration rollout is not a regular file.");
  }
  const staging = `${rolloutPath}.migrating-${randomUUID()}`;
  let fd = null;
  let owned = null;
  try {
    fd = openSync(staging, "wx", original.mode & 0o777);
    owned = fstatSync(fd);
    writeFileSync(fd, JSON.stringify(record) + rest);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    const staged = lstatSync(staging);
    if (!staged.isFile()
      || staged.isSymbolicLink()
      || staged.dev !== owned.dev
      || staged.ino !== owned.ino) {
      throw new Error("Migration rollout staging path changed before publish.");
    }
    const current = lstatSync(rolloutPath);
    if (!current.isFile()
      || current.isSymbolicLink()
      || current.dev !== original.dev
      || current.ino !== original.ino) {
      throw new Error("Migration rollout changed before it could be published.");
    }
    renameSync(staging, rolloutPath);
    const published = lstatSync(rolloutPath);
    if (!published.isFile()
      || published.isSymbolicLink()
      || published.dev !== owned.dev
      || published.ino !== owned.ino) {
      throw new Error("Migration rollout changed while it was being published.");
    }
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (closeError) {
        // error-policy: best-effort staging close diagnostics cannot replace the patch failure
        recordElectronBestEffortFailure("migration.chat.staging-close", closeError);
      }
    }
    try {
      const staged = lstatSync(staging);
      if (owned && staged.dev === owned.dev && staged.ino === owned.ino) unlinkSync(staging);
    } catch (cleanupError) {
      if (cleanupError?.code !== "ENOENT") {
        // error-policy: best-effort staging cleanup cannot replace the authoritative rollout failure
        recordElectronBestEffortFailure("migration.chat.staging-cleanup", cleanupError);
      }
    }
    throw error;
  }
  return true;
}

// Patch the state DB `threads` table so the given sessions become visible + resumable.
// Existing rows are UPDATEd in place (the shared-home case). Rows absent from the DB are
// reported as `missing` — they rely on the Agent Runtime re-indexing the (header-patched)
// rollout on next launch, or a future explicit INSERT path.
//
// Returns { schemaVersion, supported, updated, alreadyVisible, missing }.
export function backfillStateThreads(stateDbPath, sessions, { dryRun = false } = {}) {
  const db = new DatabaseSync(stateDbPath);
  try {
    let schemaVersion = null;
    try {
      const schemaRow = db.prepare("SELECT MAX(version) AS v FROM _sqlx_migrations").get();
      schemaVersion = schemaRow && schemaRow.v != null ? Number(schemaRow.v) : null;
    } catch {
      schemaVersion = null; // table absent -> not our schema
    }
    const columns = new Set(
      db.prepare("PRAGMA table_info(threads)").all().map((c) => c.name),
    );
    const supported = REQUIRED_COLUMNS.every((c) => columns.has(c));
    if (!supported) {
      return { schemaVersion, supported: false, updated: 0, alreadyVisible: 0, missing: sessions.length };
    }

    const select = db.prepare(
      "SELECT id, model, thread_source, title FROM threads WHERE id = ?",
    );
    const update = db.prepare(
      "UPDATE threads SET thread_source = ?, model_provider = ?, model = ?, title = ? WHERE id = ?",
    );

    let updated = 0;
    let alreadyVisible = 0;
    let missing = 0;
    if (!dryRun) db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of sessions) {
        const row = select.get(s.threadId);
        if (!row) {
          missing += 1;
          continue;
        }
        if (row.thread_source != null) {
          alreadyVisible += 1;
          continue;
        }
        const newModel = mapModel(row.model);
        const title = s.name || row.title;
        if (!dryRun) {
          update.run(THREAD_SOURCE, NEW_PROVIDER, newModel, title, s.threadId);
        }
        updated += 1;
      }
      if (!dryRun) db.exec("COMMIT");
    } catch (err) {
      if (!dryRun) {
        try {
          db.exec("ROLLBACK");
        } catch (rollbackError) {
          // error-policy: best-effort rollback diagnostics cannot replace the authoritative migration failure
          recordElectronBestEffortFailure("migration.chat.rollback", rollbackError);
        }
      }
      throw err;
    }
    return { schemaVersion, supported: true, updated, alreadyVisible, missing };
  } finally {
    db.close();
  }
}

// Unified chat migration that works whether or not the target already has an Agent Runtime
// state DB. For each user session: UPDATE if the thread row exists (shared-home case), or
// copy its rollout + INSERT the transformed row from the legacy state DB (separate-home /
// Agent-Runtime-already-initialized case). Both branches patch the rollout header.
//
// Returns { supported, updated, inserted, alreadyVisible, missing, rolloutsCopied,
// rolloutPathsRebased }.
export function migrateChat({ legacyRoot, targetRoot, sessions, dryRun = false }) {
  const legacyDbPath = path.join(legacyRoot, "runtime", "agent-home", "state_5.sqlite");
  const targetDbPath = path.join(targetRoot, "runtime", "agent-home", "state_5.sqlite");
  if (!hasSafePathChain(targetRoot, targetDbPath, { requireFile: true })) {
    return { supported: false, updated: 0, inserted: 0, alreadyVisible: 0, missing: sessions.length, rolloutsCopied: 0, rolloutPathsRebased: 0 };
  }

  const target = new DatabaseSync(targetDbPath);
  const legacy = hasSafePathChain(legacyRoot, legacyDbPath, { requireFile: true })
    ? new DatabaseSync(legacyDbPath, { readOnly: true })
    : null;
  try {
    const columns = target.prepare("PRAGMA table_info(threads)").all().map((c) => c.name);
    const columnSet = new Set(columns);
    if (!REQUIRED_COLUMNS.every((c) => columnSet.has(c))) {
      return { supported: false, updated: 0, inserted: 0, alreadyVisible: 0, missing: sessions.length, rolloutsCopied: 0, rolloutPathsRebased: 0 };
    }

    const targetSelect = target.prepare(
      "SELECT thread_source, rollout_path, model, title FROM threads WHERE id = ?",
    );
    const updateStmt = target.prepare(
      "UPDATE threads SET thread_source = ?, model_provider = ?, model = ?, title = ?, rollout_path = ? WHERE id = ?",
    );
    const updateRolloutPathStmt = target.prepare(
      "UPDATE threads SET rollout_path = ? WHERE id = ?",
    );
    const insertStmt = target.prepare(
      `INSERT OR IGNORE INTO threads (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    );
    const legacySelectAll = legacy ? legacy.prepare("SELECT * FROM threads WHERE id = ?") : null;

    let updated = 0;
    let inserted = 0;
    let alreadyVisible = 0;
    let missing = 0;
    let rolloutsCopied = 0;
    let rolloutPathsRebased = 0;

    if (!dryRun) target.exec("BEGIN IMMEDIATE");
    try {
      for (const s of sessions) {
        const cur = targetSelect.get(s.threadId);
        if (cur) {
          const targetRollout = targetRolloutPath(cur.rollout_path, { legacyRoot, targetRoot });
          const safeTargetRollout = targetRollout
            && hasSafePathChain(targetRoot, targetRollout, { requireFile: true })
            ? targetRollout
            : null;
          if (cur.thread_source != null) {
            if (!dryRun && safeTargetRollout !== cur.rollout_path) {
              updateRolloutPathStmt.run(safeTargetRollout, s.threadId);
              rolloutPathsRebased += 1;
            }
            if (!dryRun && safeTargetRollout) patchRolloutMeta(safeTargetRollout);
            alreadyVisible += 1;
            continue;
          }
          if (!dryRun) {
            updateStmt.run(
              THREAD_SOURCE,
              NEW_PROVIDER,
              mapModel(cur.model),
              s.name || cur.title,
              safeTargetRollout,
              s.threadId,
            );
            if (safeTargetRollout) patchRolloutMeta(safeTargetRollout);
          }
          updated += 1;
          continue;
        }

        const legacyRow = legacySelectAll?.get(s.threadId);
        if (!legacyRow) {
          missing += 1;
          continue;
        }

        // Copy the rollout into the target home, preserving its sessions/YYYY/MM/DD path.
        let newRollout = null;
        const legacyRollout = legacyRow.rollout_path;
        const rel = relativeWithin(legacyRoot, legacyRollout);
        if (rel
          && hasSafePathChain(legacyRoot, legacyRollout, { requireFile: true })) {
          const candidate = path.join(targetRoot, rel);
          if (hasSafePathChain(targetRoot, candidate)) {
            newRollout = candidate;
            if (!dryRun && !existsSync(candidate)) {
              mkdirSync(path.dirname(newRollout), { recursive: true });
              if (!hasSafePathChain(targetRoot, newRollout)) {
                throw new Error("Target rollout path became unsafe during migration.");
              }
              copyFileSync(legacyRollout, newRollout);
              rolloutsCopied += 1;
            }
          }
        }

        const outRow = {
          ...legacyRow,
          thread_source: THREAD_SOURCE,
          model_provider: NEW_PROVIDER,
          model: mapModel(legacyRow.model),
          title: s.name || legacyRow.title,
          rollout_path: newRollout,
        };
        if (!dryRun) {
          insertStmt.run(...columns.map((c) => outRow[c] ?? null));
          if (newRollout && existsSync(newRollout)) patchRolloutMeta(newRollout);
        }
        inserted += 1;
      }
      if (!dryRun) target.exec("COMMIT");
    } catch (err) {
      if (!dryRun) {
        try {
          target.exec("ROLLBACK");
        } catch (rollbackError) {
          // error-policy: best-effort rollback diagnostics cannot replace the authoritative migration failure
          recordElectronBestEffortFailure("migration.chat.rollback", rollbackError);
        }
      }
      throw err;
    }
    return {
      supported: true,
      updated,
      inserted,
      alreadyVisible,
      missing,
      rolloutsCopied,
      rolloutPathsRebased,
    };
  } finally {
    target.close();
    legacy?.close();
  }
}
