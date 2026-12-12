// Boundary: Electron desktop host; orchestrates one-way migration of a legacy Catalyst
// data folder into the new (catalyst_agent) data root. Pure fs + node:sqlite; the caller
// is responsible for ensuring the target's Agent Runtime is NOT running during the run.
//
// Strategy (see migration/detect.mjs and migration/chat-history.mjs):
//  1. Relocate new-format data verbatim (settings, cw, projections, agent-home, ...),
//     excluding disposable Chromium caches and the regenerable Agent Runtime log DB.
//  2. Bring over agent-session.json, verify the source stayed stable, then back-fill the
//     state DB so legacy (moonbridge) conversations become visible + resumable.
//  3. Keep the operation non-destructive: the source stays intact for explicit cleanup.

import path from "node:path";
import { cp, link, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";

import {
  inspectLegacyRoot,
  DISPOSABLE_ENTRIES,
  CHROMIUM_PROFILE_ENTRIES,
  NEW_FORMAT_ENTRIES,
  OLD_FORMAT_ENTRIES,
  RETIRED_IB_TOOLS_ENTRIES,
  isRegenerableRootEntry,
  migrationInventory,
} from "./detect.mjs";
import { readUserSessions, migrateChat } from "./chat-history.mjs";
import {
  captureMigrationSourceIdentity,
  captureMigrationContentIdentity,
  captureMigrationPathContentFingerprint,
  captureMigrationTargetIdentity,
  migrationSourceIdentityMatches,
  normalizeMigrationRoot,
} from "./source-identity.mjs";

const MANIFEST_FILE = ".catalyst-migration.json";
const MIGRATION_JOURNAL_FILE = ".catalyst-migration-journal.json";
const RELOCATION_MANIFEST_VERSION = 2;
const LEGACY_IMPORT_MANIFEST_VERSION = 3;
// Regenerable Agent Runtime log DB — never worth copying (can be hundreds of MB).
const AGENT_HOME_EXCLUDE_PREFIXES = ["logs_2.sqlite"];
const ROOT_INTERNAL_ENTRIES = new Set([
  ".catalyst-data-root.json",
  "data-location.json",
]);

function isExcludedFromAgentHome(srcPath) {
  const base = path.basename(srcPath);
  return AGENT_HOME_EXCLUDE_PREFIXES.some((p) => base.startsWith(p));
}

async function readManifest(targetRoot) {
  try {
    return JSON.parse(await readFile(path.join(targetRoot, MANIFEST_FILE), "utf8"));
  } catch {
    // error-policy: expected-failure an absent or invalid migration manifest means migration must rerun
    return null;
  }
}

async function isCompletedManifestFor(manifest, sourceIdentity, targetRoot, mode) {
  const target = normalizeMigrationRoot(targetRoot);
  const expectedVersion = mode === "relocation"
    ? RELOCATION_MANIFEST_VERSION
    : LEGACY_IMPORT_MANIFEST_VERSION;
  const expectedInventory = sourceInventoryForMode(mode);
  const matchesSource = manifest?.version === expectedVersion
    && manifest.status === "completed"
    && manifest.mode === mode
    && manifest.legacyRoot === sourceIdentity.root
    && manifest.targetRoot === target
    && migrationSourceIdentityMatches(manifest.sourceIdentity, sourceIdentity);
  if (!matchesSource) return false;
  if (JSON.stringify(manifest.inventoryEntries) !== JSON.stringify(expectedInventory)) {
    return false;
  }
  const expectedMigrationEntries = migrationPlanEntries(
    migrationDestinations(sourceIdentity.root, target, migrationInventory(mode)),
  );
  if (mode === "relocation" && (
    manifest.businessCompatibilityComplete !== true
    || sourceIdentity.hasSymlinks !== false
    || !isExactOneToOneMigrationPlan(manifest.migrationEntries, expectedMigrationEntries)
    || JSON.stringify(manifest.targetEntries)
      !== JSON.stringify(expectedMigrationEntries.map(({ targetRel }) => targetRel))
  )) return false;
  const compatibilityComplete = mode === "relocation"
    ? manifest.completeForRelocation === true
    : manifest.completeForLegacyImport === true;
  if (!compatibilityComplete) return false;
  if (!Array.isArray(manifest.targetEntries)
    || !manifest.targetEntries.length
    || typeof manifest.targetFingerprint !== "string"
    || !manifest.targetIdentity) {
    return false;
  }
  try {
    const currentTarget = await captureMigrationTargetIdentity(target, manifest.targetEntries);
    return manifest.targetFingerprint === currentTarget.fingerprint
      && manifest.targetIdentity?.hasSymlinks === false
      && currentTarget.hasSymlinks === false
      && migrationSourceIdentityMatches(manifest.targetIdentity, currentTarget);
  } catch {
    // error-policy: expected-failure a missing or changed target invalidates cached completion
    return false;
  }
}

async function writeAtomicJson(targetRoot, fileName, value) {
  await mkdir(targetRoot, { recursive: true });
  const target = path.join(targetRoot, fileName);
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await assertSafeTargetPath(targetRoot, target);
  await assertSafeTargetPath(targetRoot, tmp);
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
    await assertSafeTargetPath(targetRoot, tmp);
    await assertSafeTargetPath(targetRoot, target);
    await rename(tmp, target);
    await assertSafeTargetPath(targetRoot, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch((cleanupError) => {
      // error-policy: best-effort manifest staging cleanup cannot replace the authoritative failure
      recordElectronBestEffortFailure("migration.manifest.cleanup", cleanupError);
    });
    throw error;
  }
}

function writeManifest(targetRoot, manifest) {
  // Atomic write: a torn manifest makes readManifest return null and forces safe recovery.
  return writeAtomicJson(targetRoot, MANIFEST_FILE, manifest);
}

function migrationError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function cleanupCreatedTargets(
  targetRoot,
  result,
  agentSessionRelocated,
  createdTargetReceipts,
) {
  const relatives = [
    ...result.relocated,
    ...(agentSessionRelocated ? [OLD_FORMAT_ENTRIES.agentSession] : []),
  ];
  let clean = true;
  for (const rel of [...new Set(relatives)].sort((left, right) => right.length - left.length)) {
    if (!existsSync(path.join(targetRoot, rel))) continue;
    const receipt = createdTargetReceipts.get(rel);
    if (!receipt) {
      clean = false;
      continue;
    }
    try {
      const current = await captureMigrationTargetIdentity(targetRoot, [rel]);
      if (current.fingerprint !== receipt.fingerprint) {
        clean = false;
        continue;
      }
      await rm(path.join(targetRoot, rel), { recursive: true, force: true });
    } catch (error) {
      clean = false;
      // error-policy: best-effort rollback failure is followed by a fail-closed blocked manifest
      recordElectronBestEffortFailure("migration.rollback.cleanup", error);
    }
  }
  return clean;
}

async function blockMigration(targetRoot, {
  legacyRoot,
  reason,
  result,
  sourceIdentity,
  mode,
}) {
  await writeManifest(targetRoot, {
    version: mode === "relocation" ? RELOCATION_MANIFEST_VERSION : LEGACY_IMPORT_MANIFEST_VERSION,
    status: "blocked",
    reason,
    legacyRoot,
    targetRoot,
    sourceFingerprint: sourceIdentity.fingerprint,
    sourceIdentity,
    mode,
    result,
  });
}

function chatMutatedTarget(result) {
  if (!result.chat) return false;
  return (result.chat.updated ?? 0) > 0
    || (result.chat.inserted ?? 0) > 0
    || (result.chat.rolloutsCopied ?? 0) > 0
    || (result.chat.rolloutPathsRebased ?? 0) > 0;
}

async function assertSafeTargetPath(targetRoot, candidate) {
  const relative = path.relative(targetRoot, candidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw migrationError("MIGRATION_TARGET_ESCAPE", "Migration target escaped its data root.");
  }
  let current = targetRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let entry;
    try {
      entry = await lstat(current);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (entry.isSymbolicLink()) {
      throw migrationError(
        "MIGRATION_TARGET_SYMLINK",
        "Migration target contains a symbolic-link path component.",
      );
    }
  }
}

function sourceInventoryForMode(mode) {
  return [...migrationInventory(mode), ...Object.values(OLD_FORMAT_ENTRIES)];
}

function migrationDestinations(source, target, inventory) {
  const destinations = [];
  for (const rel of inventory) {
    if (existsSync(path.join(source, rel))) {
      destinations.push({ sourceRel: rel, targetRel: rel, dest: path.join(target, rel) });
    }
  }
  if (existsSync(path.join(source, OLD_FORMAT_ENTRIES.agentSession))) {
    destinations.push({
      sourceRel: OLD_FORMAT_ENTRIES.agentSession,
      targetRel: OLD_FORMAT_ENTRIES.agentSession,
      dest: path.join(target, OLD_FORMAT_ENTRIES.agentSession),
    });
  }
  return destinations;
}

function migrationPlanEntries(destinations) {
  return destinations
    .map(({ sourceRel, targetRel }) => ({ sourceRel, targetRel }))
    .sort((left, right) => left.targetRel.localeCompare(right.targetRel));
}

function isExactOneToOneMigrationPlan(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) return false;
  const sourceEntries = new Set();
  const targetEntries = new Set();
  for (const entry of actual) {
    if (entry?.sourceRel !== entry?.targetRel
      || sourceEntries.has(entry.sourceRel)
      || targetEntries.has(entry.targetRel)) return false;
    sourceEntries.add(entry.sourceRel);
    targetEntries.add(entry.targetRel);
  }
  return actual.length > 0;
}

