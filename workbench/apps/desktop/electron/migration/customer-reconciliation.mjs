// Boundary: customer upgrade acceptance; emits aggregate counts, openability, and hashes only.
// It never includes conversation text, prompts, account identifiers, session bytes, or absolute paths.

import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";

const REPORT_SCHEMA = 1;
const MAX_RECONCILED_FILES = 10_000;
const MAX_CRITICAL_FILES = 256;
const SELECTED_DATABASES = [
  ["rss", "selected-channel/rss/rss-v1.sqlite3", ["rss_sources", "rss_articles"]],
  ["followedCompanies", "selected-channel/followed-companies/followed-companies-v1.sqlite3", [
    "followed_companies", "followed_company_update_runs", "followed_company_events",
  ]],
  ["home", "selected-channel/home/home-v1.sqlite3", [
    "home_conversations", "home_preferences", "home_turn_snapshots",
  ]],
];
const ACCOUNT_AUTHORITY_FILES = [
  ["current", "product-account-authority-v1.json"],
  ["previous", "product-account-authority-v1.json.previous"],
];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalRoot(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new Error("root-invalid");
  const metadata = lstatSync(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("root-unsafe");
  return realpathSync.native(root);
}

function createPathResolver(physicalRoot, logicalRoot) {
  if (logicalRoot == null) return (value) => value;
  if (typeof logicalRoot !== "string" || !path.isAbsolute(logicalRoot)) {
    throw new Error("logical-root-invalid");
  }
  const logical = path.resolve(logicalRoot);
  return (value) => {
    if (typeof value !== "string" || !path.isAbsolute(value)) return value;
    const relative = path.relative(logical, path.resolve(value));
    return (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)))
      ? path.join(physicalRoot, relative)
      : value;
  };
}

function fileStatus(value, expected = null, resolvePath = (candidate) => candidate) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return { openable: false, kind: null };
  try {
    const physical = resolvePath(value);
    const metadata = lstatSync(physical);
    if (metadata.isSymbolicLink()) return { openable: false, kind: null };
    const kind = metadata.isFile() ? "file" : metadata.isDirectory() ? "directory" : null;
    if (!kind || (expected && kind !== expected)) return { openable: false, kind };
    realpathSync.native(physical);
    return { openable: true, kind };
  } catch {
    return { openable: false, kind: null };
  }
}

function queryCount(database, table) {
  return Number(database.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count);
}

function tableNames(database) {
  return new Set(
    database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((row) => row.name),
  );
}

function readDatabase(file, requiredTables, inspect, versionedCountTables = []) {
  if (!existsSync(file)) return { present: false, readable: true, counts: {} };
  let database;
  try {
    const metadata = lstatSync(file);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("unsafe");
    database = new DatabaseSync(file, { readOnly: true });
    const quick = database.prepare("PRAGMA quick_check").get().quick_check;
    if (quick !== "ok") throw new Error("quick-check");
    if (database.prepare("PRAGMA foreign_key_check").all().length !== 0) {
      throw new Error("foreign-key-check");
    }
    const tables = tableNames(database);
    if (!requiredTables.every((table) => tables.has(table))) throw new Error("schema");
    const schemaVersion = Number(database.prepare("PRAGMA user_version").get().user_version);
    const counts = Object.fromEntries(requiredTables.map((table) => [table, queryCount(database, table)]));
    for (const { table, sinceVersion, priorVersionEquivalent } of versionedCountTables) {
      if (schemaVersion < sinceVersion) {
        if (priorVersionEquivalent && schemaVersion >= priorVersionEquivalent.sinceVersion) {
          if (!tables.has(priorVersionEquivalent.table)) throw new Error("schema");
          counts[table] = queryCount(database, priorVersionEquivalent.table);
        } else {
          counts[table] = 0;
        }
        continue;
      }
      if (!tables.has(table)) throw new Error("schema");
      counts[table] = queryCount(database, table);
    }
    return {
      present: true,
      readable: true,
      schemaVersion,
      counts,
      ...(inspect ? inspect(database) : {}),
    };
  } catch {
    return { present: true, readable: false, counts: {}, error: "database-unreadable" };
  } finally {
    database?.close();
  }
}

