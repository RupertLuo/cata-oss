// Boundary: frozen customer-data migration; creates logical SQLite backups in an owned staging
// root. It never checkpoints, writes, renames, or removes the source database and its sidecars.

import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, realpathSync, rmSync, statSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const BLOCK_CODE = "MIGRATION_SQLITE_SNAPSHOT_BLOCKED";

export const KNOWN_CUSTOMER_SQLITE_DATABASES = Object.freeze([
  // Never select identity-bearing columns from this database. Snapshot/reconciliation evidence
  // is restricted to integrity, schema, aggregate table counts, and whole-file hashes.
  spec("account-owner-registry-v1.sqlite3", [
    "owner_namespaces", "resource_owners", "legacy_claim_receipts", "legacy_claim_policy",
  ], [{ table: "workspace_mutation_receipts", sinceVersion: 4 }]),
  spec("automations-v1.sqlite3", [
    "automation_definitions", "automation_runs",
  ], [
    { table: "automation_mutation_receipts", sinceVersion: 7 },
    {
      table: "automation_mutation_deliveries",
      sinceVersion: 8,
      priorVersionEquivalent: { table: "automation_mutation_receipts", sinceVersion: 7 },
    },
  ]),
  spec("model-usage-v1.sqlite3", [
    "usage_metadata", "usage_events", "usage_dead_letters", "usage_quarantine",
  ]),
  spec("runtime/agent-home/state_5.sqlite", ["threads"]),
  spec("meetings/meeting-v1.sqlite3", [
    "meetings", "live_sessions", "segments", "sources", "jobs", "job_turns",
    "transcripts", "minute_versions",
  ], [{ table: "live_transcript_segments", sinceVersion: 5 }]),
  spec("transfer-station-v1/transfer-station-v1.sqlite3", ["items"]),
  spec("selected-channel/wechat/wechat-v1.sqlite3", [
    "wechat_categories", "wechat_accounts", "wechat_articles",
  ]),
  // N-1 can still have the pre-adoption WeChat store at the Selected Channel root. The current
  // store adopts this exact schema on first open, so it is customer state, not an unknown DB.
  spec("selected-channel/selected-channel-v1.sqlite3", [
    "wechat_categories", "wechat_accounts", "wechat_articles",
  ]),
  spec("selected-channel/rss/rss-v1.sqlite3", ["rss_sources", "rss_articles"]),
  spec("selected-channel/followed-companies/followed-companies-v1.sqlite3", [
    "followed_companies", "followed_company_update_runs", "followed_company_events",
  ]),
  spec("selected-channel/home/home-v1.sqlite3", [
    "home_conversations", "home_preferences", "home_turn_snapshots",
  ]),
  spec("research-repository/broker-reports/broker-reports.sqlite3", ["reports", "sync_state"]),
]);

const SCAN_ROOTS = [
  "runtime/agent-home",
  "meetings",
  "transfer-station-v1",
  "selected-channel",
  "research-repository",
];
const REGENERABLE_DATABASE_PREFIXES = ["runtime/agent-home/logs_2.sqlite"];
// The adoption transaction retains this closed, already-migrated generation for traceability.
// It is copied as a frozen ordinary file; a sidecar would mean it is not actually closed.
export const FROZEN_COPY_ONLY_SQLITE_FILES = Object.freeze([
  "selected-channel/wechat/wechat-v1.superseded.sqlite3",
]);
const FROZEN_COPY_ONLY_DATABASES = new Set(FROZEN_COPY_ONLY_SQLITE_FILES);

function spec(relativePath, countTables, versionedCountTables = []) {
  return Object.freeze({
    relativePath,
    countTables: Object.freeze(countTables),
    ...(versionedCountTables.length > 0 ? {
      versionedCountTables: Object.freeze(versionedCountTables.map((entry) => Object.freeze(entry))),
    } : {}),
  });
}

function block(reason, details = {}) {
  return { status: "blocked", block: { code: BLOCK_CODE, reason, ...details } };
}