async function discoverUnmigratedItems(source) {
  const retained = new Set();
  const migratedTopLevel = new Set([
    ...NEW_FORMAT_ENTRIES,
    ...Object.values(OLD_FORMAT_ENTRIES),
  ].map((rel) => rel.split("/")[0]));
  const ignoredTopLevel = new Set([
    ...DISPOSABLE_ENTRIES,
    ...RETIRED_IB_TOOLS_ENTRIES.map((rel) => rel.split("/")[0]),
    ...ROOT_INTERNAL_ENTRIES,
    MANIFEST_FILE,
    MIGRATION_JOURNAL_FILE,
    ".catalyst-reclaim.json",
  ]);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (!migratedTopLevel.has(entry.name)
      && !ignoredTopLevel.has(entry.name)
      && !isRegenerableRootEntry(entry.name)) {
      retained.add(entry.name);
    }
  }

  const runtime = path.join(source, "runtime");
  if (existsSync(runtime)) {
    const runtimeStat = await lstat(runtime);
    if (!runtimeStat.isDirectory() || runtimeStat.isSymbolicLink()) {
      retained.add("runtime");
    } else {
      const knownRuntime = new Set([
        ...NEW_FORMAT_ENTRIES,
        ...Object.values(OLD_FORMAT_ENTRIES),
        ...RETIRED_IB_TOOLS_ENTRIES,
      ].filter((rel) => rel.startsWith("runtime/")).map((rel) => rel.slice("runtime/".length)));
      for (const entry of await readdir(runtime, { withFileTypes: true })) {
        if (!knownRuntime.has(entry.name)) retained.add(`runtime/${entry.name}`);
      }
    }
  }
  return [...retained].sort();
}

