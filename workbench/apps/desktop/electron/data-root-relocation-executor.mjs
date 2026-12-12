// Boundary: production next-start relocation executor. It builds and verifies one owned staging
// root before publishing any customer domain. A crash can leave only an inactive target; the
// source root and data-location pointer remain authoritative until the startup coordinator commits.

import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";

import {
  DISPOSABLE_ENTRIES,
  NEW_FORMAT_ENTRIES,
  OLD_FORMAT_ENTRIES,
  RETIRED_IB_TOOLS_ENTRIES,
  isRegenerableRootEntry,
} from "./migration/detect.mjs";
import {
  captureMigrationContentIdentity,
  captureMigrationSourceIdentity,
  captureMigrationTargetIdentity,
  migrationSourceIdentityMatches,
  normalizeMigrationRoot,
} from "./migration/source-identity.mjs";
import {
  FROZEN_COPY_ONLY_SQLITE_FILES,
  KNOWN_CUSTOMER_SQLITE_DATABASES,
  snapshotKnownSqliteDatabases,
} from "./migration/sqlite-snapshot.mjs";
import {
  rebaseAutomationDatabase,
  rebaseConversationProjectionDirectory,
  rebaseMeetingDatabase,
  rebaseStateDatabase,
  rebaseTransferStationDatabase,
} from "./migration/path-rebase.mjs";
import {
  buildCustomerReconciliationReport,
  compareCustomerReconciliationReports,
} from "./migration/customer-reconciliation.mjs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const MANIFEST_FILE = ".catalyst-migration.json";
const EXECUTOR_JOURNAL_FILE = ".catalyst-data-root-relocation-publish-v1.json";
const STAGING_PREFIX = ".catalyst-data-root-relocation-staging-";
const STAGING_OWNER_FILE =
  ".catalyst-data-root-relocation-staging-owner-v1.json";
const STAGING_OWNER_KIND = "catalyst-data-root-relocation-staging";
const UUID_V4_PATTERN =
  "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const STAGING_NAME_PATTERN = new RegExp(
  `^${STAGING_PREFIX}${UUID_V4_PATTERN}$`,
  "u",
);
const OWNED_ATOMIC_TEMP_PATTERN = new RegExp(
  `^(?:${EXECUTOR_JOURNAL_FILE.replaceAll(".", "\\.")}|${MANIFEST_FILE.replaceAll(".", "\\.")})\\.[0-9]+\\.${UUID_V4_PATTERN}\\.tmp$`,
  "u",
);
const INTERNAL_TARGET_ENTRIES = new Set([
  ".catalyst-data-root.json",
  "data-location.json",
]);
const SQLITE_RELATIVES = new Set(
  KNOWN_CUSTOMER_SQLITE_DATABASES.map(({ relativePath }) => relativePath),
);
const COPY_ONLY_SQLITE_RELATIVES = new Set(FROZEN_COPY_ONLY_SQLITE_FILES);

function captureRelocationSourceIdentity(root) {
  return captureMigrationSourceIdentity(root, {
    ignoreSqliteCoordinationMetadata: true,
  });
}

function failed(reason, details = {}) {
  return {
    status: "incomplete-relocation",
    manifest: {
      version: 2,
      status: "blocked",
      mode: "relocation",
      completeForRelocation: false,
      reclaimSafe: false,
      reason,
      ...details,
    },
  };
}

function relativePosix(root, candidate) {
  return path.relative(root, candidate).split(path.sep).join("/");
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

async function canonicalDirectory(value, { allowMissing = false } = {}) {
  if (typeof value !== "string" || !path.isAbsolute(value))
    throw new Error("root-invalid");
  const resolved = path.resolve(value);
  if (allowMissing && !existsSync(resolved))
    await mkdir(resolved, { recursive: true, mode: 0o700 });
  const metadata = await lstat(resolved);
  const canonical = await realpath(resolved);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    canonical !== resolved
  ) {
    throw new Error("root-unsafe");
  }
  return canonical;
}

function isRootInternal(name) {
  return (
    INTERNAL_TARGET_ENTRIES.has(name) ||
    DISPOSABLE_ENTRIES.has(name) ||
    isRegenerableRootEntry(name)
  );
}

