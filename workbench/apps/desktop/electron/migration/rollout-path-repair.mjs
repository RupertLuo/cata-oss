// Boundary: Electron Desktop Host startup migration for Agent Runtime rollout locations only.

import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const BOUNDED_REPAIR_STATE_TABLE = "catalyst_rollout_path_repair_state";

function samePath(left, right) {
  const normalize = (value) => process.platform === "win32"
    ? path.resolve(value).toLowerCase()
    : path.resolve(value);
  return normalize(left) === normalize(right);
}

function containedBy(candidate, root) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== ""
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function regularFile(candidate) {
  try {
    return lstatSync(candidate).isFile();
  } catch {
    return false;
  }
}

function canonicalPath(candidate) {
  try {
    return realpathSync(candidate);
  } catch {
    return null;
  }
}

function repairResult(checked, repaired, supported, bounded, truncated = false) {
  const result = { checked, repaired, supported };
  return bounded ? { ...result, truncated } : result;
}

export function rebasedRolloutPath(
  rolloutPath,
  codexHome,
  { isRegularFile = regularFile } = {},
) {
  if (typeof rolloutPath !== "string" || !rolloutPath) return null;
  const sessionsRoot = path.resolve(codexHome, "sessions");
  if (containedBy(rolloutPath, sessionsRoot) || samePath(rolloutPath, sessionsRoot)) return null;

  const parts = rolloutPath.replaceAll("\\", "/").split("/").filter(Boolean);
  const sessionsIndexes = parts.flatMap((part, index) => (part === "sessions" ? [index] : []));
  if (sessionsIndexes.length !== 1) return null;
  const [sessionsIndex] = sessionsIndexes;
  if (sessionsIndex === parts.length - 1) return null;

  const candidate = path.resolve(sessionsRoot, ...parts.slice(sessionsIndex + 1));
  if (!containedBy(candidate, sessionsRoot)) return null;
  if (path.extname(candidate).toLowerCase() !== ".jsonl") return null;
  if (!isRegularFile(candidate)) return null;

  const canonicalRoot = canonicalPath(sessionsRoot);
  const canonicalCandidate = canonicalPath(candidate);
  if (!canonicalRoot || !canonicalCandidate || !containedBy(canonicalCandidate, canonicalRoot)) {
    return null;
  }
  return candidate;
}

export function repairStaleRolloutPaths(
  codexHome,
  { isRegularFile, maxCandidates, onRawRow } = {},
) {
  const bounded = maxCandidates !== undefined;
  if (bounded && (!Number.isSafeInteger(maxCandidates) || maxCandidates <= 0)) {
    throw new RangeError("Rollout repair maxCandidates must be a positive safe integer.");
  }
  if (isRegularFile !== undefined && typeof isRegularFile !== "function") {
    throw new TypeError("Rollout repair isRegularFile must be a function.");
  }
  if (onRawRow !== undefined && typeof onRawRow !== "function") {
    throw new TypeError("Rollout repair onRawRow must be a function.");
  }
  const dbPath = path.join(codexHome, "state_5.sqlite");
  if (!existsSync(dbPath)) {
    return repairResult(0, 0, false, bounded);
  }

  const db = new DatabaseSync(dbPath);
  try {
    const columns = new Set(
      db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name),
    );
    if (!columns.has("id") || !columns.has("rollout_path")) {
      return repairResult(0, 0, false, bounded);
    }

    if (bounded) {
      const observedRolloutPath = onRawRow === undefined
        ? "rollout_path"
        : "catalyst_rollout_path_observe_raw_row(id, rollout_path)";
      if (onRawRow) {
        db.function("catalyst_rollout_path_observe_raw_row", (id, rolloutPath) => {
          onRawRow({ id, rolloutPath });
          return rolloutPath;
        });
      }
      const fromStart = db.prepare(`
        SELECT id, ${observedRolloutPath} AS rollout_path
        FROM threads
        ORDER BY id
        LIMIT ?
      `);
      const afterCursor = db.prepare(`
        SELECT id, ${observedRolloutPath} AS rollout_path
        FROM threads
        WHERE id > ?
        ORDER BY id
        LIMIT ?
      `);
      const candidateOptions = isRegularFile === undefined ? undefined : { isRegularFile };

      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS ${BOUNDED_REPAIR_STATE_TABLE} (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            last_thread_id TEXT
          )
        `);
        const cursor = db.prepare(
          `SELECT last_thread_id FROM ${BOUNDED_REPAIR_STATE_TABLE} WHERE singleton = 1`,
        ).get()?.last_thread_id ?? null;
        let rawRows = cursor === null
          ? fromStart.all(maxCandidates + 1)
          : afterCursor.all(cursor, maxCandidates + 1);
        if (cursor !== null && rawRows.length === 0) {
          rawRows = fromStart.all(maxCandidates + 1);
        }
        const truncated = rawRows.length > maxCandidates;
        const rows = truncated ? rawRows.slice(0, maxCandidates) : rawRows;
        const updates = rows.flatMap((row) => {
          const rolloutPath = rebasedRolloutPath(row.rollout_path, codexHome, candidateOptions);
          return rolloutPath ? [{ id: row.id, rolloutPath }] : [];
        });
        const update = db.prepare("UPDATE threads SET rollout_path = ? WHERE id = ?");
        for (const entry of updates) {
          update.run(entry.rolloutPath, entry.id);
        }
        db.prepare(`
          INSERT INTO ${BOUNDED_REPAIR_STATE_TABLE} (singleton, last_thread_id)
          VALUES (1, ?)
          ON CONFLICT(singleton) DO UPDATE SET last_thread_id = excluded.last_thread_id
        `).run(rows.at(-1)?.id ?? null);
        db.exec("COMMIT");
        return repairResult(rows.length, updates.length, true, true, truncated);
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }

    const rows = db.prepare(
      "SELECT id, rollout_path FROM threads WHERE rollout_path IS NOT NULL",
    ).all();
    const candidateOptions = isRegularFile === undefined ? undefined : { isRegularFile };
    const updates = rows.flatMap((row) => {
      const rolloutPath = rebasedRolloutPath(row.rollout_path, codexHome, candidateOptions);
      return rolloutPath ? [{ id: row.id, rolloutPath }] : [];
    });

    db.exec("BEGIN IMMEDIATE");
    try {
      const update = db.prepare("UPDATE threads SET rollout_path = ? WHERE id = ?");
      for (const entry of updates) {
        update.run(entry.rolloutPath, entry.id);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return repairResult(rows.length, updates.length, true, false);
  } finally {
    db.close();
  }
}