async function inspectPreexistingMigrationTargets(destinations, target) {
  const conflicts = [];
  await assertSafeTargetPath(target, path.join(target, MANIFEST_FILE));
  for (const { sourceRel, dest } of destinations) {
    await assertSafeTargetPath(target, dest);
    if (existsSync(dest)) conflicts.push(sourceRel);
  }
  return conflicts;
}

async function recoverMigrationJournal(source, target, mode) {
  const journalPath = path.join(target, MIGRATION_JOURNAL_FILE);
  if (!existsSync(journalPath)) return;
  await assertSafeTargetPath(target, journalPath);
  let journal;
  try {
    journal = JSON.parse(await readFile(journalPath, "utf8"));
  } catch {
    throw migrationError(
      "MIGRATION_REQUIRES_REVIEW",
      "An unreadable migration recovery journal requires manual review.",
    );
  }
  if (![1, 2].includes(journal?.version)
    || !isUuid(journal.transactionId)
    || journal.sourceRoot !== source
    || journal.targetRoot !== target
    || typeof journal.sourceFingerprint !== "string"
    || !Array.isArray(journal.entries)) {
    throw migrationError(
      "MIGRATION_REQUIRES_REVIEW",
      "A migration recovery journal does not match this relocation.",
    );
  }
  if (journal.version === 2 && journal.mode !== mode) {
    throw migrationError(
      "MIGRATION_REQUIRES_REVIEW",
      "A migration recovery journal belongs to a different migration mode.",
    );
  }
  const journalInventory = journal.version === 2 ? sourceInventoryForMode(mode) : undefined;
  const currentSourceIdentity = await captureMigrationSourceIdentity(source, journalInventory ? {
    entries: journalInventory,
    ignoredTopLevelEntries: mode === "legacy-import" ? CHROMIUM_PROFILE_ENTRIES : [],
  } : undefined);
  if (journal.sourceFingerprint !== currentSourceIdentity.fingerprint) {
    throw migrationError(
      "MIGRATION_REQUIRES_REVIEW",
      "The migration source changed after an interrupted transaction.",
    );
  }
  const allowedDestinations = new Map(
    migrationDestinations(
      source,
      target,
      journal.version === 2 ? migrationInventory(mode) : NEW_FORMAT_ENTRIES,
    )
      .map(({ sourceRel, targetRel }) => [targetRel, sourceRel]),
  );
  const seenTargets = new Set();
  for (const entry of journal.entries) {
    const expectedSourceRel = allowedDestinations.get(entry?.targetRel);
    if (!expectedSourceRel
      || entry.sourceRel !== expectedSourceRel
      || entry.sourceFingerprint !== currentSourceIdentity.entries[expectedSourceRel]
      || !validStagingRel(entry.targetRel, entry.stagingRel)
      || seenTargets.has(entry.targetRel)) {
      throw migrationError(
        "MIGRATION_REQUIRES_REVIEW",
        "A migration recovery journal contains an unknown transaction output.",
      );
    }
    seenTargets.add(entry.targetRel);
  }
  const completed = await readManifest(target);
  if (["completed", "incomplete"].includes(completed?.status)
    && completed.transactionId === journal.transactionId) {
    for (const entry of journal.entries) {
      const stagingRoot = path.join(target, entry.stagingRel);
      await assertSafeTargetPath(target, stagingRoot);
      if (existsSync(stagingRoot)) await rm(stagingRoot, { recursive: true, force: true });
    }
    await rm(journalPath, { force: true });
    return;
  }

  let publishedTargetExists = false;
  for (const entry of journal.entries) {
    if (typeof entry?.targetRel !== "string" || !entry.targetRel) {
      throw migrationError("MIGRATION_REQUIRES_REVIEW", "Migration journal entry is invalid.");
    }
    const dest = path.join(target, entry.targetRel);
    const stagingRoot = path.join(target, entry.stagingRel);
    await assertSafeTargetPath(target, dest);
    await assertSafeTargetPath(target, stagingRoot);
    if (existsSync(stagingRoot)) await rm(stagingRoot, { recursive: true, force: true });
    if (existsSync(dest)) publishedTargetExists = true;
  }
  if (publishedTargetExists) {
    throw migrationError(
      "MIGRATION_REQUIRES_REVIEW",
      "An interrupted migration published target data that was preserved for manual review.",
    );
  }
  await rm(journalPath, { force: true });
}