async function treeHasSymlink(root) {
  const metadata = await lstat(root);
  if (metadata.isSymbolicLink()) return true;
  if (!metadata.isDirectory()) return false;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (
      entry.isSymbolicLink() ||
      (await treeHasSymlink(path.join(root, entry.name)))
    )
      return true;
  }
  return false;
}

async function assertTargetAvailable(target) {
  const conflicts = [];
  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      conflicts.push(entry.name);
      continue;
    }
    if (isRootInternal(entry.name)) {
      if (await treeHasSymlink(path.join(target, entry.name))) {
        conflicts.push(entry.name);
        continue;
      }
      if (entry.name === ".catalyst-data-root.json") {
        try {
          const markerPath = path.join(target, entry.name);
          const metadata = await lstat(markerPath);
          if (!metadata.isFile() || metadata.size > 4096)
            throw new Error("marker-unsafe");
          const marker = JSON.parse(await readFile(markerPath, "utf8"));
          if (
            marker?.schemaVersion !== 1 ||
            marker?.app !== "catalyst-workbench"
          ) {
            conflicts.push(entry.name);
          }
        } catch {
          conflicts.push(entry.name);
        }
      }
      continue;
    }
    conflicts.push(entry.name);
  }
  if (conflicts.length) {
    const error = new Error("target-not-empty");
    error.conflicts = conflicts.sort();
    throw error;
  }
}

function hasExactKeys(value, expected) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify([...expected].sort())
  );
}

function validStagingOwner(owner, source, target, stagingName) {
  return (
    hasExactKeys(owner, [
      "schemaVersion",
      "kind",
      "sourceRoot",
      "targetRoot",
      "stagingName",
    ]) &&
    owner.schemaVersion === 1 &&
    owner.kind === STAGING_OWNER_KIND &&
    owner.sourceRoot === source &&
    owner.targetRoot === target &&
    owner.stagingName === stagingName
  );
}

