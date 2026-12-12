// Boundary: staged customer-data migration; rebases only filesystem paths proven to belong to
// the source data root. Callers must keep every writer frozen until the returned operation ends.

import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const BLOCK_CODE = "MIGRATION_PATH_REBASE_BLOCKED";

class PathRebaseBlocked extends Error {
  constructor(domain, reason, details = {}) {
    super(`Migration path rebase blocked: ${reason}`);
    this.block = { code: BLOCK_CODE, domain, reason, ...details };
  }
}

function blocked(error, domain) {
  if (error instanceof PathRebaseBlocked) {
    return { status: "blocked", block: error.block };
  }
  return {
    status: "blocked",
    block: { code: BLOCK_CODE, domain, reason: "operation-failed" },
  };
}

function pathApi(value) {
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(value)) return path.win32;
  if (path.posix.isAbsolute(value)) return path.posix;
  if (path.win32.isAbsolute(value)) return path.win32;
  return null;
}

function comparable(value, api) {
  const normalized = api === path.win32
    ? api.toNamespacedPath(api.normalize(value))
    : api.normalize(value);
  return api === path.win32 ? normalized.toLowerCase() : normalized;
}

function withoutWindowsNamespace(value) {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

function rawClaimsRoot(candidate, root, api) {
  const separators = api === path.win32 ? /[\\/]+/gu : /\/+/gu;
  const clean = (value) => (
    api === path.win32 ? withoutWindowsNamespace(value) : value
  ).replace(separators, api.sep);
  const left = api === path.win32 ? clean(candidate).toLowerCase() : clean(candidate);
  const rightValue = clean(root);
  const right = api === path.win32 ? rightValue.toLowerCase() : rightValue;
  return left === right || left.startsWith(right.endsWith(api.sep) ? right : `${right}${api.sep}`);
}

function insideRelative(root, candidate, api) {
  const relative = relativePath(root, candidate, api);
  return relative === "" || (!relative.startsWith("..") && !api.isAbsolute(relative));
}

function relativePath(root, candidate, api) {
  return api === path.win32
    ? api.relative(api.toNamespacedPath(root), api.toNamespacedPath(candidate))
    : api.relative(root, candidate);
}

function canonicalRoot(root, domain, label) {
  const api = pathApi(root);
  if (!api) throw new PathRebaseBlocked(domain, `${label}-root-not-absolute`);
  let canonical;
  try {
    const metadata = lstatSync(root);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new PathRebaseBlocked(domain, `${label}-root-unsafe`);
    }
    canonical = realpathSync.native(root);
  } catch (error) {
    if (error instanceof PathRebaseBlocked) throw error;
    throw new PathRebaseBlocked(domain, `${label}-root-unavailable`);
  }
  if (pathApi(canonical) !== api || comparable(canonical, api) !== comparable(root, api)) {
    throw new PathRebaseBlocked(domain, `${label}-root-not-canonical`);
  }
  return { api, root: canonical };
}

function logicalFinalRoot(finalTargetRoot, api, domain) {
  if (typeof finalTargetRoot !== "string" || pathApi(finalTargetRoot) !== api) {
    throw new PathRebaseBlocked(domain, "final-target-root-invalid");
  }
  const resolved = api.resolve(finalTargetRoot);
  let ancestor = resolved;
  while (!existsSync(ancestor)) {
    const parent = api.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  try {
    const metadata = lstatSync(ancestor);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new PathRebaseBlocked(domain, "final-target-root-unsafe");
    }
  } catch (error) {
    if (error instanceof PathRebaseBlocked) throw error;
    throw new PathRebaseBlocked(domain, "final-target-root-unavailable");
  }
  return resolved;
}

function createContext(sourceRoot, targetRoot, domain, {
  stagingRoot = targetRoot,
  finalTargetRoot = targetRoot,
} = {}) {
  const source = canonicalRoot(sourceRoot, domain, "source");
  const staging = canonicalRoot(stagingRoot, domain, "staging");
  if (source.api !== staging.api) {
    throw new PathRebaseBlocked(domain, "root-style-mismatch");
  }
  const finalRoot = logicalFinalRoot(finalTargetRoot, source.api, domain);
  if (insideRelative(source.root, staging.root, source.api)
    || insideRelative(staging.root, source.root, source.api)
    || insideRelative(source.root, finalRoot, source.api)
    || insideRelative(finalRoot, source.root, source.api)) {
    throw new PathRebaseBlocked(domain, "roots-overlap");
  }
  return {
    sourceRoot: source.root,
    stagingRoot: staging.root,
    finalTargetRoot: finalRoot,
    api: source.api,
    domain,
  };
}

