// Boundary: Electron desktop host; captures the identity of one legacy migration source.
// The identity binds a normalized root path to deterministic metadata for every entry the
// migration copies. It is intentionally metadata-only so detection does not read/hash large
// user files; source mutation during migration is caught by taking the identity twice.

import path from "node:path";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, realpathSync } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";

import {
  DISPOSABLE_ENTRIES,
  NEW_FORMAT_ENTRIES,
  OLD_FORMAT_ENTRIES,
  REGENERABLE_ROOT_ENTRIES,
  RETIRED_IB_TOOLS_ENTRIES,
  isRegenerableRootEntry,
} from "./detect.mjs";

const SOURCE_IDENTITY_VERSION = 2;
const AGENT_HOME_EXCLUDE_PREFIXES = ["logs_2.sqlite"];
function isSqliteCoordinationSidecar(relative) {
  return relative.endsWith("-wal") || relative.endsWith("-shm");
}
const ROOT_SQLITE_COORDINATION_SIDECARS = NEW_FORMAT_ENTRIES.filter((entry) => (
  !entry.includes("/") && isSqliteCoordinationSidecar(entry)
));
const ROOT_INTERNAL_ENTRIES = new Set([
  ...DISPOSABLE_ENTRIES,
  ...REGENERABLE_ROOT_ENTRIES,
  ...RETIRED_IB_TOOLS_ENTRIES.filter((entry) => !entry.includes("/")),
  ".catalyst-data-root.json",
  "data-location.json",
  ".catalyst-migration.json",
  ".catalyst-migration-journal.json",
  ".catalyst-reclaim.json",
]);
const RETIRED_RUNTIME_ENTRIES = new Set(
  RETIRED_IB_TOOLS_ENTRIES
    .filter((entry) => entry.startsWith("runtime/"))
    .map((entry) => entry.slice("runtime/".length)),
);
export const MIGRATION_SOURCE_ENTRIES = [
  ...NEW_FORMAT_ENTRIES,
  ...Object.values(OLD_FORMAT_ENTRIES),
];

export function normalizeMigrationRoot(root) {
  const resolved = path.normalize(path.resolve(root));
  let ancestor = resolved;
  const missingSegments = [];
  while (!existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return resolved;
    missingSegments.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  return path.join(realpathSync.native(ancestor), ...missingSegments);
}

function updateRecord(hash, record) {
  hash.update(`${JSON.stringify(record)}\n`);
}

function isExcludedAgentHomeLog(entryRoot, relative) {
  return entryRoot === "runtime/agent-home"
    && relative !== entryRoot
    && AGENT_HOME_EXCLUDE_PREFIXES.some((prefix) => path.basename(relative).startsWith(prefix));
}

async function fileContentHash(absolute) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(absolute)) hash.update(chunk);
  return hash.digest("hex");
}

async function fingerprintEntry(root, rel, {
  hashContents = false,
  contentOnly = false,
  logicalRel = rel,
  onSymlink,
} = {}) {
  const hash = createHash("sha256");

  async function visit(absolute, relative) {
    if (isExcludedAgentHomeLog(rel, relative)) return;
    let entry;
    try {
      entry = await lstat(absolute, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        updateRecord(hash, [relative, "absent"]);
        return;
      }
      throw error;
    }

    const metadata = contentOnly
      ? [entry.size.toString()]
      : [
          entry.mode.toString(),
          entry.size.toString(),
          entry.mtimeNs.toString(),
          entry.ctimeNs.toString(),
        ];
    if (entry.isSymbolicLink()) {
      onSymlink?.();
      updateRecord(hash, [relative, "symlink", ...metadata, await readlink(absolute)]);
      return;
    }
    if (!entry.isDirectory()) {
      updateRecord(hash, [
        relative,
        entry.isFile() ? "file" : "other",
        ...metadata,
        ...(hashContents && entry.isFile() ? [await fileContentHash(absolute)] : []),
      ]);
      return;
    }

    // Directory mtimes also change when an intentionally excluded log is created or removed.
    // The ordered child records already capture every included tree mutation.
    updateRecord(hash, contentOnly
      ? [relative, "directory"]
      : [relative, "directory", entry.mode.toString()]);
    const children = await readdir(absolute);
    children.sort();
    for (const child of children) {
      await visit(path.join(absolute, child), path.posix.join(relative, child));
    }
  }

  await visit(path.join(root, rel), logicalRel);
  return hash.digest("hex");
}

function entryKind(entry) {
  if (entry.isSymbolicLink()) return "symlink";
  if (entry.isDirectory()) return "directory";
  if (entry.isFile()) return "file";
  return "other";
}