function rolloutSummary(file, resolvePath) {
  const status = fileStatus(file, "file", resolvePath);
  if (!status.openable) return { openable: false, records: 0, messages: 0, invalidRecords: 0 };
  try {
    let records = 0;
    let messages = 0;
    let invalidRecords = 0;
    for (const line of readFileSync(resolvePath(file), "utf8").split(/\r?\n/u).filter(Boolean)) {
      records += 1;
      try {
        const record = JSON.parse(line);
        const payloadType = record?.payload?.type;
        if (record?.type === "message"
          || payloadType === "message"
          || payloadType === "user_message"
          || payloadType === "assistant_message") messages += 1;
      } catch (error) {
        // error-policy: best-effort invalid rollout diagnostics accompany incompatibility evidence
        recordElectronBestEffortFailure("migration.reconciliation.rollout-parse", error);
        invalidRecords += 1;
      }
    }
    return { openable: true, records, messages, invalidRecords };
  } catch {
    return { openable: false, records: 0, messages: 0, invalidRecords: 1 };
  }
}

function threadReport(root, resolvePath) {
  return readDatabase(
    path.join(root, "runtime", "agent-home", "state_5.sqlite"),
    ["threads"],
    (database) => {
      const columns = new Set(database.prepare("PRAGMA table_info(threads)").all().map((row) => row.name));
      if (!["cwd", "rollout_path"].every((column) => columns.has(column))) throw new Error("schema");
      const rows = database.prepare("SELECT cwd,rollout_path FROM threads").all();
      const report = {
        rolloutRecords: 0,
        messages: 0,
        invalidRolloutRecords: 0,
        rolloutOpenable: 0,
        workspaceOpenable: 0,
        resumePrerequisitesOpenable: 0,
      };
      for (const row of rows) {
        const rollout = rolloutSummary(row.rollout_path, resolvePath);
        const workspace = fileStatus(row.cwd, "directory", resolvePath);
        report.rolloutRecords += rollout.records;
        report.messages += rollout.messages;
        report.invalidRolloutRecords += rollout.invalidRecords;
        if (rollout.openable) report.rolloutOpenable += 1;
        if (workspace.openable) report.workspaceOpenable += 1;
        if (rollout.openable && workspace.openable) report.resumePrerequisitesOpenable += 1;
      }
      return report;
    },
  );
}

function meetingReport(root, resolvePath) {
  const meetingRoot = path.join(root, "meetings");
  return readDatabase(
    path.join(meetingRoot, "meeting-v1.sqlite3"),
    [
      "meetings", "live_sessions", "segments", "sources", "jobs", "job_turns",
      "transcripts", "minute_versions",
    ],
    (database) => {
      const workspaces = database.prepare(
        "SELECT workspace_path FROM meetings WHERE workspace_path IS NOT NULL",
      ).all();
      const unfinishedJobRecords = Number(database.prepare(
        "SELECT COUNT(*) AS count FROM jobs WHERE state IN ('running','waitingForUser','interrupted')",
      ).get().count);
      const interruptedOrActiveLiveRecords = Number(database.prepare(
        "SELECT COUNT(*) AS count FROM live_sessions WHERE state IN ('recording','paused','finalizing','interrupted')",
      ).get().count);
      const relativeFiles = [
        ...database.prepare("SELECT relative_path AS path FROM sources").all(),
        ...database.prepare("SELECT markdown_relative_path AS path FROM transcripts").all(),
        ...database.prepare("SELECT json_relative_path AS path FROM transcripts").all(),
        ...database.prepare("SELECT relative_path AS path FROM minute_versions").all(),
      ];
      if (relativeFiles.length > MAX_RECONCILED_FILES) throw new Error("meeting-files-unbounded");
      const files = relativeFiles.map((row) => {
        const relative = typeof row.path === "string" ? row.path : "";
        const candidate = path.resolve(meetingRoot, relative);
        const inside = !path.isAbsolute(relative)
          && path.relative(meetingRoot, candidate) !== ""
          && !path.relative(meetingRoot, candidate).startsWith("..")
          && !path.isAbsolute(path.relative(meetingRoot, candidate));
        return inside
          ? hashRegularFile(candidate, sha256(`meeting-file:${relative}`))
          : { key: sha256("meeting-file:invalid"), openable: false, size: 0, sha256: null };
      });
      return {
        workspaceReferences: workspaces.length,
        workspaceOpenable: workspaces.filter((row) => (
          fileStatus(row.workspace_path, "directory", resolvePath).openable
        )).length,
        unfinishedJobRecords,
        interruptedOrActiveLiveRecords,
        files,
      };
    },
    [{ table: "live_transcript_segments", sinceVersion: 5 }],
  );
}