function provePath(root, relative, expectedKind, domain, side, field, recordId) {
  const api = pathApi(root);
  if (relative === "" || relative.startsWith("..") || api.isAbsolute(relative)) {
    throw new PathRebaseBlocked(domain, `${side}-path-escape`, {
      field,
      recordId,
      relativePath: relative,
    });
  }
  const candidate = api.join(root, relative);
  let current = root;
  try {
    for (const component of relative.split(api.sep).filter(Boolean)) {
      current = api.join(current, component);
      const metadata = lstatSync(current);
      if (metadata.isSymbolicLink()) {
        throw new PathRebaseBlocked(domain, `${side}-path-symlink`, {
          field,
          recordId,
          relativePath: relative,
        });
      }
    }
    const metadata = lstatSync(candidate);
    if ((expectedKind === "file" && !metadata.isFile())
      || (expectedKind === "directory" && !metadata.isDirectory())
      || (!metadata.isFile() && !metadata.isDirectory())) {
      throw new PathRebaseBlocked(domain, `${side}-path-kind-mismatch`, {
        field,
        recordId,
        relativePath: relative,
      });
    }
    const canonical = realpathSync.native(candidate);
    if (!insideRelative(root, canonical, api)) {
      throw new PathRebaseBlocked(domain, `${side}-path-escape`, {
        field,
        recordId,
        relativePath: relative,
      });
    }
    return { canonical, kind: metadata.isFile() ? "file" : "directory" };
  } catch (error) {
    if (error instanceof PathRebaseBlocked) throw error;
    throw new PathRebaseBlocked(domain, `${side}-path-unavailable`, {
      field,
      recordId,
      relativePath: relative,
    });
  }
}

function rebaseAbsolute(value, context, {
  expectedKind,
  field,
  managedOnly = false,
  recordId,
} = {}) {
  if (typeof value !== "string" || !value) {
    throw new PathRebaseBlocked(context.domain, "path-value-invalid", { field, recordId });
  }
  const valueApi = pathApi(value);
  if (!valueApi) {
    throw new PathRebaseBlocked(context.domain, "path-not-absolute", { field, recordId });
  }
  if (valueApi !== context.api) {
    if (managedOnly) {
      throw new PathRebaseBlocked(context.domain, "managed-path-style-mismatch", { field, recordId });
    }
    return { changed: false, value };
  }

  const normalized = valueApi.normalize(value);
  const inside = insideRelative(context.sourceRoot, normalized, valueApi);
  if (!inside) {
    if (rawClaimsRoot(value, context.sourceRoot, valueApi)) {
      throw new PathRebaseBlocked(context.domain, "managed-path-escape", { field, recordId });
    }
    if (managedOnly) {
      throw new PathRebaseBlocked(context.domain, "managed-path-outside-source", { field, recordId });
    }
    return { changed: false, value };
  }

  const relative = relativePath(context.sourceRoot, normalized, valueApi);
  const source = provePath(
    context.sourceRoot,
    relative,
    expectedKind,
    context.domain,
    "source",
    field,
    recordId,
  );
  const target = provePath(
    context.stagingRoot,
    relative,
    expectedKind,
    context.domain,
    "target",
    field,
    recordId,
  );
  if (source.kind !== target.kind) {
    throw new PathRebaseBlocked(context.domain, "source-target-kind-mismatch", {
      field,
      recordId,
      relativePath: relative,
    });
  }
  return { changed: true, value: valueApi.join(context.finalTargetRoot, relative) };
}

function requireDatabasePath(databasePath, context) {
  if (!existsSync(databasePath)) {
    throw new PathRebaseBlocked(context.domain, "database-missing");
  }
  const api = context.api;
  const normalized = api.normalize(databasePath);
  if (!insideRelative(context.stagingRoot, normalized, api)) {
    throw new PathRebaseBlocked(context.domain, "database-outside-target");
  }
  const relative = relativePath(context.stagingRoot, normalized, api);
  provePath(context.stagingRoot, relative, "file", context.domain, "target", "database", null);
}

