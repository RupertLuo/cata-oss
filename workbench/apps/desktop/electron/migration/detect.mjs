// Boundary: Electron desktop host; read-only inspection of a legacy Catalyst data folder.
// Classifies a mixed "%APPDATA%/Cata" directory into old-format vs new-format data so
// the migration assistant can relocate the new data verbatim and translate the old data.

import path from "node:path";

import { CHROMIUM_PARTITIONS_DIRECTORY } from "./legacy-browser-partition-policy.mjs";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isDataRootRelocationControlFileName } from "../data-root-relocation.mjs";

// Chromium/Electron caches and process-local artifacts that are reproducible. Persistent
// profile state is intentionally not in this set: Workbench stores owned preferences in
// Local Storage and the OpenCLI browser keeps customer login/session state in Partitions.
export const DISPOSABLE_ENTRIES = new Set([
  "Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "Shared Dictionary", "DevToolsActivePort", "startup.log",
]);

// New-format data (written by the current preview) — relocated verbatim to the new root.
// Only meaningful state; excludes disposable caches above and the huge Agent Runtime log DB.
export const NEW_FORMAT_ENTRIES = [
  "settings-v1.json",
  // FileSettingsStore can leave this recovery generation after an interrupted replace.
  // It must travel with the authoritative settings document; the target store decides
  // which generation wins when it next opens.
  "settings-v1.json.previous",
  // Electron Main-owned update automation choices are independent of Local Backend settings.
  "update-preferences-v1.json",
  // Product Account authority is a Local Backend-owned critical record. Keep both atomic
  // generations as opaque frozen copies: relocation may hash/copy them, but must never parse
  // account identity into an Electron migration report.
  "product-account-authority-v1.json",
  "product-account-authority-v1.json.previous",
  // The owner registry is snapshotted as one logical SQLite database. WAL/SHM are inventory
  // members so a stopped-writer generation is known, but the snapshot path never copies them.
  "account-owner-registry-v1.sqlite3",
  "account-owner-registry-v1.sqlite3-wal",
  "account-owner-registry-v1.sqlite3-shm",
  "cw",
  "cw-d",
  "ppt-pro-v1",
  "conversation-projections-v1",
  "conversation-workspaces-v1",
  "meeting-transcriptions-v1",
  "transfer-station-v1",
  "research-repository",
  "selected-channel",
  "automations-v1.sqlite3",
  "automations-v1.sqlite3-wal",
  "automations-v1.sqlite3-shm",
  "model-usage-v1.sqlite3",
  "model-usage-v1.sqlite3-wal",
  "model-usage-v1.sqlite3-shm",
  "meetings",
  "desktop-update-device-id",
  // Renderer-owned preferences and persistent embedded-browser/account state. Copying these
  // is only safe while Chromium is not running; data-root relocation is therefore queued for
  // the next process start rather than executed in the live settings window.
  "blob_storage",
  "Local Storage",
  "Session Storage",
  "Service Worker",
  "IndexedDB",
  "File System",
  "Network",
  "WebStorage",
  CHROMIUM_PARTITIONS_DIRECTORY,
  "SharedStorage",
  "DIPS",
  "Local State",
  "Preferences",
  "QuotaManager",
  "QuotaManager-journal",
  "TransportSecurity",
  "runtime/agent-home",
];

// Chromium owns these profile stores for the lifetime of the Electron process. A next-start
// relocation can move them before Chromium starts; a live legacy import must leave them at source.
export const CHROMIUM_PROFILE_ENTRIES = [
  "blob_storage",
  "Local Storage",
  "Session Storage",
  "Service Worker",
  "IndexedDB",
  "File System",
  "Network",
  "WebStorage",
  CHROMIUM_PARTITIONS_DIRECTORY,
  "SharedStorage",
  "DIPS",
  "Local State",
  "Preferences",
  "QuotaManager",
  "QuotaManager-journal",
  "TransportSecurity",
];

const CHROMIUM_PROFILE_ENTRY_SET = new Set(CHROMIUM_PROFILE_ENTRIES);

export function migrationInventory(mode) {
  if (mode === "relocation") return NEW_FORMAT_ENTRIES;
  if (mode === "legacy-import") {
    return NEW_FORMAT_ENTRIES.filter((entry) => !CHROMIUM_PROFILE_ENTRY_SET.has(entry));
  }
  throw new TypeError(`Unknown migration mode: ${mode}`);
}