function canonicalDirectory(root, label) {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new Error(`${label}-invalid`);
  const metadata = lstatSync(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`${label}-unsafe`);
  return realpathSync.native(root);
}

function safeRelative(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : null;
}

function insideOrSame(root, candidate) {
  return candidate === root || Boolean(safeRelative(root, candidate));
}

async function discoverSqliteFiles(sourceRoot) {
  const found = new Set();
  const visit = async (relativeDirectory) => {
    const directory = path.join(sourceRoot, relativeDirectory);
    if (!existsSync(directory)) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = path.join(relativeDirectory, entry.name);
      const absolute = path.join(sourceRoot, relative);
      if (entry.isSymbolicLink()) throw Object.assign(new Error("source-symlink"), { relative });
      if (entry.isDirectory()) {
        await visit(relative);
      } else if (sqliteLike(entry.name)) {
        found.add(relative.split(path.sep).join("/"));
      }
      if (!safeRelative(sourceRoot, absolute)) {
        throw Object.assign(new Error("source-escape"), { relative });
      }
    }
  };

  for (const entry of await readdir(sourceRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw Object.assign(new Error("source-symlink"), { relative: entry.name });
    if (entry.isFile() && sqliteLike(entry.name)) found.add(entry.name);
  }
  for (const root of SCAN_ROOTS) await visit(root);
  return found;
}

function sqliteLike(name) {
  return /\.(?:sqlite|sqlite3)(?:-.+)?$/iu.test(name);
}

function validateDiscoveredSqlite(found) {
  const known = new Set(KNOWN_CUSTOMER_SQLITE_DATABASES.map((entry) => entry.relativePath));
  for (const relative of found) {
    if (REGENERABLE_DATABASE_PREFIXES.some((prefix) => (
      relative === prefix || relative.startsWith(`${prefix}-`)
    ))) continue;
    if (FROZEN_COPY_ONLY_DATABASES.has(relative)) continue;
    const frozenOwner = [...FROZEN_COPY_ONLY_DATABASES]
      .find((database) => relative.startsWith(`${database}-`));
    if (frozenOwner) {
      throw Object.assign(new Error("sqlite-sidecar-unknown"), { relative });
    }
    if (known.has(relative)) continue;
    const owner = [...known].find((database) => relative.startsWith(`${database}-`));
    if (owner && [ `${owner}-wal`, `${owner}-shm` ].includes(relative)) continue;
    throw Object.assign(new Error(owner ? "sqlite-sidecar-unknown" : "sqlite-database-unknown"), {
      relative,
    });
  }
}

function validateSourceDatabase(sourceRoot, relativePath) {
  const absolute = path.join(sourceRoot, relativePath);
  const relative = safeRelative(sourceRoot, absolute);
  if (!relative) throw Object.assign(new Error("sqlite-source-escape"), { relative: relativePath });
  let current = sourceRoot;
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component);
    const metadata = lstatSync(current);
    if (metadata.isSymbolicLink()) {
      throw Object.assign(new Error("sqlite-source-symlink"), { relative: relativePath });
    }
  }
  if (!lstatSync(absolute).isFile() || realpathSync.native(absolute) !== absolute) {
    throw Object.assign(new Error("sqlite-source-unsafe"), { relative: relativePath });
  }
  return absolute;
}