function automationReport(root, resolvePath) {
  return readDatabase(
    path.join(root, "automations-v1.sqlite3"),
    ["automation_definitions", "automation_runs"],
    (database) => {
      const workspaces = [];
      let invalidDrafts = 0;
      for (const row of database.prepare("SELECT draft_json FROM automation_definitions").all()) {
        try {
          workspaces.push(JSON.parse(row.draft_json).workspace);
        } catch (error) {
          // error-policy: best-effort invalid draft diagnostics accompany blocked reconciliation
          recordElectronBestEffortFailure("migration.reconciliation.automation-draft", error);
          invalidDrafts += 1;
        }
      }
      for (const row of database.prepare(
        "SELECT execution_draft_json FROM automation_runs WHERE execution_draft_json IS NOT NULL",
      ).all()) {
        try {
          workspaces.push(JSON.parse(row.execution_draft_json).workspace);
        } catch (error) {
          // error-policy: best-effort invalid execution diagnostics accompany blocked reconciliation
          recordElectronBestEffortFailure("migration.reconciliation.automation-execution", error);
          invalidDrafts += 1;
        }
      }
      const unfinishedRuns = Number(database.prepare(
        "SELECT COUNT(*) AS count FROM automation_runs WHERE completed_at_ms IS NULL",
      ).get().count);
      return {
        workspaceReferences: workspaces.length,
        workspaceOpenable: workspaces.filter((value) => (
          fileStatus(value, "directory", resolvePath).openable
        )).length,
        invalidDrafts,
        unfinishedRuns,
      };
    },
    [
      { table: "automation_mutation_receipts", sinceVersion: 7 },
      {
        table: "automation_mutation_deliveries",
        sinceVersion: 8,
        priorVersionEquivalent: { table: "automation_mutation_receipts", sinceVersion: 7 },
      },
    ],
  );
}

function settingsReport(root) {
  const file = path.join(root, "settings-v1.json");
  if (!existsSync(file)) return { present: false, readable: true };
  try {
    const bytes = readFileSync(file);
    const document = JSON.parse(bytes);
    return {
      present: true,
      readable: true,
      schemaVersion: Number(document.schemaVersion),
      revision: Number(document.settings?.revision),
      semanticSha256: sha256(JSON.stringify(document.settings)),
    };
  } catch {
    return { present: true, readable: false, error: "settings-unreadable" };
  }
}

function selectedChannelReport(root) {
  const tables = ["wechat_categories", "wechat_accounts", "wechat_articles"];
  const current = path.join(root, "selected-channel", "wechat", "wechat-v1.sqlite3");
  const legacy = path.join(root, "selected-channel", "selected-channel-v1.sqlite3");
  let wechatPath = current;
  if (existsSync(legacy)) {
    const currentReport = readDatabase(current, tables);
    if (!currentReport.present
      || (currentReport.readable && currentReport.counts.wechat_articles === 0)) {
      wechatPath = legacy;
    }
  }
  return {
    wechat: readDatabase(wechatPath, tables),
    ...Object.fromEntries(SELECTED_DATABASES.map(([name, relative, selectedTables]) => [
    name,
    readDatabase(path.join(root, relative), selectedTables),
    ])),
  };
}

function hashRegularFile(file, key) {
  const status = fileStatus(file, "file");
  if (!status.openable) return { key, openable: false, size: 0, sha256: null };
  const bytes = readFileSync(file);
  return { key, openable: true, size: bytes.length, sha256: sha256(bytes) };
}