// Root entries produced by Workbench itself that are either locks for an already-stopped
// writer or reproducible diagnostics/runtime helpers. They are deliberately not copied and
// must not make an otherwise complete relocation look like unknown customer data.
export const REGENERABLE_ROOT_ENTRIES = new Set([
  "settings-v1.json.lock",
  "logs",
  "diagnostics",
  "funasr",
  "runtime-tools",
  "Crashpad",
  "Dictionaries",
  "SingletonCookie",
  "SingletonLock",
  "SingletonSocket",
]);

export function isRegenerableRootEntry(name) {
  return REGENERABLE_ROOT_ENTRIES.has(name)
    || isDataRootRelocationControlFileName(name)
    || name.startsWith("Singleton")
    || (name.startsWith(".catalyst-settings-") && name.endsWith(".tmp"))
    || (name.startsWith(".catalyst-update-preferences-") && name.endsWith(".tmp"));
}

// Old-format data that still has current compatibility semantics. The session list is used to
// make legacy conversations visible/resumable; other IB-Tools prototype paths are retired below.
export const OLD_FORMAT_ENTRIES = {
  agentSession: "runtime/agent-session.json",
};

// Retired IB-Tools prototype residue. Neither origin/main (0.1.64) nor current 0.2.x has a
// production reader/writer for these exact paths; only migration/reclaim reporting names them.
// They are outside the N-1 compatibility boundary: leave them in place or remove them with an
// explicitly selected old root, but never copy or interpret them as current Cata state.
export const RETIRED_IB_TOOLS_ENTRIES = [
  "runtime/catalyst-uploads",
  "runtime/catalyst-workspaces",
  "runtime/agent-workspace",
  "runtime/evidencefs",
  "runtime/feeds",
  "runtime/curated_feeds.db",
  "runtime/curated_feeds.db-wal",
  "runtime/curated_feeds.db-shm",
  "runtime/curated_feeds.db-journal",
  "runtime/market-data.sqlite",
  "runtime/market-data.sqlite-wal",
  "runtime/market-data.sqlite-shm",
  "runtime/market-data.sqlite-journal",
  "settings.json",
  "runtime/catalyst-state.json",
];

function safeExists(p) {
  try {
    return existsSync(p);
  } catch {
    return false;
  }
}

function countSessions(agentSessionPath) {
  try {
    const data = JSON.parse(readFileSync(agentSessionPath, "utf8"));
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    const withThread = sessions.filter((s) => s && typeof s.thread_id === "string" && s.thread_id);
    const messages = sessions.reduce(
      (n, s) => n + (Array.isArray(s.messages) ? s.messages.length : 0),
      0,
    );
    return {
      schemaVersion: data.schema_version ?? null,
      sessions: sessions.length,
      sessionsWithThread: withThread.length,
      messages,
    };
  } catch {
    return null;
  }
}

// Inspect a candidate legacy root. Returns a structured report; never throws.
export function inspectLegacyRoot(legacyRoot, { mode = "relocation" } = {}) {
  const inventory = migrationInventory(mode);
  const excludedInventory = mode === "legacy-import" ? CHROMIUM_PROFILE_ENTRIES : [];
  const report = {
    root: legacyRoot,
    exists: safeExists(legacyRoot),
    hasNewFormat: false,
    hasOldFormat: false,
    newFormatPresent: [],
    preservedNewFormatPresent: [],
    oldFormat: {},
    chat: null,
  };
  if (!report.exists) return report;

  for (const rel of inventory) {
    if (safeExists(path.join(legacyRoot, rel))) report.newFormatPresent.push(rel);
  }
  for (const rel of excludedInventory) {
    if (safeExists(path.join(legacyRoot, rel))) report.preservedNewFormatPresent.push(rel);
  }
  report.hasNewFormat = report.newFormatPresent.length > 0
    || report.preservedNewFormatPresent.length > 0;

  for (const [key, rel] of Object.entries(OLD_FORMAT_ENTRIES)) {
    report.oldFormat[key] = safeExists(path.join(legacyRoot, rel));
  }
  report.hasOldFormat = Object.values(report.oldFormat).some(Boolean);

  const agentSessionPath = path.join(legacyRoot, OLD_FORMAT_ENTRIES.agentSession);
  if (safeExists(agentSessionPath)) {
    report.chat = countSessions(agentSessionPath);
  }
  return report;
}

// Locate the state DB inside a root's relocated agent-home, if present.
export function stateDbPath(root) {
  const candidate = path.join(root, "runtime", "agent-home", "state_5.sqlite");
  return safeExists(candidate) ? candidate : null;
}

export function agentSessionPath(root) {
  const candidate = path.join(root, "runtime", "agent-session.json");
  return safeExists(candidate) ? candidate : null;
}
