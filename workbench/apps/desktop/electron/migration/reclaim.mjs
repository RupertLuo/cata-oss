// Boundary: Electron desktop host; safely retires the legacy Catalyst data folder AFTER a
// verified migration. The source is atomically moved to a recoverable quarantine, never
// hard-deleted automatically: an old process can keep writing through an already-open FD
// after rename, so same-request verification cannot prove that recursive deletion is safe.

import path from "node:path";
import { rm, readdir, lstat, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";
import {
  migrationInventory,
  OLD_FORMAT_ENTRIES,
  RETIRED_IB_TOOLS_ENTRIES,
} from "./detect.mjs";
import {
  captureMigrationSourceIdentity,
  captureMigrationTargetIdentity,
  migrationSourceIdentityMatches,
  normalizeMigrationRoot,
} from "./source-identity.mjs";

const MANIFEST_FILE = ".catalyst-migration.json";
const RECLAIM_JOURNAL_FILE = ".catalyst-reclaim.json";

function relocationInventoryEntries() {
  return [...migrationInventory("relocation"), ...Object.values(OLD_FORMAT_ENTRIES)];
}

function currentRelocationPlan(source) {
  return relocationInventoryEntries()
    .filter((sourceRel) => existsSync(path.join(source, sourceRel)))
    .map((sourceRel) => ({ sourceRel, targetRel: sourceRel }))
    .sort((left, right) => left.targetRel.localeCompare(right.targetRel));
}

function isExactOneToOneMigrationPlan(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) return false;
  const sources = new Set();
  const targets = new Set();
  for (const entry of actual) {
    if (entry?.sourceRel !== entry?.targetRel
      || sources.has(entry.sourceRel)
      || targets.has(entry.targetRel)) return false;
    sources.add(entry.sourceRel);
    targets.add(entry.targetRel);
  }
  return actual.length > 0;
}

async function dirSize(target) {
  let total = 0;
  async function walk(p) {
    let st;
    try {
      st = await lstat(p);
    } catch (error) {
      // error-policy: best-effort legacy size probing cannot replace the guarded deletion outcome
      recordElectronBestEffortFailure("migration.reclaim.stat", error);
      return;
    }
    if (st.isDirectory()) {
      let entries;
      try {
        entries = await readdir(p);
      } catch (error) {
        // error-policy: best-effort legacy directory enumeration cannot replace the guarded deletion outcome
        recordElectronBestEffortFailure("migration.reclaim.readdir", error);
        return;
      }
      for (const name of entries) await walk(path.join(p, name));
    } else {
      total += st.size;
    }
  }
  await walk(target);
  return total;
}

export async function estimateReclaim(legacyRoot) {
  if (!existsSync(legacyRoot)) return 0;
  return dirSize(legacyRoot);
}

// Describe what a delete would remove, including retired prototype residue, for the confirm UI.
export async function describeDeletion(legacyRoot) {
  const bytes = await estimateReclaim(legacyRoot);
  const retired = [];
  for (const relative of RETIRED_IB_TOOLS_ENTRIES) {
    if (existsSync(path.join(legacyRoot, relative))) retired.push(relative);
  }
  return { root: legacyRoot, bytes, retired };
}