function pptReport(root) {
  const index = path.join(root, "ppt-pro-v1", "templates", "index.json");
  if (!existsSync(index)) return { present: false, readable: true, templates: 0, files: [] };
  try {
    const document = JSON.parse(readFileSync(index, "utf8"));
    const templates = Array.isArray(document.templates) ? document.templates : null;
    if (!templates) throw new Error("invalid");
    if (templates.length > MAX_RECONCILED_FILES) throw new Error("unbounded");
    const files = templates.map((template) => hashRegularFile(
      path.join(root, "ppt-pro-v1", "templates", "sources", `${template.id}.pptx`),
      sha256(`ppt-template:${template.id}`),
    ));
    return {
      present: true,
      readable: true,
      templates: templates.length,
      files,
    };
  } catch {
    return { present: true, readable: false, templates: 0, files: [], error: "ppt-index-unreadable" };
  }
}

function accountReport(root, accountState) {
  const file = path.join(root, "runtime", "agent-home", "product-session.json");
  let sessionFile = "absent";
  if (existsSync(file)) {
    try {
      const metadata = lstatSync(file);
      sessionFile = metadata.isFile() && !metadata.isSymbolicLink() && metadata.size > 0
        ? "present"
        : "invalid";
    } catch {
      sessionFile = "unreadable";
    }
  }
  const allowed = new Set(["active", "degraded", "signedOut", "unknown"]);
  return {
    sessionFile,
    state: allowed.has(accountState) ? accountState : "unknown",
    authorityFiles: Object.fromEntries(ACCOUNT_AUTHORITY_FILES.map(([name, relative]) => [
      name,
      sensitiveFileIdentity(path.join(root, relative)),
    ])),
    ownerRegistry: readDatabase(
      path.join(root, "account-owner-registry-v1.sqlite3"),
      ["owner_namespaces", "resource_owners", "legacy_claim_receipts", "legacy_claim_policy"],
      undefined,
      [{ table: "workspace_mutation_receipts", sinceVersion: 4 }],
    ),
  };
}

// Account authority bytes are critical frozen-copy evidence. Do not JSON-parse them: the report
// is deliberately limited to presence and a whole-file digest, so accountId can never escape.
function sensitiveFileIdentity(file) {
  if (!existsSync(file)) return { present: false, sha256: null };
  try {
    const metadata = lstatSync(file);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("unsafe");
    return { present: true, sha256: sha256(readFileSync(file)) };
  } catch {
    return { present: true, sha256: null, error: "sensitive-file-unreadable" };
  }
}

function projectionPathReport(root, resolvePath) {
  const directory = path.join(root, "conversation-projections-v1");
  if (!existsSync(directory)) return { files: 0, absoluteReferences: 0, openableReferences: 0 };
  let files = 0;
  let absoluteReferences = 0;
  let openableReferences = 0;
  const visit = (value) => {
    if (typeof value === "string" && path.isAbsolute(value)) {
      absoluteReferences += 1;
      if (fileStatus(value, null, resolvePath).openable) openableReferences += 1;
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(visit);
    }
  };
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")) continue;
      files += 1;
      visit(JSON.parse(readFileSync(path.join(directory, entry.name), "utf8")));
    }
    return { files, absoluteReferences, openableReferences };
  } catch {
    return { files, absoluteReferences, openableReferences, error: "projection-unreadable" };
  }
}

function criticalFileReport(criticalFiles) {
  if (!Array.isArray(criticalFiles) || criticalFiles.length > MAX_CRITICAL_FILES) {
    throw new Error("critical-files-unbounded");
  }
  return criticalFiles.map((entry, index) => {
    const label = typeof entry?.label === "string" && /^[A-Za-z0-9._-]{1,64}$/u.test(entry.label)
      ? entry.label
      : `critical-${index + 1}`;
    return hashRegularFile(entry?.path, label);
  });
}