function requireColumns(database, table, columns, domain) {
  const present = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
  if (!columns.every((column) => present.has(column))) {
    throw new PathRebaseBlocked(domain, "sqlite-schema-unsupported", { table });
  }
}

function applySqliteChanges(database, statement, changes, fault) {
  if (!changes.length) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    for (let index = 0; index < changes.length; index += 1) {
      statement.run(...changes[index]);
      fault?.(index + 1);
    }
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      throw new PathRebaseBlocked("sqlite", "sqlite-rollback-failed");
    }
    throw error;
  }
}

export function rebaseStateDatabase({
  sourceRoot, targetRoot, stagingRoot, finalTargetRoot, databasePath, fault,
} = {}) {
  const domain = "runtime-state";
  let database;
  try {
    const context = createContext(sourceRoot, targetRoot, domain, { stagingRoot, finalTargetRoot });
    requireDatabasePath(databasePath, context);
    database = new DatabaseSync(databasePath);
    requireColumns(database, "threads", ["id", "cwd", "rollout_path"], domain);
    const changes = [];
    for (const row of database.prepare("SELECT id,cwd,rollout_path FROM threads").all()) {
      const cwd = rebaseAbsolute(row.cwd, context, {
        expectedKind: "directory",
        field: "cwd",
        recordId: row.id,
      });
      const rollout = row.rollout_path == null
        ? { changed: false, value: null }
        : rebaseAbsolute(row.rollout_path, context, {
          expectedKind: "file",
          field: "rollout_path",
          managedOnly: true,
          recordId: row.id,
        });
      if (cwd.changed || rollout.changed) changes.push([cwd.value, rollout.value, row.id]);
    }
    applySqliteChanges(
      database,
      database.prepare("UPDATE threads SET cwd=?,rollout_path=? WHERE id=?"),
      changes,
      fault,
    );
    return { status: "ok", domain, updated: changes.length };
  } catch (error) {
    return blocked(error, domain);
  } finally {
    database?.close();
  }
}

export function rebaseMeetingDatabase({
  sourceRoot, targetRoot, stagingRoot, finalTargetRoot, databasePath, fault,
} = {}) {
  const domain = "meetings";
  let database;
  try {
    const context = createContext(sourceRoot, targetRoot, domain, { stagingRoot, finalTargetRoot });
    requireDatabasePath(databasePath, context);
    database = new DatabaseSync(databasePath);
    requireColumns(database, "meetings", ["meeting_id", "thread_id", "workspace_path"], domain);
    const changes = [];
    for (const row of database.prepare(
      "SELECT meeting_id,thread_id,workspace_path FROM meetings",
    ).all()) {
      if (row.thread_id == null && row.workspace_path == null) continue;
      if (row.thread_id == null || row.workspace_path == null) {
        throw new PathRebaseBlocked(domain, "meeting-thread-workspace-inconsistent", {
          recordId: row.meeting_id,
        });
      }
      const workspace = rebaseAbsolute(row.workspace_path, context, {
        expectedKind: "directory",
        field: "workspace_path",
        recordId: row.meeting_id,
      });
      if (workspace.changed) changes.push([workspace.value, row.meeting_id]);
    }
    applySqliteChanges(
      database,
      database.prepare("UPDATE meetings SET workspace_path=? WHERE meeting_id=?"),
      changes,
      fault,
    );
    return { status: "ok", domain, updated: changes.length };
  } catch (error) {
    return blocked(error, domain);
  } finally {
    database?.close();
  }
}

function rebaseAutomationDraft(raw, context, recordId, field) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new PathRebaseBlocked(context.domain, "automation-draft-invalid", { field, recordId });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PathRebaseBlocked(context.domain, "automation-draft-invalid", { field, recordId });
  }
  const workspace = rebaseAbsolute(value.workspace, context, {
    expectedKind: "directory",
    field: `${field}.workspace`,
    recordId,
  });
  if (!workspace.changed) return { changed: false, value: raw };
  return { changed: true, value: JSON.stringify({ ...value, workspace: workspace.value }) };
}