function isUuid(value) {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function createStagingRel(targetRel) {
  return path.join(
    path.dirname(targetRel),
    `${path.basename(targetRel)}.migrating-${randomUUID()}`,
  );
}

function validStagingRel(targetRel, stagingRel) {
  if (typeof stagingRel !== "string" || path.dirname(stagingRel) !== path.dirname(targetRel)) {
    return false;
  }
  const prefix = `${path.basename(targetRel)}.migrating-`;
  const base = path.basename(stagingRel);
  return base.startsWith(prefix) && isUuid(base.slice(prefix.length));
}

// Copy a source tree into place atomically through a UUID-owned staging directory. Unknown fixed
// `.migrating` siblings are user data and are never inspected or removed.
async function copyTreeAtomic(src, dest, {
  filter,
  onBeforePublish,
  stagingRel,
  targetRoot,
}) {
  const stagingRoot = stagingRel
    ? path.join(targetRoot, stagingRel)
    : `${dest}.migrating-${randomUUID()}`;
  const staging = path.join(stagingRoot, "payload");
  await assertSafeTargetPath(targetRoot, dest);
  await assertSafeTargetPath(targetRoot, stagingRoot);
  await assertSafeTargetPath(targetRoot, staging);
  await mkdir(stagingRoot, { recursive: false });
  try {
    await cp(src, staging, {
      recursive: true,
      force: false,
      errorOnExist: false,
      ...(filter ? { filter } : {}),
    });
    await assertSafeTargetPath(targetRoot, staging);
    const stagingFingerprint = await captureMigrationPathContentFingerprint(staging);
    await onBeforePublish?.(dest);
    await assertSafeTargetPath(targetRoot, dest);
    if (existsSync(dest)) {
      await rm(stagingRoot, { recursive: true, force: true });
      return "conflict";
    }
    const stagedStat = await lstat(staging);
    if (stagedStat.isFile()) {
      try {
        await link(staging, dest);
      } catch (error) {
        if (error?.code === "EEXIST") {
          await rm(stagingRoot, { recursive: true, force: true });
          return "conflict";
        }
        throw error;
      }
    } else if (stagedStat.isDirectory()) {
      try {
        await rename(staging, dest);
      } catch (error) {
        if (["EEXIST", "ENOTEMPTY"].includes(error?.code)) {
          await rm(stagingRoot, { recursive: true, force: true });
          return "conflict";
        }
        throw error;
      }
    } else {
      throw migrationError("MIGRATION_SOURCE_UNSUPPORTED", "Migration source is not a file or directory.");
    }
    await assertSafeTargetPath(targetRoot, dest);
    const publishedStat = await lstat(dest);
    const publishedFingerprint = await captureMigrationPathContentFingerprint(dest);
    if (publishedStat.dev !== stagedStat.dev
      || publishedStat.ino !== stagedStat.ino
      || publishedFingerprint !== stagingFingerprint) {
      throw migrationError(
        "MIGRATION_TARGET_CHANGED",
        "A migration target changed while it was being atomically published.",
      );
    }
    await rm(stagingRoot, { recursive: true, force: true });
    return "created";
  } catch (error) {
    await rm(stagingRoot, { recursive: true, force: true }).catch((cleanupError) => {
      // error-policy: best-effort failed-staging cleanup cannot replace the authoritative copy failure
      recordElectronBestEffortFailure("migration.staging.cleanup", cleanupError);
    });
    throw error;
  }
}

// Copy one relative entry from legacy -> target if present in legacy and absent in target
// (never clobber data the user already has under the new root). The operation checks target
// ownership at commit time instead of trusting the preflight snapshot.
async function relocateEntry(legacyRoot, targetRoot, rel, {
  filter,
  onBeforePublish,
  stagingRel,
} = {}) {
  const src = path.join(legacyRoot, rel);
  const dest = path.join(targetRoot, rel);
  if (!existsSync(src)) return "absent";
  if (existsSync(dest)) return "conflict";
  await assertSafeTargetPath(targetRoot, dest);
  await mkdir(path.dirname(dest), { recursive: true });
  await assertSafeTargetPath(targetRoot, dest);
  return copyTreeAtomic(src, dest, { filter, onBeforePublish, stagingRel, targetRoot });
}

// Inspect only — no writes. Returns { report, alreadyMigrated }.
export async function planMigration(legacyRoot, targetRoot, { mode = "legacy-import" } = {}) {
  const source = normalizeMigrationRoot(legacyRoot);
  const target = normalizeMigrationRoot(targetRoot);
  const inventoryEntries = sourceInventoryForMode(mode);
  const report = inspectLegacyRoot(source, { mode });
  const manifest = await readManifest(target);
  const sourceIdentity = await captureMigrationSourceIdentity(source, {
    entries: inventoryEntries,
    ignoredTopLevelEntries: mode === "legacy-import" ? CHROMIUM_PROFILE_ENTRIES : [],
  });
  const alreadyMigrated = await isCompletedManifestFor(
    manifest,
    sourceIdentity,
    target,
    mode,
  );
  return { report, alreadyMigrated, manifest };
}

// Run the migration. `onProgress(step, detail)` is optional.
export async function runMigration(legacyRoot, targetRoot, {
  mode = "legacy-import",
  onBeforeTargetPublish,
  onProgress,
  onTargetPublished,
  onTargetRecorded,
} = {}) {
  const progress = (step, detail) => {
    try {
      onProgress?.(step, detail);
    } catch (error) {
      // error-policy: best-effort progress callback cannot replace the authoritative migration result
      recordElectronBestEffortFailure("migration.progress.callback", error);
    }
  };

  const source = normalizeMigrationRoot(legacyRoot);
  const target = normalizeMigrationRoot(targetRoot);
  const newFormatInventory = migrationInventory(mode);
  const inventoryEntries = sourceInventoryForMode(mode);
  await recoverMigrationJournal(source, target, mode);
  const report = inspectLegacyRoot(source, { mode });
  if (!report.exists || (!report.hasOldFormat && !report.hasNewFormat)) {
    return { status: "nothing-to-migrate", report };
  }

  const sourceIdentityOptions = {
    entries: inventoryEntries,
    ignoredTopLevelEntries: mode === "legacy-import" ? CHROMIUM_PROFILE_ENTRIES : [],
  };
  const sourceIdentity = await captureMigrationSourceIdentity(source, sourceIdentityOptions);
  if (sourceIdentity.hasSymlinks) {
    throw migrationError(
      "MIGRATION_SOURCE_SYMLINK",
      "The migration source contains symbolic links and cannot be safely imported or relocated.",
    );
  }
  const existing = await readManifest(target);
  if (existing?.status === "blocked" && existing.targetRoot === target) {
    throw migrationError(
      "MIGRATION_REQUIRES_REVIEW",
      "A prior migration changed target data and requires manual review.",
    );
  }
  if (await isCompletedManifestFor(existing, sourceIdentity, target, mode)) {
    return { status: "already-migrated", report, manifest: existing };
  }
  const destinations = migrationDestinations(source, target, newFormatInventory);
  const targetConflicts = await inspectPreexistingMigrationTargets(destinations, target);
  const unmigratedItems = await discoverUnmigratedItems(source);
  const plannedCreates = destinations.filter(({ dest }) => !existsSync(dest));
  const transactionId = plannedCreates.length ? randomUUID() : null;
  const journal = transactionId ? {
    version: 2,
    mode,
    transactionId,
    sourceRoot: source,
    targetRoot: target,
    sourceFingerprint: sourceIdentity.fingerprint,
    entries: plannedCreates.map(({ sourceRel, targetRel }) => ({
      sourceRel,
      targetRel,
      stagingRel: createStagingRel(targetRel),
      sourceFingerprint: sourceIdentity.entries[sourceRel],
      state: "planned",
      fingerprint: null,
    })),
  } : null;
  if (journal) await writeAtomicJson(target, MIGRATION_JOURNAL_FILE, journal);

  const result = {
    relocated: [],
    chat: null,
    rollouts: null,
    targetConflicts,
    unmigratedItems,
  };
  const createdTargetReceipts = new Map();
  const addTargetConflict = (rel) => {
    if (!result.targetConflicts.includes(rel)) result.targetConflicts.push(rel);
  };
  const stagingRelFor = (targetRel) => (
    journal?.entries.find((entry) => entry.targetRel === targetRel)?.stagingRel
  );
  const recordCreatedTarget = async (rel, sourceRel = rel, {
    notify = true,
    verifySource = true,
  } = {}) => {
    const receipt = await captureMigrationTargetIdentity(target, [rel]);
    if (verifySource && rel === sourceRel) {
      const [sourceContent, targetContent] = await Promise.all([
        captureMigrationContentIdentity(source, [sourceRel]),
        captureMigrationContentIdentity(target, [rel]),
      ]);
      if (sourceContent.entries[sourceRel] !== targetContent.entries[rel]) {
        throw migrationError(
          "MIGRATION_TARGET_CHANGED",
          "A migration target changed while it was being committed.",
        );
      }
    }
    createdTargetReceipts.set(rel, receipt);
    if (journal) {
      const entry = journal.entries.find((candidate) => candidate.targetRel === rel);
      if (entry) {
        entry.state = "created";
        entry.fingerprint = receipt.fingerprint;
        await writeAtomicJson(target, MIGRATION_JOURNAL_FILE, journal);
      }
    }
    if (notify) await onTargetRecorded?.(rel);
  };

  // 1) Relocate new-format data verbatim (skip disposables; prune agent-home logs).
  progress("relocate", "new-format data");
  for (const rel of newFormatInventory) {
    const filter =
      rel === "runtime/agent-home" ? (src) => !isExcludedFromAgentHome(src) : undefined;
    const outcome = await relocateEntry(source, target, rel, {
      filter,
      onBeforePublish: onBeforeTargetPublish,
      stagingRel: stagingRelFor(rel),
    });
    if (outcome === "created") {
      await onTargetPublished?.(rel);
      result.relocated.push(rel);
      await recordCreatedTarget(rel);
    } else if (outcome === "conflict") {
      addTargetConflict(rel);
    }
  }

  // 2) Bring over agent-session.json (chat source of truth). Chat translation waits until
  // all copying is complete and the source snapshot has been verified below.
  const agentSessionOutcome = await relocateEntry(
    source,
    target,
    OLD_FORMAT_ENTRIES.agentSession,
    {
      onBeforePublish: onBeforeTargetPublish,
      stagingRel: stagingRelFor(OLD_FORMAT_ENTRIES.agentSession),
    },
  );
  const agentSessionRelocated = agentSessionOutcome === "created";
  if (agentSessionRelocated) {
    await onTargetPublished?.(OLD_FORMAT_ENTRIES.agentSession);
    await recordCreatedTarget(OLD_FORMAT_ENTRIES.agentSession);
  }
  else if (agentSessionOutcome === "conflict") addTargetConflict(OLD_FORMAT_ENTRIES.agentSession);
  const targetAsj = path.join(target, OLD_FORMAT_ENTRIES.agentSession);
  let sessions = [];
  let sessionReadFailed = false;
  if (existsSync(targetAsj)) {
    try {
      sessions = readUserSessions(targetAsj);
    } catch {
      sessionReadFailed = true;
    }
  }
  // 3) Verify the source before mutating any pre-existing target DB or rollout. If a concurrent
  // legacy writer changed it during copy, remove only paths this run created so retry re-copies.
  progress("verify-source", "copied data");
  const copiedSourceIdentity = await captureMigrationSourceIdentity(source, sourceIdentityOptions);
  if (!migrationSourceIdentityMatches(sourceIdentity, copiedSourceIdentity)) {
    const cleaned = await cleanupCreatedTargets(
      target,
      result,
      agentSessionRelocated,
      createdTargetReceipts,
    );
    if (!cleaned) {
      await blockMigration(target, {
        legacyRoot: source,
        reason: "source-changed-and-rollback-failed",
        result,
        sourceIdentity: copiedSourceIdentity,
        mode,
      });
    } else if (journal) {
      await rm(path.join(target, MIGRATION_JOURNAL_FILE), { force: true });
    }
    throw migrationError(
      "MIGRATION_SOURCE_CHANGED",
      "Legacy Catalyst data changed while migration was running.",
    );
  }

  // 4) Translate chat only after the copy snapshot is stable. This can update a pre-existing
  // target DB, so a later source change fails closed instead of certifying that mixed state.
  progress("chat", "conversations");
  if (sessions.length) {
    try {
      result.chat = migrateChat({ legacyRoot: source, targetRoot: target, sessions });
    } catch (error) {
      await cleanupCreatedTargets(
        target,
        result,
        agentSessionRelocated,
        createdTargetReceipts,
      );
      await blockMigration(target, {
        legacyRoot: source,
        reason: "chat-migration-failed",
        result,
        sourceIdentity: await captureMigrationSourceIdentity(source, sourceIdentityOptions),
        mode,
      });
      throw error;
    }
  }
  if (sessionReadFailed) {
    result.chat = {
      supported: false,
      updated: 0,
      inserted: 0,
      alreadyVisible: 0,
      missing: report.chat?.sessionsWithThread ?? 0,
      rolloutsCopied: 0,
      rolloutPathsRebased: 0,
      reason: "agent-session-unreadable",
    };
  }

  // Chat translation intentionally changes the copied Agent Runtime home. Refresh only that
  // owned entry's receipt; every unrelated created target keeps its pre-chat receipt so a
  // concurrent writer cannot be blessed as part of the expected chat transformation.
  if (chatMutatedTarget(result) && createdTargetReceipts.has("runtime/agent-home")) {
    await recordCreatedTarget("runtime/agent-home", "runtime/agent-home", {
      notify: false,
      verifySource: false,
    });
  }

  const completedSourceIdentity = await captureMigrationSourceIdentity(source, sourceIdentityOptions);
  if (!migrationSourceIdentityMatches(copiedSourceIdentity, completedSourceIdentity)) {
    const cleaned = await cleanupCreatedTargets(
      target,
      result,
      agentSessionRelocated,
      createdTargetReceipts,
    );
    if (!cleaned || chatMutatedTarget(result)) {
      await blockMigration(target, {
        legacyRoot: source,
        reason: "source-changed-after-target-mutation",
        result,
        sourceIdentity: completedSourceIdentity,
        mode,
      });
    } else if (journal) {
      await rm(path.join(target, MIGRATION_JOURNAL_FILE), { force: true });
    }
    throw migrationError(
      "MIGRATION_SOURCE_CHANGED",
      "Legacy Catalyst data changed while migration was running.",
    );
  }

  // 5) Manifest.
  const migrationEntries = migrationPlanEntries(destinations);
  const targetEntries = migrationEntries.map(({ targetRel }) => targetRel);
  const copiedEveryKnownEntry = targetEntries.length > 0
    && result.targetConflicts.length === 0
    && unmigratedItems.length === 0;
  const preservedSourceEntries = report.preservedNewFormatPresent;
  let completeForRelocation = mode === "relocation" && copiedEveryKnownEntry;
  let completeForLegacyImport = copiedEveryKnownEntry
    && preservedSourceEntries.length === 0
    && !sessionReadFailed
    && (!sessions.length || (result.chat?.supported === true && result.chat.missing === 0));
  const deferredCompatibility = [];
  if (destinations.some(({ sourceRel }) => [
    "runtime/agent-home",
    ...Object.values(OLD_FORMAT_ENTRIES),
    "cw",
    "conversation-projections-v1",
  ].includes(sourceRel))) {
    deferredCompatibility.push("009-runtime-artifact-path-compatibility");
  }
  if (mode === "legacy-import" && deferredCompatibility.length > 0) {
    completeForLegacyImport = false;
  }
  if (preservedSourceEntries.length > 0) {
    deferredCompatibility.push("live-chromium-profile-preserved");
  }
  const allTargetsCreated = targetEntries.length > 0
    && targetEntries.every((rel) => createdTargetReceipts.has(rel));
  let targetIdentity = allTargetsCreated
    ? await captureMigrationTargetIdentity(target, targetEntries)
    : null;
  const receiptsStillMatch = targetIdentity !== null
    && targetEntries.every((rel) => (
    createdTargetReceipts.get(rel)?.entries?.[rel] === targetIdentity?.entries?.[rel]
  ));
  if ((completeForRelocation || completeForLegacyImport)
    && (!receiptsStillMatch || targetIdentity?.hasSymlinks !== false)) {
    for (const rel of targetEntries) {
      if (createdTargetReceipts.get(rel)?.entries?.[rel] !== targetIdentity?.entries?.[rel]) {
        addTargetConflict(rel);
      }
    }
    completeForRelocation = false;
    completeForLegacyImport = false;
    targetIdentity = null;
  }
  const reclaimSafe = mode === "relocation"
    && completeForRelocation
    && receiptsStillMatch
    && destinations.every(({ sourceRel, targetRel }) => sourceRel === targetRel)
    && !chatMutatedTarget(result)
    && targetIdentity?.hasSymlinks === false
    && deferredCompatibility.length === 0;
  const manifest = {
    version: mode === "relocation" ? RELOCATION_MANIFEST_VERSION : LEGACY_IMPORT_MANIFEST_VERSION,
    status: mode === "legacy-import" && !completeForLegacyImport ? "incomplete" : "completed",
    mode,
    inventoryEntries,
    preservedSourceEntries,
    legacyRoot: source,
    targetRoot: target,
    sourceFingerprint: completedSourceIdentity.fingerprint,
    sourceIdentity: completedSourceIdentity,
    transactionId,
    completeForRelocation,
    completeForLegacyImport,
    businessCompatibilityComplete: deferredCompatibility.length === 0
      && (mode === "relocation" ? completeForRelocation : completeForLegacyImport),
    deferredCompatibility,
    reclaimSafe,
    migrationEntries,
    targetEntries,
    targetFingerprint: targetIdentity?.fingerprint ?? null,
    targetIdentity,
    result,
    sessionsConsidered: sessions.length,
  };
  await writeManifest(target, manifest);
  if (journal) await rm(path.join(target, MIGRATION_JOURNAL_FILE), { force: true });
  progress("done", null);
  const status = mode === "relocation"
    ? (completeForRelocation ? "completed" : "incomplete-relocation")
    : (completeForLegacyImport ? "completed" : "incomplete-import");
  return { status, report, result, manifest };
}