export function buildCustomerReconciliationReport({
  root,
  logicalRoot = null,
  criticalFiles = [],
  accountState = "unknown",
} = {}) {
  try {
    const canonical = canonicalRoot(root);
    const resolvePath = createPathResolver(canonical, logicalRoot ?? canonical);
    const domains = {
      threads: threadReport(canonical, resolvePath),
      meetings: meetingReport(canonical, resolvePath),
      automations: automationReport(canonical, resolvePath),
      settings: settingsReport(canonical),
      selectedChannel: selectedChannelReport(canonical),
      pptPro: pptReport(canonical),
      projections: projectionPathReport(canonical, resolvePath),
      account: accountReport(canonical, accountState),
      criticalFiles: criticalFileReport(criticalFiles),
    };
    const failures = reconciliationFailures(domains);
    return {
      schemaVersion: REPORT_SCHEMA,
      status: failures.length ? "blocked" : "ok",
      domains,
      ...(failures.length ? { failures } : {}),
    };
  } catch {
    return { schemaVersion: REPORT_SCHEMA, status: "blocked", error: "root-unavailable" };
  }
}

function reconciliationFailures(domains) {
  const failures = [];
  for (const [name, domain] of [
    ["threads", domains.threads],
    ["meetings", domains.meetings],
    ["automations", domains.automations],
    ["settings", domains.settings],
    ["pptPro", domains.pptPro],
  ]) {
    if (domain?.readable === false || typeof domain?.error === "string") failures.push(name);
  }
  for (const [name, domain] of Object.entries(domains.selectedChannel)) {
    if (domain?.readable === false || typeof domain?.error === "string") {
      failures.push(`selectedChannel.${name}`);
    }
  }
  if ((domains.threads?.invalidRolloutRecords ?? 0) > 0) failures.push("threads.rollouts");
  if ((domains.meetings?.files ?? []).some((file) => file.openable !== true)) {
    failures.push("meetings.files");
  }
  if ((domains.automations?.invalidDrafts ?? 0) > 0) failures.push("automations.drafts");
  if (domains.projections?.error) failures.push("projections");
  if (["invalid", "unreadable"].includes(domains.account?.sessionFile)) {
    failures.push("account.sessionFile");
  }
  if (Object.values(domains.account?.authorityFiles ?? {}).some((file) => file.error)) {
    failures.push("account.authorityFiles");
  }
  if (domains.account?.ownerRegistry?.readable === false
    || typeof domains.account?.ownerRegistry?.error === "string") {
    failures.push("account.ownerRegistry");
  }
  if (domains.criticalFiles.some((file) => file.openable !== true)) failures.push("criticalFiles");
  return failures;
}

function comparableDomain(report) {
  if (!report?.domains) return null;
  const domains = structuredClone(report.domains);
  const removeStorageVersions = (value) => {
    if (Array.isArray(value)) return value.map(removeStorageVersions);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== "schemaVersion")
      .map(([key, entry]) => [key, removeStorageVersions(entry)]));
  };
  return removeStorageVersions(domains);
}

export function compareCustomerReconciliationReports(before, after) {
  const left = comparableDomain(before);
  const right = comparableDomain(after);
  if (!left || !right) return { status: "blocked", compatible: false, mismatches: ["report-unavailable"] };
  const mismatches = [];
  const compare = (name, first, second) => {
    if (JSON.stringify(first) !== JSON.stringify(second)) mismatches.push(name);
  };
  for (const name of ["threads", "meetings", "automations", "settings", "selectedChannel", "pptPro", "projections"]) {
    compare(name, left[name], right[name]);
  }
  if (left.account.sessionFile === "present" && right.account.sessionFile !== "present") {
    mismatches.push("account.sessionFile");
  }
  if (left.account.state === "active" && !["active", "degraded"].includes(right.account.state)) {
    mismatches.push("account.state");
  }
  compare("account.authorityFiles", left.account.authorityFiles, right.account.authorityFiles);
  compare("account.ownerRegistry", left.account.ownerRegistry, right.account.ownerRegistry);
  compare("criticalFiles", left.criticalFiles, right.criticalFiles);
  return { status: "ok", compatible: mismatches.length === 0, mismatches };
}