export function rebaseAutomationDatabase({
  sourceRoot, targetRoot, stagingRoot, finalTargetRoot, databasePath, fault,
} = {}) {
  const domain = "automations";
  let database;
  try {
    const context = createContext(sourceRoot, targetRoot, domain, { stagingRoot, finalTargetRoot });
    requireDatabasePath(databasePath, context);
    database = new DatabaseSync(databasePath);
    requireColumns(database, "automation_definitions", ["id", "draft_json"], domain);
    requireColumns(database, "automation_runs", ["id", "execution_draft_json"], domain);
    const definitionChanges = [];
    const runChanges = [];
    for (const row of database.prepare("SELECT id,draft_json FROM automation_definitions").all()) {
      const next = rebaseAutomationDraft(row.draft_json, context, row.id, "draft_json");
      if (next.changed) definitionChanges.push([next.value, row.id]);
    }
    for (const row of database.prepare(
      "SELECT id,execution_draft_json FROM automation_runs WHERE execution_draft_json IS NOT NULL",
    ).all()) {
      const next = rebaseAutomationDraft(
        row.execution_draft_json,
        context,
        row.id,
        "execution_draft_json",
      );
      if (next.changed) runChanges.push([next.value, row.id]);
    }
    database.exec("BEGIN IMMEDIATE");
    try {
      const updateDefinition = database.prepare(
        "UPDATE automation_definitions SET draft_json=? WHERE id=?",
      );
      const updateRun = database.prepare(
        "UPDATE automation_runs SET execution_draft_json=? WHERE id=?",
      );
      let applied = 0;
      for (const change of definitionChanges) {
        updateDefinition.run(...change);
        fault?.(++applied);
      }
      for (const change of runChanges) {
        updateRun.run(...change);
        fault?.(++applied);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return {
      status: "ok",
      domain,
      definitionsUpdated: definitionChanges.length,
      runsUpdated: runChanges.length,
    };
  } catch (error) {
    return blocked(error, domain);
  } finally {
    database?.close();
  }
}

function transferSource(raw, context, recordId) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new PathRebaseBlocked(context.domain, "transfer-source-invalid", { recordId });
  }
  if (value?.kind !== "file") return { changed: false, value: raw, sourceKey: null };
  const rebased = rebaseAbsolute(value.absolutePath, context, {
    expectedKind: "file",
    field: "source_ref.absolutePath",
    recordId,
  });
  if (!rebased.changed) return { changed: false, value: raw, sourceKey: null };
  return {
    changed: true,
    value: JSON.stringify({ ...value, absolutePath: rebased.value }),
    sourceKey: `file:${rebased.value}`,
  };
}

function transferResolved(raw, kind, context, recordId) {
  if (raw == null || kind !== "attachment") return { changed: false, value: raw };
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new PathRebaseBlocked(context.domain, "transfer-result-invalid", { recordId });
  }
  if (value?.kind !== "attachment") {
    throw new PathRebaseBlocked(context.domain, "transfer-result-invalid", { recordId });
  }
  const rebased = rebaseAbsolute(value.path, context, {
    expectedKind: "file",
    field: "resolved_value.path",
    recordId,
  });
  return rebased.changed
    ? { changed: true, value: JSON.stringify({ ...value, path: rebased.value }) }
    : { changed: false, value: raw };
}

export function rebaseTransferStationDatabase({
  sourceRoot, targetRoot, stagingRoot, finalTargetRoot, databasePath, fault,
} = {}) {
  const domain = "transfer-station";
  let database;
  try {
    const context = createContext(sourceRoot, targetRoot, domain, { stagingRoot, finalTargetRoot });
    requireDatabasePath(databasePath, context);
    database = new DatabaseSync(databasePath);
    requireColumns(database, "items", [
      "id", "source_key", "source_ref", "resolved_kind", "resolved_value",
    ], domain);
    const rows = database.prepare(
      "SELECT id,source_key,source_ref,resolved_kind,resolved_value FROM items",
    ).all();
    const changes = [];
    const resultingKeys = new Set();
    for (const row of rows) {
      const source = transferSource(row.source_ref, context, row.id);
      const resolved = transferResolved(
        row.resolved_value,
        row.resolved_kind,
        context,
        row.id,
      );
      const sourceKey = source.sourceKey ?? row.source_key;
      if (resultingKeys.has(sourceKey)) {
        throw new PathRebaseBlocked(domain, "transfer-source-conflict", { recordId: row.id });
      }
      resultingKeys.add(sourceKey);
      if (source.changed || resolved.changed) {
        changes.push([sourceKey, source.value, resolved.value, row.id]);
      }
    }
    applySqliteChanges(
      database,
      database.prepare(
        "UPDATE items SET source_key=?,source_ref=?,resolved_value=? WHERE id=?",
      ),
      changes,
      fault,
    );
    return { status: "ok", domain, updated: changes.length };
  } catch (error) {
    return blocked(error, domain);
  } finally {
    database?.close();
  }
}