async function fingerprintDirectoryTopology(root, rel, {
  ignored = new Set(),
  ignoreName = () => false,
} = {}) {
  const absolute = path.join(root, rel);
  const hash = createHash("sha256");
  let hasSymlinks = false;
  let directory;
  try {
    directory = await lstat(absolute);
  } catch (error) {
    if (error?.code === "ENOENT") {
      updateRecord(hash, [rel, "absent"]);
      return { fingerprint: hash.digest("hex"), hasSymlinks };
    }
    throw error;
  }
  if (!directory.isDirectory() || directory.isSymbolicLink()) {
    hasSymlinks = directory.isSymbolicLink();
    updateRecord(hash, [
      rel,
      entryKind(directory),
      ...(hasSymlinks ? [await readlink(absolute)] : []),
    ]);
    return { fingerprint: hash.digest("hex"), hasSymlinks };
  }

  const children = (await readdir(absolute))
    .filter((name) => !ignored.has(name) && !ignoreName(name))
    .sort();
  for (const child of children) {
    const childPath = path.join(absolute, child);
    let entry;
    try {
      entry = await lstat(childPath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        updateRecord(hash, [child, "absent"]);
        continue;
      }
      throw error;
    }
    const kind = entryKind(entry);
    if (kind === "symlink") hasSymlinks = true;
    updateRecord(hash, [
      child,
      kind,
      ...(kind === "symlink" ? [await readlink(childPath)] : []),
    ]);
  }
  return { fingerprint: hash.digest("hex"), hasSymlinks };
}

async function captureMigrationTreeIdentity(rootValue, relativeEntries, {
  hashContents = false,
  contentOnly = false,
  requirePresent = false,
} = {}) {
  const root = normalizeMigrationRoot(rootValue);
  const entries = {};
  let hasSymlinks = false;
  for (const rel of [...new Set(relativeEntries)].sort()) {
    if (requirePresent && !existsSync(path.join(root, rel))) {
      const error = new Error(`Migration target entry is missing: ${rel}`);
      error.code = "MIGRATION_TARGET_INCOMPLETE";
      throw error;
    }
    entries[rel] = await fingerprintEntry(root, rel, {
      hashContents,
      contentOnly,
      onSymlink: () => { hasSymlinks = true; },
    });
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(entries))
    .digest("hex");
  return { version: SOURCE_IDENTITY_VERSION, root, fingerprint, entries, hasSymlinks };
}

export async function captureMigrationSourceIdentity(legacyRoot, {
  entries = MIGRATION_SOURCE_ENTRIES,
  ignoreSqliteCoordinationMetadata = false,
  ignoredTopLevelEntries = [],
} = {}) {
  // The next-start SQLite snapshot reader can create/update WAL/SHM coordination metadata itself.
  // That caller excludes only their metadata identity and separately hashes their bytes before and
  // after snapshot. Legacy import keeps the stricter default because it has no logical snapshot.
  const sourceEntries = ignoreSqliteCoordinationMetadata
    ? entries.filter((entry) => !isSqliteCoordinationSidecar(entry))
    : entries;
  const identity = await captureMigrationTreeIdentity(legacyRoot, sourceEntries);
  const rootIgnored = new Set(ROOT_INTERNAL_ENTRIES);
  for (const entry of ignoredTopLevelEntries) rootIgnored.add(entry.split("/")[0]);
  if (ignoreSqliteCoordinationMetadata) {
    for (const entry of ROOT_SQLITE_COORDINATION_SIDECARS) rootIgnored.add(entry);
  }
  const [rootTopology, runtimeTopology] = await Promise.all([
    fingerprintDirectoryTopology(identity.root, ".", {
      ignored: rootIgnored,
      ignoreName: isRegenerableRootEntry,
    }),
    fingerprintDirectoryTopology(identity.root, "runtime", {
      ignored: RETIRED_RUNTIME_ENTRIES,
    }),
  ]);
  const topology = {
    root: rootTopology.fingerprint,
    runtime: runtimeTopology.fingerprint,
  };
  return {
    ...identity,
    fingerprint: createHash("sha256")
      .update(JSON.stringify({ entries: identity.entries, topology }))
      .digest("hex"),
    topology,
    hasSymlinks: identity.hasSymlinks
      || rootTopology.hasSymlinks
      || runtimeTopology.hasSymlinks,
  };
}

export function captureMigrationTargetIdentity(targetRoot, targetEntries) {
  return captureMigrationTreeIdentity(targetRoot, targetEntries, {
    hashContents: true,
    requirePresent: true,
  });
}

export function captureMigrationContentIdentity(root, relativeEntries) {
  return captureMigrationTreeIdentity(root, relativeEntries, {
    hashContents: true,
    contentOnly: true,
    requirePresent: true,
  });
}

export function captureMigrationPathContentFingerprint(absolute) {
  return fingerprintEntry(path.dirname(absolute), path.basename(absolute), {
    hashContents: true,
    contentOnly: true,
    logicalRel: ".",
  });
}

export function migrationSourceIdentityMatches(left, right) {
  return left?.version === SOURCE_IDENTITY_VERSION
    && right?.version === SOURCE_IDENTITY_VERSION
    && left.root === right.root
    && left.fingerprint === right.fingerprint;
}