function databaseSummary(database, entry) {
  const quick = database.prepare("PRAGMA quick_check").all().map((row) => row.quick_check);
  if (quick.length !== 1 || quick[0] !== "ok") throw new Error("sqlite-quick-check-failed");
  if (database.prepare("PRAGMA foreign_key_check").all().length !== 0) {
    throw new Error("sqlite-foreign-key-check-failed");
  }
  const tables = new Set(
    database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((row) => row.name),
  );
  const schemaVersion = Number(database.prepare("PRAGMA user_version").get().user_version);
  for (const table of entry.countTables) {
    if (!tables.has(table)) throw new Error("sqlite-schema-unsupported");
  }
  const counts = {};
  for (const table of entry.countTables) {
    counts[table] = Number(database.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count);
  }
  for (const { table, sinceVersion, priorVersionEquivalent } of entry.versionedCountTables ?? []) {
    if (schemaVersion < sinceVersion) {
      if (priorVersionEquivalent && schemaVersion >= priorVersionEquivalent.sinceVersion) {
        if (!tables.has(priorVersionEquivalent.table)) throw new Error("sqlite-schema-unsupported");
        counts[table] = Number(database.prepare(
          `SELECT COUNT(*) AS count FROM "${priorVersionEquivalent.table}"`,
        ).get().count);
      } else {
        counts[table] = 0;
      }
      continue;
    }
    if (!tables.has(table)) throw new Error("sqlite-schema-unsupported");
    counts[table] = Number(database.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count);
  }
  return {
    schemaVersion,
    quickCheck: "ok",
    foreignKeyCheck: "ok",
    counts,
  };
}

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function snapshotOne(sourceRoot, stagingRoot, entry) {
  const source = validateSourceDatabase(sourceRoot, entry.relativePath);
  const destination = path.join(stagingRoot, entry.relativePath);
  if (!safeRelative(stagingRoot, destination) || existsSync(destination)) {
    throw Object.assign(new Error("sqlite-staging-conflict"), { relative: entry.relativePath });
  }
  let current = stagingRoot;
  for (const component of path.dirname(entry.relativePath).split(/[\\/]/u).filter(Boolean)) {
    current = path.join(current, component);
    if (!existsSync(current)) await mkdir(current, { recursive: false, mode: 0o700 });
    const metadata = lstatSync(current);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw Object.assign(new Error("sqlite-staging-symlink"), { relative: entry.relativePath });
    }
  }
  if (!insideOrSame(stagingRoot, realpathSync.native(path.dirname(destination)))) {
    throw Object.assign(new Error("sqlite-staging-escape"), { relative: entry.relativePath });
  }
  const sourceDatabase = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(sourceDatabase, destination);
  } catch (error) {
    rmSync(destination, { force: true });
    throw error;
  } finally {
    sourceDatabase.close();
  }
  let targetDatabase;
  try {
    targetDatabase = new DatabaseSync(destination, { readOnly: true });
    const metadata = lstatSync(destination);
    if (!metadata.isFile() || metadata.isSymbolicLink()
      || !insideOrSame(stagingRoot, realpathSync.native(destination))) {
      throw new Error("sqlite-staging-unsafe");
    }
    const summary = databaseSummary(targetDatabase, entry);
    return {
      relativePath: entry.relativePath,
      ...summary,
      size: statSync(destination).size,
      sha256: await sha256File(destination),
    };
  } catch (error) {
    targetDatabase?.close();
    targetDatabase = null;
    rmSync(destination, { force: true });
    throw error;
  } finally {
    targetDatabase?.close();
  }
}

export async function snapshotKnownSqliteDatabases({ sourceRoot, stagingRoot } = {}) {
  let source;
  let staging;
  try {
    source = canonicalDirectory(sourceRoot, "source-root");
    staging = canonicalDirectory(stagingRoot, "staging-root");
    if (source === staging
      || safeRelative(source, staging)
      || safeRelative(staging, source)) {
      return block("roots-overlap");
    }
    const found = await discoverSqliteFiles(source);
    validateDiscoveredSqlite(found);
    const snapshots = [];
    const skipped = [];
    for (const entry of KNOWN_CUSTOMER_SQLITE_DATABASES) {
      if (!found.has(entry.relativePath)) {
        skipped.push(entry.relativePath);
        continue;
      }
      snapshots.push(await snapshotOne(source, staging, entry));
    }
    return { status: "ok", snapshots, skipped };
  } catch (error) {
    return block(error?.message || "snapshot-failed", {
      ...(typeof error?.relative === "string" ? { relativePath: error.relative } : {}),
    });
  }
}