function rebaseJsonPaths(value, context, recordId, field = "$") {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry, index) => {
      const result = rebaseJsonPaths(entry, context, recordId, `${field}[${index}]`);
      changed ||= result.changed;
      return result.value;
    });
    return { changed, value: next };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next = {};
    for (const [key, entry] of Object.entries(value)) {
      const result = rebaseJsonPaths(entry, context, recordId, `${field}.${key}`);
      changed ||= result.changed;
      next[key] = result.value;
    }
    return { changed, value: next };
  }
  if (typeof value !== "string" || !pathApi(value)) return { changed: false, value };
  const result = rebaseAbsolute(value, context, { field, recordId });
  return { changed: result.changed, value: result.value };
}

function stageProjection(pathname, bytes, mode) {
  const temporary = `${pathname}.rebase-${randomUUID()}.tmp`;
  let descriptor;
  try {
    descriptor = openSync(temporary, "wx", mode & 0o777);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    return temporary;
  } catch (error) {
    if (descriptor != null) closeSync(descriptor);
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function rebaseConversationProjectionDirectory({
  sourceRoot,
  targetRoot,
  stagingRoot,
  finalTargetRoot,
  projectionRoot,
  fault,
} = {}) {
  const domain = "conversation-projections";
  const staged = [];
  const published = [];
  try {
    const context = createContext(sourceRoot, targetRoot, domain, { stagingRoot, finalTargetRoot });
    const relativeRoot = relativePath(context.stagingRoot, projectionRoot, context.api);
    provePath(
      context.stagingRoot,
      relativeRoot,
      "directory",
      domain,
      "target",
      "projectionRoot",
      null,
    );
    for (const entry of readdirSync(projectionRoot, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^[0-9a-f]{64}\.json$/u.test(entry.name)) {
        throw new PathRebaseBlocked(domain, "projection-entry-unknown", { recordId: entry.name });
      }
      const pathname = path.join(projectionRoot, entry.name);
      const metadata = lstatSync(pathname);
      let document;
      try {
        document = JSON.parse(readFileSync(pathname, "utf8"));
      } catch {
        throw new PathRebaseBlocked(domain, "projection-json-invalid", { recordId: entry.name });
      }
      const rebased = rebaseJsonPaths(document, context, entry.name);
      if (!rebased.changed) continue;
      staged.push({
        pathname,
        temporary: stageProjection(
          pathname,
          `${JSON.stringify(rebased.value)}\n`,
          metadata.mode,
        ),
        backup: `${pathname}.rebase-${randomUUID()}.previous`,
      });
    }
    for (let index = 0; index < staged.length; index += 1) {
      const item = staged[index];
      renameSync(item.pathname, item.backup);
      try {
        renameSync(item.temporary, item.pathname);
      } catch (error) {
        renameSync(item.backup, item.pathname);
        throw error;
      }
      published.push(item);
      fault?.(index + 1);
    }
    for (const item of published) rmSync(item.backup, { force: true });
    return { status: "ok", domain, updated: staged.length };
  } catch (error) {
    let rollbackFailed = false;
    for (const item of [...published].reverse()) {
      try {
        rmSync(item.pathname, { force: true });
        renameSync(item.backup, item.pathname);
      } catch {
        rollbackFailed = true;
      }
    }
    for (const item of staged) {
      rmSync(item.temporary, { force: true });
      if (!published.includes(item)) rmSync(item.backup, { force: true });
    }
    return rollbackFailed
      ? { status: "blocked", block: { code: BLOCK_CODE, domain, reason: "projection-rollback-failed" } }
      : blocked(error, domain);
  }
}