async function writeStagingOwner(staging, source, target) {
  const stagingName = path.basename(staging);
  await writeFile(
    path.join(staging, STAGING_OWNER_FILE),
    `${JSON.stringify({
      schemaVersion: 1,
      kind: STAGING_OWNER_KIND,
      sourceRoot: source,
      targetRoot: target,
      stagingName,
    })}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

async function recoverOwnedAtomicTemps(target) {
  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (!OWNED_ATOMIC_TEMP_PATTERN.test(entry.name)) continue;
    const candidate = path.join(target, entry.name);
    const metadata = await lstat(candidate);
    if (!metadata.isFile() || metadata.isSymbolicLink())
      throw new Error("atomic-temp-unsafe");
    await rm(candidate, { force: true });
  }
}

async function recoverOrphanStaging(source, target) {
  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (!STAGING_NAME_PATTERN.test(entry.name)) continue;
    const staging = path.join(target, entry.name);
    const metadata = await lstat(staging);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("orphan-staging-unsafe");
    }
    const children = await readdir(staging, { withFileTypes: true });
    if (children.length === 0) {
      // A worker may be terminated between mkdir and its first ownership write.
      await rm(staging, { recursive: true, force: true });
      continue;
    }
    const ownerEntry = children.find(({ name }) => name === STAGING_OWNER_FILE);
    if (!ownerEntry) throw new Error("orphan-staging-unsafe");
    const ownerFile = path.join(staging, STAGING_OWNER_FILE);
    const ownerMetadata = await lstat(ownerFile);
    if (
      !ownerMetadata.isFile() ||
      ownerMetadata.isSymbolicLink() ||
      ownerMetadata.size > 4096
    ) {
      throw new Error("orphan-staging-unsafe");
    }
    const owner = await readJson(ownerFile);
    if (!validStagingOwner(owner, source, target, entry.name)) {
      // A partial owner file is safe to remove only before any customer entry was copied.
      if (children.length !== 1) throw new Error("orphan-staging-unsafe");
    }
    await rm(staging, { recursive: true, force: true });
  }
}

function knownRuntimeChildren() {
  return new Set(
    [
      ...NEW_FORMAT_ENTRIES,
      ...Object.values(OLD_FORMAT_ENTRIES),
      ...RETIRED_IB_TOOLS_ENTRIES,
    ]
      .filter((entry) => entry.startsWith("runtime/"))
      .map((entry) => entry.slice("runtime/".length)),
  );
}

function migrationEntriesForInventory(inventoryEntries) {
  return inventoryEntries.map((sourceRel) => ({
    sourceRel,
    targetRel: sourceRel,
  }));
}

function topLevelEntriesForInventory(inventoryEntries) {
  return [
    ...new Set(inventoryEntries.map((relative) => relative.split("/")[0])),
  ].sort();
}

function isExactOneToOneMigrationPlan(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) return false;
  const sources = new Set();
  const targets = new Set();
  for (const entry of actual) {
    if (
      entry?.sourceRel !== entry?.targetRel ||
      sources.has(entry.sourceRel) ||
      targets.has(entry.targetRel)
    )
      return false;
    sources.add(entry.sourceRel);
    targets.add(entry.targetRel);
  }
  return actual.length > 0;
}

async function relocationEntries(source) {
  const durable = new Set(
    [...NEW_FORMAT_ENTRIES, ...Object.values(OLD_FORMAT_ENTRIES)].filter(
      (relative) => existsSync(path.join(source, relative)),
    ),
  );
  const knownTop = new Set(
    [
      ...NEW_FORMAT_ENTRIES,
      ...Object.values(OLD_FORMAT_ENTRIES),
      ...RETIRED_IB_TOOLS_ENTRIES,
    ].map((entry) => entry.split("/")[0]),
  );
  const unknown = [];
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (knownTop.has(entry.name) || isRootInternal(entry.name)) continue;
    if ([MANIFEST_FILE, EXECUTOR_JOURNAL_FILE].includes(entry.name)) continue;
    unknown.push(entry.name);
  }
  const runtime = path.join(source, "runtime");
  if (existsSync(runtime)) {
    const metadata = await lstat(runtime);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      unknown.push("runtime");
    else {
      const known = knownRuntimeChildren();
      for (const entry of await readdir(runtime, { withFileTypes: true })) {
        if (!known.has(entry.name)) unknown.push(`runtime/${entry.name}`);
      }
    }
  }
  return {
    durable: [...durable].sort(),
    unknown: [...new Set(unknown)].sort(),
  };
}

function sqliteOwned(relative) {
  if (SQLITE_RELATIVES.has(relative)) return true;
  for (const database of SQLITE_RELATIVES) {
    if ([`${database}-wal`, `${database}-shm`].includes(relative)) return true;
  }
  return false;
}

function copyFilter(source, candidate) {
  const relative = relativePosix(source, candidate);
  if (!relative) return true;
  if (sqliteOwned(relative)) return false;
  if (relative.startsWith("runtime/agent-home/logs_2.sqlite")) return false;
  return true;
}

async function frozenCopyIdentity(root, entries) {
  const hash = createHash("sha256");
  let files = 0;
  const visit = async (relative) => {
    const normalized = relative.split(path.sep).join("/");
    if (
      sqliteOwned(normalized) ||
      normalized.startsWith("runtime/agent-home/logs_2.sqlite")
    )
      return;
    const absolute = path.join(root, relative);
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) throw new Error("frozen-copy-symlink");
    if (metadata.isDirectory()) {
      hash.update(`${JSON.stringify([normalized, "directory"])}\n`);
      const children = await readdir(absolute);
      children.sort();
      for (const child of children) await visit(path.join(relative, child));
      return;
    }
    if (!metadata.isFile()) throw new Error("frozen-copy-unsupported");
    files += 1;
    const content = createHash("sha256");
    for await (const chunk of createReadStream(absolute)) content.update(chunk);
    hash.update(
      `${JSON.stringify([normalized, "file", metadata.size, content.digest("hex")])}\n`,
    );
  };
  for (const relative of entries) {
    if (existsSync(path.join(root, relative))) await visit(relative);
  }
  return { files, sha256: hash.digest("hex") };
}

async function copyDurableEntries(source, staging, entries) {
  for (const relative of entries) {
    if (sqliteOwned(relative)) continue;
    const from = path.join(source, relative);
    const to = path.join(staging, relative);
    if (!isWithin(staging, to) || existsSync(to))
      throw new Error("staging-conflict");
    await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
    await cp(from, to, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter: (candidate) => copyFilter(source, candidate),
    });
  }
}

function pathRebaseOperations(source, staging, target) {
  return [
    [
      path.join(staging, "runtime", "agent-home", "state_5.sqlite"),
      rebaseStateDatabase,
      {
        databasePath: path.join(
          staging,
          "runtime",
          "agent-home",
          "state_5.sqlite",
        ),
      },
    ],
    [
      path.join(staging, "conversation-projections-v1"),
      rebaseConversationProjectionDirectory,
      {
        projectionRoot: path.join(staging, "conversation-projections-v1"),
      },
    ],
    [
      path.join(staging, "meetings", "meeting-v1.sqlite3"),
      rebaseMeetingDatabase,
      {
        databasePath: path.join(staging, "meetings", "meeting-v1.sqlite3"),
      },
    ],
    [
      path.join(staging, "automations-v1.sqlite3"),
      rebaseAutomationDatabase,
      {
        databasePath: path.join(staging, "automations-v1.sqlite3"),
      },
    ],
    [
      path.join(staging, "transfer-station-v1", "transfer-station-v1.sqlite3"),
      rebaseTransferStationDatabase,
      {
        databasePath: path.join(
          staging,
          "transfer-station-v1",
          "transfer-station-v1.sqlite3",
        ),
      },
    ],
  ]
    .filter(([candidate]) => existsSync(candidate))
    .map(([, operation, options]) =>
      operation({
        sourceRoot: source,
        targetRoot: staging,
        stagingRoot: staging,
        finalTargetRoot: target,
        ...options,
      }),
    );
}

async function writeAtomicJson(root, name, value) {
  const target = path.join(root, name);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  await rename(temporary, target);
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    // error-policy: expected-failure an absent or invalid transaction record fails validation
    return null;
  }
}

async function validCompletedManifest(source, target) {
  const manifest = await readJson(path.join(target, MANIFEST_FILE));
  if (
    manifest?.version !== 2 ||
    manifest.status !== "completed" ||
    manifest.mode !== "relocation" ||
    manifest.completeForRelocation !== true ||
    manifest.businessCompatibilityComplete !== true ||
    manifest.legacyRoot !== source ||
    manifest.targetRoot !== target ||
    typeof manifest.sourceContentFingerprint !== "string" ||
    !Array.isArray(manifest.inventoryEntries) ||
    !manifest.inventoryEntries.length ||
    !Array.isArray(manifest.targetEntries) ||
    !manifest.targetEntries.length
  )
    return null;
  try {
    const inventory = await relocationEntries(source);
    if (
      inventory.unknown.length ||
      !inventory.durable.length ||
      JSON.stringify(manifest.inventoryEntries) !==
        JSON.stringify(inventory.durable)
    )
      return null;
    const migrationEntries = migrationEntriesForInventory(inventory.durable);
    const targetEntries = topLevelEntriesForInventory(inventory.durable);
    if (
      !isExactOneToOneMigrationPlan(
        manifest.migrationEntries,
        migrationEntries,
      ) ||
      JSON.stringify(manifest.targetEntries) !== JSON.stringify(targetEntries)
    )
      return null;
    const sourceIdentity = await captureRelocationSourceIdentity(source);
    if (
      sourceIdentity.hasSymlinks !== false ||
      manifest.sourceIdentity?.hasSymlinks !== false ||
      !migrationSourceIdentityMatches(manifest.sourceIdentity, sourceIdentity)
    )
      return null;
    const sourceContent = await captureMigrationContentIdentity(
      source,
      inventory.durable,
    );
    if (sourceContent.fingerprint !== manifest.sourceContentFingerprint)
      return null;
    const targetIdentity = await captureMigrationTargetIdentity(
      target,
      targetEntries,
    );
    if (
      manifest.targetIdentity?.hasSymlinks !== false ||
      targetIdentity.hasSymlinks !== false ||
      !migrationSourceIdentityMatches(manifest.targetIdentity, targetIdentity)
    )
      return null;
    return manifest.targetFingerprint === targetIdentity.fingerprint
      ? manifest
      : null;
  } catch {
    // error-policy: expected-failure changed source/target identity invalidates cached completion
    return null;
  }
}

async function recoverExecutorJournal(source, target) {
  const journalFile = path.join(target, EXECUTOR_JOURNAL_FILE);
  if (!existsSync(journalFile)) return;
  const journal = await readJson(journalFile);
  if (
    journal?.version !== 2 ||
    journal.sourceRoot !== source ||
    journal.targetRoot !== target ||
    typeof journal.sourceFingerprint !== "string" ||
    typeof journal.sourceContentFingerprint !== "string" ||
    !Array.isArray(journal.inventoryEntries) ||
    !journal.inventoryEntries.length ||
    !Array.isArray(journal.targetEntries) ||
    !journal.targetEntries.length ||
    typeof journal.stagingName !== "string" ||
    !STAGING_NAME_PATTERN.test(journal.stagingName) ||
    !Array.isArray(journal.entries)
  )
    throw new Error("executor-journal-invalid");
  const inventory = await relocationEntries(source);
  const expectedTargetEntries = topLevelEntriesForInventory(inventory.durable);
  if (
    inventory.unknown.length ||
    !inventory.durable.length ||
    JSON.stringify(journal.inventoryEntries) !==
      JSON.stringify(inventory.durable) ||
    JSON.stringify(journal.targetEntries) !==
      JSON.stringify(expectedTargetEntries) ||
    journal.entries.length !== expectedTargetEntries.length
  ) {
    throw new Error("executor-journal-invalid");
  }
  const sourceIdentity = await captureRelocationSourceIdentity(source);
  const sourceContent = await captureMigrationContentIdentity(
    source,
    inventory.durable,
  );
  if (
    sourceIdentity.hasSymlinks !== false ||
    journal.sourceIdentity?.hasSymlinks !== false ||
    journal.sourceFingerprint !== sourceIdentity.fingerprint ||
    !migrationSourceIdentityMatches(journal.sourceIdentity, sourceIdentity) ||
    journal.sourceContentFingerprint !== sourceContent.fingerprint
  ) {
    throw new Error("executor-journal-invalid");
  }
  const seen = new Set();
  const removable = [];
  for (const entry of journal.entries) {
    if (
      typeof entry?.relative !== "string" ||
      typeof entry?.content !== "string" ||
      !["planned", "published"].includes(entry?.state) ||
      seen.has(entry.relative)
    ) {
      throw new Error("executor-journal-invalid");
    }
    seen.add(entry.relative);
    const published = path.join(target, entry.relative);
    if (
      !isWithin(target, published) ||
      entry.relative !== expectedTargetEntries[seen.size - 1]
    ) {
      throw new Error("executor-journal-invalid");
    }
    if (!existsSync(published)) {
      if (entry.state === "published")
        throw new Error("published-target-changed");
      continue;
    }
    if (entry.state !== "published")
      throw new Error("executor-journal-invalid");
    const identity = await captureMigrationContentIdentity(target, [
      entry.relative,
    ]);
    if (identity.entries[entry.relative] !== entry.content)
      throw new Error("published-target-changed");
    removable.push(published);
  }
  const staging = path.join(target, journal.stagingName);
  if (!isWithin(target, staging)) throw new Error("executor-journal-invalid");
  if (existsSync(staging)) {
    const metadata = await lstat(staging);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error("staging-unsafe");
  }
  for (const published of removable)
    await rm(published, { recursive: true, force: true });
  if (existsSync(staging)) await rm(staging, { recursive: true, force: true });
  await rm(journalFile, { force: true });
}

async function publishStaging(
  source,
  target,
  staging,
  sourceIdentity,
  manifestBase,
  onEntryPublished,
) {
  const stagingName = path.basename(staging);
  const topLevel = (await readdir(staging))
    .filter((relative) => relative !== STAGING_OWNER_FILE)
    .sort();
  const stagedIdentity = await captureMigrationContentIdentity(
    staging,
    topLevel,
  );
  const journal = {
    version: 2,
    sourceRoot: source,
    targetRoot: target,
    sourceFingerprint: sourceIdentity.fingerprint,
    sourceIdentity,
    sourceContentFingerprint: manifestBase.sourceContentFingerprint,
    inventoryEntries: manifestBase.inventoryEntries,
    targetEntries: topLevel,
    stagingName,
    entries: topLevel.map((relative) => ({
      relative,
      content: stagedIdentity.entries[relative],
      state: "planned",
    })),
  };
  await writeAtomicJson(target, EXECUTOR_JOURNAL_FILE, journal);
  await rm(path.join(staging, STAGING_OWNER_FILE), { force: true });
  for (let index = 0; index < journal.entries.length; index += 1) {
    const entry = journal.entries[index];
    const destination = path.join(target, entry.relative);
    if (existsSync(destination)) throw new Error("target-publish-conflict");
    await rename(path.join(staging, entry.relative), destination);
    const published = await captureMigrationContentIdentity(target, [
      entry.relative,
    ]);
    if (published.entries[entry.relative] !== entry.content)
      throw new Error("target-publish-changed");
    entry.state = "published";
    await writeAtomicJson(target, EXECUTOR_JOURNAL_FILE, journal);
    await onEntryPublished?.(entry.relative, index + 1);
  }
  await rm(staging, { recursive: true, force: true });
  const targetEntries = journal.entries.map(({ relative }) => relative);
  const targetIdentity = await captureMigrationTargetIdentity(
    target,
    targetEntries,
  );
  const manifest = {
    ...manifestBase,
    version: 2,
    status: "completed",
    mode: "relocation",
    legacyRoot: source,
    targetRoot: target,
    sourceFingerprint: sourceIdentity.fingerprint,
    sourceIdentity,
    completeForRelocation: true,
    completeForLegacyImport: false,
    businessCompatibilityComplete:
      manifestBase.deferredCompatibility.length === 0,
    reclaimSafe: false,
    migrationEntries: migrationEntriesForInventory(
      manifestBase.inventoryEntries,
    ),
    targetEntries,
    targetFingerprint: targetIdentity.fingerprint,
    targetIdentity,
  };
  await writeAtomicJson(target, MANIFEST_FILE, manifest);
  await rm(path.join(target, EXECUTOR_JOURNAL_FILE), { force: true });
  return manifest;
}

export async function executeNextStartDataRootRelocation(
  sourceValue,
  targetValue,
  { onEntryPublished, onStagingReady } = {},
) {
  let source;
  let target;
  let staging = null;
  try {
    source = await canonicalDirectory(normalizeMigrationRoot(sourceValue));
    target = await canonicalDirectory(normalizeMigrationRoot(targetValue), {
      allowMissing: true,
    });
    if (
      source === target ||
      isWithin(source, target) ||
      isWithin(target, source)
    ) {
      return failed("roots-overlap");
    }
    const completed = await validCompletedManifest(source, target);
    if (completed) return { status: "already-migrated", manifest: completed };
    await recoverExecutorJournal(source, target);
    await recoverOwnedAtomicTemps(target);
    await recoverOrphanStaging(source, target);
    await assertTargetAvailable(target);

    const inventory = await relocationEntries(source);
    if (inventory.unknown.length)
      return failed("source-inventory-unknown", {
        unknownEntries: inventory.unknown,
      });
    if (!inventory.durable.length) return failed("source-empty");

    const sourceIdentity = await captureRelocationSourceIdentity(source);
    const sourceContent = await captureMigrationContentIdentity(
      source,
      inventory.durable,
    );
    const sourceFrozenCopy = await frozenCopyIdentity(
      source,
      inventory.durable,
    );
    if (sourceIdentity.hasSymlinks || sourceContent.hasSymlinks)
      return failed("source-symlink");
    const before = buildCustomerReconciliationReport({
      root: source,
      logicalRoot: source,
    });
    if (before.status !== "ok") return failed("source-reconciliation-blocked");

    staging = path.join(target, `${STAGING_PREFIX}${randomUUID()}`);
    await mkdir(staging, { recursive: false, mode: 0o700 });
    const canonicalStaging = await canonicalDirectory(staging);
    await writeStagingOwner(canonicalStaging, source, target);
    await copyDurableEntries(source, canonicalStaging, inventory.durable);
    const sqlite = await snapshotKnownSqliteDatabases({
      sourceRoot: source,
      stagingRoot: canonicalStaging,
    });
    if (sqlite.status !== "ok")
      return failed("sqlite-snapshot-blocked", { sqlite: sqlite.block });
    for (const relative of COPY_ONLY_SQLITE_RELATIVES) {
      if (
        !existsSync(path.join(source, relative)) ||
        existsSync(path.join(canonicalStaging, relative))
      )
        continue;
      await mkdir(path.dirname(path.join(canonicalStaging, relative)), {
        recursive: true,
      });
      await cp(
        path.join(source, relative),
        path.join(canonicalStaging, relative),
        {
          force: false,
          errorOnExist: true,
        },
      );
    }
    const stagedFrozenCopy = await frozenCopyIdentity(
      canonicalStaging,
      inventory.durable,
    );
    if (
      sourceFrozenCopy.files !== stagedFrozenCopy.files ||
      sourceFrozenCopy.sha256 !== stagedFrozenCopy.sha256
    ) {
      return failed("frozen-copy-mismatch");
    }

    const rebases = pathRebaseOperations(source, canonicalStaging, target);
    const blockedRebase = rebases.find(({ status }) => status !== "ok");
    if (blockedRebase)
      return failed("path-rebase-blocked", { pathRebase: blockedRebase.block });

    const after = buildCustomerReconciliationReport({
      root: canonicalStaging,
      logicalRoot: target,
    });
    const reconciliation = compareCustomerReconciliationReports(before, after);
    if (reconciliation.status !== "ok" || !reconciliation.compatible) {
      return failed("customer-reconciliation-mismatch", {
        mismatches: reconciliation.mismatches ?? ["report-unavailable"],
      });
    }
    await onStagingReady?.(canonicalStaging);
    const finalSourceIdentity = await captureRelocationSourceIdentity(source);
    const finalSourceContent = await captureMigrationContentIdentity(
      source,
      inventory.durable,
    );
    if (
      !migrationSourceIdentityMatches(sourceIdentity, finalSourceIdentity) ||
      sourceContent.fingerprint !== finalSourceContent.fingerprint
    ) {
      return failed("source-changed");
    }

    const deferredCompatibility = [];
    if (
      inventory.durable.some((relative) =>
        [
          "runtime/agent-home",
          ...Object.values(OLD_FORMAT_ENTRIES),
          "cw",
          "conversation-projections-v1",
        ].includes(relative),
      )
    )
      deferredCompatibility.push("009-runtime-artifact-path-compatibility");
    const manifest = await publishStaging(
      source,
      target,
      canonicalStaging,
      sourceIdentity,
      {
        sourceContentFingerprint: sourceContent.fingerprint,
        frozenCopy: sourceFrozenCopy,
        inventoryEntries: inventory.durable,
        sqliteSnapshots: sqlite.snapshots,
        reconciliation: { before, after, comparison: reconciliation },
        deferredCompatibility,
        result: {
          relocated: inventory.durable,
          targetConflicts: [],
          unmigratedItems: [],
          pathRebase: rebases,
        },
      },
      onEntryPublished,
    );
    staging = null;
    return { status: "completed", manifest, result: manifest.result };
  } catch (error) {
    return failed(error?.message ?? "relocation-executor-failed", {
      ...(Array.isArray(error?.conflicts)
        ? { targetConflicts: error.conflicts }
        : {}),
    });
  } finally {
    if (staging && existsSync(staging)) {
      try {
        await rm(staging, { recursive: true, force: true });
      } catch (cleanupError) {
        // error-policy: best-effort inactive staging cleanup cannot replace the relocation result
        recordElectronBestEffortFailure(
          "data-root.relocation.staging-cleanup",
          cleanupError,
        );
      }
    }
  }
}