function isWithin(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// Verify the target holds a completed migration whose source matches this legacy root.
async function verifiedMigrationReceipt(legacyRoot, targetRoot) {
  try {
    const manifestPath = path.join(targetRoot, MANIFEST_FILE);
    if ((await lstat(manifestPath)).isSymbolicLink()) return null;
    const manifest = JSON.parse(
      await readFile(manifestPath, "utf8"),
    );
    if (manifest.version !== 2
      || manifest.status !== "completed"
      || manifest.mode !== "relocation"
      || manifest.completeForRelocation !== true
      || manifest.businessCompatibilityComplete !== true) return null;
    if (manifest.legacyRoot !== legacyRoot || manifest.targetRoot !== targetRoot) return null;
    if (manifest.reclaimSafe !== true) return null;
    const expectedInventory = relocationInventoryEntries();
    if (JSON.stringify(manifest.inventoryEntries) !== JSON.stringify(expectedInventory)) return null;
    const expectedPlan = currentRelocationPlan(legacyRoot);
    if (!isExactOneToOneMigrationPlan(manifest.migrationEntries, expectedPlan)
      || JSON.stringify(manifest.targetEntries)
        !== JSON.stringify(expectedPlan.map(({ targetRel }) => targetRel))) return null;
    const sourceIdentity = await captureMigrationSourceIdentity(legacyRoot, {
      entries: expectedInventory,
    });
    if (manifest.sourceFingerprint !== sourceIdentity.fingerprint
      || sourceIdentity.hasSymlinks !== false
      || !migrationSourceIdentityMatches(manifest.sourceIdentity, sourceIdentity)) {
      return null;
    }
    const targetIdentity = await captureMigrationTargetIdentity(
      targetRoot,
      manifest.targetEntries,
    );
    if (manifest.targetFingerprint !== targetIdentity.fingerprint
      || manifest.targetIdentity?.hasSymlinks !== false
      || targetIdentity.hasSymlinks !== false
      || !migrationSourceIdentityMatches(manifest.targetIdentity, targetIdentity)) {
      return null;
    }
    return { manifest, sourceIdentity };
  } catch {
    // error-policy: expected-failure an unreadable or invalid manifest fails the deletion safety gate
    return null;
  }
}

async function writeReclaimJournal(targetRoot, journal) {
  const target = path.join(targetRoot, RECLAIM_JOURNAL_FILE);
  const staging = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(staging, `${JSON.stringify(journal, null, 2)}\n`, { flag: "wx" });
  await rename(staging, target);
}

function validQuarantinePath(legacyRoot, quarantineRoot) {
  return path.dirname(quarantineRoot) === path.dirname(legacyRoot)
    && path.basename(quarantineRoot).startsWith(`.${path.basename(legacyRoot)}.reclaim-`);
}

async function readReclaimJournal(journalPath) {
  try {
    return JSON.parse(await readFile(journalPath, "utf8"));
  } catch {
    // error-policy: expected-failure an unreadable reclaim journal is represented by a null probe
    return null;
  }
}

async function recoverReclaimJournal(legacyRoot, targetRoot) {
  const journalPath = path.join(targetRoot, RECLAIM_JOURNAL_FILE);
  if (!existsSync(journalPath)) return { recovered: false };
  if ((await lstat(journalPath)).isSymbolicLink()) {
    return { recovered: false, blocked: true };
  }
  const journal = await readReclaimJournal(journalPath);
  if (journal?.version !== 2
    || journal.legacyRoot !== legacyRoot
    || journal.targetRoot !== targetRoot
    || typeof journal.quarantineRoot !== "string"
    || !["prepared", "quarantined"].includes(journal.phase)
    || !validQuarantinePath(legacyRoot, journal.quarantineRoot)) {
    return { recovered: false, blocked: true };
  }
  const legacyExists = existsSync(legacyRoot);
  const quarantineExists = existsSync(journal.quarantineRoot);
  if (legacyExists && quarantineExists) return { recovered: false, blocked: true };
  if (!quarantineExists) {
    if (!legacyExists || journal.phase !== "prepared") {
      return { recovered: false, blocked: true };
    }
    await rm(journalPath, { force: true });
    return { recovered: true };
  }
  if (legacyExists) return { recovered: false, blocked: true };

  const currentIdentity = await captureMigrationSourceIdentity(journal.quarantineRoot);
  const changed = journal.sourceChanged === true
    || typeof journal.sourceFingerprint !== "string"
    || currentIdentity.fingerprint !== journal.sourceFingerprint;
  return {
    recovered: false,
    pending: true,
    changed,
    quarantineRoot: journal.quarantineRoot,
  };
}

// Atomically quarantine the legacy root. Refuses unless migration is verified and the paths
// are structurally safe (distinct, non-nested). Quarantine remains recoverable and is never
// counted as freed space until a separate, explicit/manual cleanup policy is implemented.
export async function deleteLegacyRoot(legacyRoot, {
  targetRoot,
  force = false,
  onAfterRename,
  onQuarantined,
} = {}) {
  if (!targetRoot) return { deleted: false, reason: "no-target", freedBytes: 0 };

  const legacy = normalizeMigrationRoot(legacyRoot);
  const target = normalizeMigrationRoot(targetRoot);
  if (legacy === target) return { deleted: false, reason: "same-path", freedBytes: 0 };
  if (isWithin(target, legacy)) return { deleted: false, reason: "target-inside-legacy", freedBytes: 0 };
  if (isWithin(legacy, target)) return { deleted: false, reason: "legacy-inside-target", freedBytes: 0 };

  const recovery = await recoverReclaimJournal(legacy, target);
  if (recovery.blocked) {
    return { deleted: false, reason: "reclaim-recovery-required", freedBytes: 0 };
  }
  if (recovery.pending) {
    return {
      deleted: false,
      pending: true,
      reason: recovery.changed ? "quarantined-source-changed" : "quarantined",
      freedBytes: 0,
      quarantineRoot: recovery.quarantineRoot,
    };
  }
  if (!existsSync(legacy)) return { deleted: false, reason: "absent", freedBytes: 0 };

  const receipt = force ? null : await verifiedMigrationReceipt(legacy, target);
  if (!force && !receipt) {
    return { deleted: false, reason: "not-verified", freedBytes: 0 };
  }

  const quarantine = path.join(
    path.dirname(legacy),
    `.${path.basename(legacy)}.reclaim-${randomUUID()}`,
  );
  const journal = {
    version: 2,
    phase: "prepared",
    legacyRoot: legacy,
    targetRoot: target,
    quarantineRoot: quarantine,
    sourceFingerprint: receipt?.sourceIdentity.fingerprint ?? null,
    quarantinedFingerprint: null,
  };
  await writeReclaimJournal(target, journal);
  await rename(legacy, quarantine);
  await onAfterRename?.(quarantine);
  const quarantinedIdentity = await captureMigrationSourceIdentity(quarantine);
  const sourceChanged = !receipt
    || receipt.sourceIdentity.version !== quarantinedIdentity.version
    || receipt.sourceIdentity.fingerprint !== quarantinedIdentity.fingerprint;
  journal.phase = "quarantined";
  journal.quarantinedFingerprint = quarantinedIdentity.fingerprint;
  journal.sourceChanged = sourceChanged;
  await writeReclaimJournal(target, journal);
  await onQuarantined?.(quarantine);

  return {
    deleted: false,
    pending: true,
    reason: sourceChanged ? "quarantined-source-changed" : "quarantined",
    freedBytes: 0,
    quarantineRoot: quarantine,
  };
}
