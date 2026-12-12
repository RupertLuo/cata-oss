// Boundary: pure self-service diagnostic guidance plus explicit local export publication.

import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  constants,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
} from "node:fs/promises";
import path from "node:path";

import {
  canonicalDiagnosticsJson,
  DIAGNOSTICS_BUNDLE_SCHEMA_VERSION,
  DIAGNOSTICS_MODULE_STATES,
  escapeUntrustedDiagnosticMarkdown,
  LOCAL_DIAGNOSTICS_HISTORY_MODULE,
  LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION,
  projectSupportErrorRecord,
  validateDiagnosticsCollectionManifest,
  validateLocalDiagnosticsHistory,
} from "./observability-contract.mjs";
import { validateDiagnosticRecordInput } from "./error-log.mjs";
import { validateObservabilityEventInput } from "./observability-store.mjs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export const DIAGNOSTICS_KNOWLEDGE_SCHEMA_VERSION = 1;
export const DIAGNOSTICS_ADVICE_FIELDS = Object.freeze([
  "adviceId",
  "applicableCodes",
  "riskLevel",
  "preconditions",
  "prohibitedTargets",
  "stopConditions",
  "userVisibleImpact",
  "manualSteps",
  "verification",
  "protectsCommittedData",
]);
export const DIAGNOSTICS_EXPORT_SOURCE_ALLOWLIST = Object.freeze([
  "analysis.json",
  "collection-manifest.json",
  "observability-bundle-v2.json",
  "summary.md",
]);
export const LOCAL_DIAGNOSTICS_EXPORT_SOURCE_ALLOWLIST = Object.freeze([
  ...DIAGNOSTICS_EXPORT_SOURCE_ALLOWLIST,
  "local-diagnostics-history-v1.json",
]);

const KNOWLEDGE_URL = new URL("./fixtures/diagnostics-knowledge-v1.json", import.meta.url);
const ADVICE_FIELD_SET = new Set(DIAGNOSTICS_ADVICE_FIELDS);
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const LEGACY_ANALYZER_BUILD_KEYS = new Set(["name", "ruleset", "version"]);
const ANALYZER_BUILD_V2_KEYS = new Set([
  "buildCommit", "name", "protocolVersion", "ruleset", "version",
]);
const MAX_EXPORT_FILE_BYTES = 16 * 1024 * 1024;
const INCOMPLETE_MARKER = ".catalyst-publication.incomplete";
const COMPLETE_MARKER = ".catalyst-publication.complete";
const WINDOWS_ACL_TIMEOUT_MS = 10_000;
const WINDOWS_ACL_OUTPUT_MAX_BYTES = 8 * 1024;
const WINDOWS_ACL_SUCCESS = "catalyst-owner-only-acl-v1";
const WINDOWS_OWNER_ONLY_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = [IO.Path]::GetFullPath($env:CATALYST_DIAGNOSTICS_ACL_PATH)
if (-not (Test-Path -LiteralPath $root -PathType Container)) { throw 'Diagnostics directory is missing.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$items = @((Get-Item -LiteralPath $root -Force)) + @(Get-ChildItem -LiteralPath $root -Force)
foreach ($item in $items) {
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse points are not allowed.' }
  if ($item.FullName -ne $root -and $item.PSIsContainer) { throw 'Nested directories are not allowed.' }
  if ($item.PSIsContainer) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
  } else {
    $acl = [Security.AccessControl.FileSecurity]::new()
    $inheritance = [Security.AccessControl.InheritanceFlags]::None
  }
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $sid,
    [Security.AccessControl.FileSystemRights]::FullControl,
    $inheritance,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow
  )
  $acl.AddAccessRule($rule)
  Set-Acl -LiteralPath $item.FullName -AclObject $acl

  $verified = Get-Acl -LiteralPath $item.FullName
  $rules = @($verified.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $expectedInheritance = if ($item.PSIsContainer) { $inheritance } else { [Security.AccessControl.InheritanceFlags]::None }
  if (-not $verified.AreAccessRulesProtected -or
      $verified.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or
      $rules.Count -ne 1 -or
      $rules[0].IdentityReference.Value -ne $sid.Value -or
      $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
      $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
      $rules[0].InheritanceFlags -ne $expectedInheritance -or
      $rules[0].PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None -or
      $rules[0].IsInherited) { throw 'Owner-only ACL verification failed.' }
}
[Console]::Out.Write('${WINDOWS_ACL_SUCCESS}')
`;
const UNSAFE_ADVICE = [
  ["deletion", /\b(delete|erase|remove|purge|truncate|unlink|wipe)\b/iu],
  ["database edit", /(?:\b(edit|modify|repair|replace|vacuum|write)\b.{0,48}\b(database|db|sqlite)\b|\b(database|db|sqlite)\b.{0,48}\b(edit|modify|repair|replace|vacuum|write)\b)/iu],
  ["credential handling", /\b(api[ -]?key|credential|password|passphrase|private[ -]?key|secret|token)\b/iu],
  ["security bypass", /\b(bypass|disable security|skip verification|turn off protection)\b/iu],
  ["downgrade", /\b(downgrade|roll back version|install older)\b/iu],
  ["URL", /(?:https?|file|ftp):\/\/|\bwww\./iu],
  ["command", /```|`[^`]+`|(?:^|\n)\s*[$>]\s|\b(?:bash|cmd|curl|del|powershell|rm|sh|sqlite3|sudo|wget)\b(?:\s|$)|\b(?:execute|paste|run|type)\s+(?:a|the|this)?\s*command\b/iu],
];

function plainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value, expected) {
  const keys = Object.keys(value);
  return keys.length === expected.size && keys.every((key) => expected.has(key));
}

function nonEmptyStrings(value) {
  return Array.isArray(value)
    && value.length > 0
    && value.every((item) => typeof item === "string" && item.trim() === item && item.length > 0);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function boundedBytes(value, label) {
  const bytes = Buffer.isBuffer(value)
    ? value
    : value instanceof Uint8Array
      ? Buffer.from(value)
      : typeof value === "string"
        ? Buffer.from(value, "utf8")
        : null;
  if (bytes === null || bytes.length === 0 || bytes.length > MAX_EXPORT_FILE_BYTES) {
    throw new TypeError(`${label} must be non-empty bounded bytes.`);
  }
  return bytes;
}

export function lintDiagnosticsAdvice(advice) {
  const errors = [];
  if (!plainRecord(advice) || !exactKeys(advice, ADVICE_FIELD_SET)) {
    return ["Advice must contain exactly the required schema fields."];
  }
  if (!SAFE_ID.test(advice.adviceId ?? "")) errors.push("adviceId is invalid.");
  if (!nonEmptyStrings(advice.applicableCodes)
    || advice.applicableCodes.some((code) => !SAFE_ID.test(code))
    || new Set(advice.applicableCodes).size !== advice.applicableCodes.length) {
    errors.push("applicableCodes must contain unique safe codes.");
  }
  if (!["low", "medium", "high"].includes(advice.riskLevel)) errors.push("riskLevel is invalid.");
  for (const field of [
    "preconditions", "prohibitedTargets", "stopConditions", "manualSteps", "verification",
  ]) {
    if (!nonEmptyStrings(advice[field])) errors.push(`${field} must contain non-empty strings.`);
  }
  if (typeof advice.userVisibleImpact !== "string" || advice.userVisibleImpact.trim().length === 0) {
    errors.push("userVisibleImpact must be a non-empty string.");
  }
  if (advice.protectsCommittedData !== true) errors.push("protectsCommittedData must be true.");

  const text = Object.values(advice).flat(Infinity).filter((value) => typeof value === "string").join("\n");
  for (const [label, pattern] of UNSAFE_ADVICE) {
    if (pattern.test(text)) errors.push(`Advice contains prohibited ${label} content.`);
  }
  return errors;
}

export async function loadDiagnosticsKnowledge() {
  const source = JSON.parse(await readFile(KNOWLEDGE_URL, "utf8"));
  if (!plainRecord(source)
    || source.knowledgeSchemaVersion !== DIAGNOSTICS_KNOWLEDGE_SCHEMA_VERSION
    || typeof source.version !== "string"
    || !nonEmptyStrings(source.canonicalContent?.principles)
    || !nonEmptyStrings(source.canonicalContent?.humanInstructions)
    || !Array.isArray(source.advice)
    || source.advice.length === 0) {
    throw new Error("Diagnostics knowledge source is invalid.");
  }
  const lint = source.advice.flatMap((advice) => lintDiagnosticsAdvice(advice));
  if (lint.length > 0) throw new Error(`Diagnostics knowledge source is unsafe: ${lint.join(" ")}`);
  const canonicalBytes = canonicalDiagnosticsJson(source);
  return Object.freeze({ source, canonicalBytes, digest: sha256(canonicalBytes) });
}

function markdownMetadata(source, digest) {
  return [
    `Knowledge version: ${source.version}`,
    `Canonical content SHA-256: ${digest}`,
  ];
}

export function deriveDiagnosticsKnowledgeArtifacts(knowledge) {
  const { source, canonicalBytes, digest } = knowledge ?? {};
  if (!plainRecord(source) || typeof canonicalBytes !== "string" || !SHA256.test(digest ?? "")
    || sha256(canonicalBytes) !== digest) {
    throw new TypeError("Validated diagnostics knowledge is required.");
  }
  const metadata = markdownMetadata(source, digest);
  const principles = source.canonicalContent.principles.map((item) => `- ${item}`);
  const instructions = source.canonicalContent.humanInstructions.map((item) => `1. ${item}`);
  const skill = [
    "---",
    `name: ${source.knowledgeId}`,
    `description: ${source.canonicalContent.skillDescription}`,
    "---",
    "",
    "# Cata Diagnostics Self-Service",
    "",
    ...metadata,
    "",
    ...principles,
    "",
    ...instructions,
    "",
  ].join("\n");
  const prompt = [
    "# Diagnostics Prompt",
    "",
    ...metadata,
    "",
    source.canonicalContent.prompt,
    "",
    ...principles,
    "",
  ].join("\n");
  const human = [
    "# Diagnostics Instructions",
    "",
    ...metadata,
    "",
    ...instructions,
    "",
    ...principles,
    "",
  ].join("\n");
  const catalog = canonicalDiagnosticsJson({
    advice: source.advice,
    canonicalContentDigest: digest,
    knowledgeId: source.knowledgeId,
    knowledgeSchemaVersion: source.knowledgeSchemaVersion,
    ruleset: source.ruleset,
    version: source.version,
  });
  return Object.freeze({
    "SKILL.md": skill,
    "prompt.md": prompt,
    "diagnostics-catalog.json": catalog,
    "human-instructions.md": human,
  });
}

function analysisIdentity(analysis) {
  if (!plainRecord(analysis)
    || ![1, 2].includes(analysis.analysisSchemaVersion)
    || typeof analysis.requestedProfile !== "string"
    || !plainRecord(analysis.analyzerBuild)
    || !Array.isArray(analysis.moduleInventory)
    || analysis.moduleInventory.length === 0
    || !Array.isArray(analysis.findings)
    || !["complete", "partial", "insufficient"].includes(analysis.completeness)) {
    throw new TypeError("Diagnostic analysis is invalid.");
  }
  const legacy = analysis.analysisSchemaVersion === 1;
  const expectedBuildKeys = legacy ? LEGACY_ANALYZER_BUILD_KEYS : ANALYZER_BUILD_V2_KEYS;
  if (!exactKeys(analysis.analyzerBuild, expectedBuildKeys)
    || analysis.analyzerBuild.name !== "catalyst-diagnostics-analyzer"
    || analysis.analyzerBuild.version !== 1
    || typeof analysis.analyzerBuild.ruleset !== "string"
    || !SAFE_VERSION.test(analysis.analyzerBuild.ruleset)
    || !Array.isArray(analysis.sourceRevisionExamined)
    || analysis.sourceRevisionExamined.length !== 0
    || analysis.inferenceMode !== (legacy ? "unresolved" : "artifact_only")
    || (!legacy && analysis.analyzerBuild.buildCommit !== null
      && (typeof analysis.analyzerBuild.buildCommit !== "string"
        || !COMMIT.test(analysis.analyzerBuild.buildCommit)))
    || (!legacy && analysis.analyzerBuild.protocolVersion !== null
      && (typeof analysis.analyzerBuild.protocolVersion !== "string"
        || !SAFE_VERSION.test(analysis.analyzerBuild.protocolVersion)))) {
    throw new TypeError("Diagnostic analysis provenance is invalid.");
  }
  const modules = analysis.moduleInventory.map(({ moduleId, schemaVersion, status }) => ({
    moduleId, schemaVersion, status,
  }));
  if (modules.some(({ moduleId, schemaVersion, status }) => !SAFE_ID.test(moduleId ?? "")
    || !DIAGNOSTICS_MODULE_STATES.includes(status)
    || (status === "present"
      ? !Number.isSafeInteger(schemaVersion) || schemaVersion <= 0
      : schemaVersion !== null))
    || new Set(modules.map(({ moduleId }) => moduleId)).size !== modules.length) {
    throw new TypeError("Diagnostic analysis module inventory is invalid.");
  }
  modules.sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  const findings = analysis.findings.map((finding) => {
    if (!plainRecord(finding)
      || !SAFE_ID.test(finding.findingId ?? "")
      || typeof finding.severity !== "string"
      || typeof finding.summary !== "string") {
      throw new TypeError("Diagnostic analysis finding is invalid.");
    }
    return { findingId: finding.findingId, severity: finding.severity, summary: finding.summary };
  });
  if (new Set(findings.map(({ findingId }) => findingId)).size !== findings.length) {
    throw new TypeError("Diagnostic analysis findings must be unique.");
  }
  return {
    profile: analysis.requestedProfile,
    schemaVersion: analysis.analysisSchemaVersion,
    ruleset: analysis.analyzerBuild.ruleset,
    modules,
    findings,
  };
}

export function compareDiagnosticsAnalyses(before, after) {
  const left = analysisIdentity(before);
  const right = analysisIdentity(after);
  const compatible = left.profile === right.profile
    && left.schemaVersion === right.schemaVersion
    && left.ruleset === right.ruleset
    && canonicalDiagnosticsJson(left.modules.map(({ moduleId, schemaVersion }) => ({
      moduleId, schemaVersion,
    }))) === canonicalDiagnosticsJson(right.modules.map(({ moduleId, schemaVersion }) => ({
      moduleId, schemaVersion,
    })));
  const completeEvidence = after.completeness === "complete"
    && after.moduleInventory.every(({ status }) => status === "present");
  const afterIds = new Set(right.findings.map(({ findingId }) => findingId));
  const resolvedFindings = compatible && completeEvidence
    ? left.findings.filter(({ findingId }) => !afterIds.has(findingId))
      .sort((a, b) => a.findingId.localeCompare(b.findingId))
    : [];
  return {
    comparisonSchemaVersion: 1,
    compatible,
    completeEvidence,
    resolved: resolvedFindings.length > 0,
    resolvedFindings,
    remainingFindingIds: right.findings.map(({ findingId }) => findingId).sort(),
  };
}

export function createDiagnosticsEscalation({ analysis, comparison = null, agentNotes = [] } = {}) {
  const identity = analysisIdentity(analysis);
  if (comparison !== null && (!plainRecord(comparison)
    || comparison.comparisonSchemaVersion !== 1
    || typeof comparison.resolved !== "boolean")) {
    throw new TypeError("Diagnostic comparison is invalid.");
  }
  if (!Array.isArray(agentNotes)
    || agentNotes.some((note) => typeof note !== "string" || note.length > 2_000)) {
    throw new TypeError("Agent notes are invalid.");
  }
  const escalation = {
    escalationSchemaVersion: 1,
    profile: identity.profile,
    analysisSchemaVersion: identity.schemaVersion,
    ruleset: identity.ruleset,
    completeness: analysis.completeness,
    findings: [...identity.findings].sort((a, b) => a.findingId.localeCompare(b.findingId)),
    comparison,
  };
  const findingLines = escalation.findings.length === 0
    ? ["- None"]
    : escalation.findings.map(({ findingId, severity, summary }) => (
      `- **${escapeUntrustedDiagnosticMarkdown(severity)}** \`${escapeUntrustedDiagnosticMarkdown(findingId)}\`: ${escapeUntrustedDiagnosticMarkdown(summary)}`
    ));
  const markdown = [
    "# Cata Diagnostics Escalation",
    "",
    `- Completeness: ${escapeUntrustedDiagnosticMarkdown(analysis.completeness)}`,
    `- Profile: ${escapeUntrustedDiagnosticMarkdown(identity.profile)}`,
    `- Ruleset: ${escapeUntrustedDiagnosticMarkdown(identity.ruleset)}`,
    "",
    "## Findings",
    ...findingLines,
    "",
  ].join("\n");
  const notes = {
    notesSchemaVersion: 1,
    authority: "non-authoritative",
    notes: [...agentNotes],
  };
  return Object.freeze({
    escalationJson: canonicalDiagnosticsJson(escalation),
    escalationMarkdown: markdown,
    agentNotesJson: canonicalDiagnosticsJson(notes),
  });
}

function parseSuppliedJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new TypeError(`${label} must contain valid JSON.`);
  }
}

export function applyWindowsOwnerOnlyAcl(directory, {
  platform = process.platform,
  systemRoot = process.env.SystemRoot,
  spawnProcess = spawn,
  timeoutMs = WINDOWS_ACL_TIMEOUT_MS,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  if (platform !== "win32"
    || typeof directory !== "string"
    || !path.win32.isAbsolute(directory)
    || typeof systemRoot !== "string"
    || !path.win32.isAbsolute(systemRoot)
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs <= 0) {
    return Promise.reject(new TypeError("Windows diagnostics ACL dependencies are invalid."));
  }
  const powershell = path.win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timer = null;
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    const terminate = () => {
      try {
        child?.kill?.();
      } catch (error) {
        // Completion remains failed even when the helper cannot be terminated.
        // error-policy: best-effort kill recording cannot replace the authoritative ACL failure
        recordElectronBestEffortFailure("diagnostics.windows-acl.kill", error);
      }
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeoutImpl(timer);
      if (error) reject(error);
      else resolve();
    };
    const append = (current, chunk) => {
      const next = Buffer.concat([current, Buffer.from(chunk)]);
      if (next.length > WINDOWS_ACL_OUTPUT_MAX_BYTES) {
        terminate();
        finish(new Error("Windows diagnostics ACL helper returned oversized output."));
      }
      return next;
    };
    timer = setTimeoutImpl(() => {
      terminate();
      finish(new Error("Windows diagnostics ACL helper timed out."));
    }, timeoutMs);
    timer?.unref?.();
    try {
      const environment = { ...process.env, CATALYST_DIAGNOSTICS_ACL_PATH: directory };
      for (const name of Object.keys(environment)) {
        if (name.toLowerCase() === "psmodulepath") delete environment[name];
      }
      child = spawnProcess(powershell, [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        WINDOWS_OWNER_ONLY_ACL_SCRIPT,
      ], {
        env: environment,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (cause) {
      // error-policy: best-effort helper-start diagnostics accompany the caller-visible rejection
      recordElectronBestEffortFailure("diagnostics.acl-helper.start", cause);
      finish(new Error("Windows diagnostics ACL helper could not start.", { cause }));
      return;
    }
    if (!child || typeof child.once !== "function" || !child.stdout || !child.stderr) {
      finish(new Error("Windows diagnostics ACL helper did not return a child process."));
      return;
    }
    child.stdout.on("data", (chunk) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = append(stderr, chunk); });
    child.once("error", (cause) => {
      finish(new Error("Windows diagnostics ACL helper failed.", { cause }));
    });
    child.once("close", (code, signal) => {
      if (code !== 0 || signal !== null
        || stdout.toString("utf8") !== WINDOWS_ACL_SUCCESS
        || stderr.length !== 0) {
        finish(new Error("Windows diagnostics ACL verification failed."));
        return;
      }
      finish();
    });
  });
}

function validateProjectedErrorRecord(record) {
  try {
    if (!plainRecord(record)
      || canonicalDiagnosticsJson(projectSupportErrorRecord(record)) !== canonicalDiagnosticsJson(record)
      || typeof record.timestamp !== "string"
      || new Date(record.timestamp).toISOString() !== record.timestamp) return false;
    const input = { ...record };
    delete input.timestamp;
    validateDiagnosticRecordInput(input);
    return true;
  } catch {
    return false;
  }
}

async function reserveExclusiveFile(file) {
  const handle = await open(
    file,
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    const opened = await handle.stat();
    const linked = await lstat(file);
    if (!opened.isFile() || opened.nlink !== 1 || opened.size !== 0
      || !linked.isFile() || linked.isSymbolicLink() || linked.nlink !== 1
      || !sameIdentity(linked, opened)) {
      throw new Error("Diagnostics publication file changed while it was reserved.");
    }
    return { file, handle, identity: { dev: opened.dev, ino: opened.ino }, expected: null };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function writeReservedFile(reserved, bytes) {
  const expectedBytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  reserved.expected = {
    bytes: Buffer.from(expectedBytes),
    length: expectedBytes.length,
    sha256: sha256(expectedBytes),
  };
  await reserved.handle.writeFile(expectedBytes);
  await reserved.handle.sync();
  await reserved.handle.chmod(0o600);
  await verifyReservedFile(
    reserved,
    "Diagnostics export changed during publication.",
    { checkPath: false },
  );
}

async function verifyReservedFile(reserved, message, { checkPath = true } = {}) {
  if (reserved.expected === null) throw new Error(message);
  const { bytes: expectedBytes, length, sha256: expectedDigest } = reserved.expected;
  let openedBefore;
  let linked;
  try {
    [openedBefore, linked] = await Promise.all([
      reserved.handle.stat(),
      checkPath ? lstat(reserved.file) : Promise.resolve(null),
    ]);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  if (!openedBefore.isFile() || openedBefore.nlink !== 1 || openedBefore.size !== length
    || !sameIdentity(openedBefore, reserved.identity)
    || (checkPath && (!linked.isFile() || linked.isSymbolicLink() || linked.nlink !== 1
      || linked.size !== length || !sameIdentity(linked, reserved.identity)))) {
    throw new Error(message);
  }
  const actualBytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await reserved.handle.read(
      actualBytes,
      offset,
      length - offset,
      offset,
    );
    if (bytesRead === 0) throw new Error(message);
    offset += bytesRead;
  }
  const extra = Buffer.allocUnsafe(1);
  if ((await reserved.handle.read(extra, 0, 1, length)).bytesRead !== 0) throw new Error(message);
  let openedAfter;
  let linkedAfter;
  try {
    [openedAfter, linkedAfter] = await Promise.all([
      reserved.handle.stat(),
      checkPath ? lstat(reserved.file) : Promise.resolve(null),
    ]);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  if (!openedAfter.isFile() || openedAfter.nlink !== 1 || openedAfter.size !== length
    || !sameIdentity(openedAfter, reserved.identity)
    || (checkPath && (!linkedAfter.isFile() || linkedAfter.isSymbolicLink()
      || linkedAfter.nlink !== 1 || linkedAfter.size !== length
      || !sameIdentity(linkedAfter, reserved.identity)))
    || !actualBytes.equals(expectedBytes) || sha256(actualBytes) !== expectedDigest) {
    throw new Error(message);
  }
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function bindDirectory(candidate, label) {
  const requested = path.resolve(candidate);
  const canonical = await realpath(requested);
  const handle = await open(
    canonical,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = await handle.stat();
    const named = await lstat(canonical);
    if (!opened.isDirectory() || !named.isDirectory() || named.isSymbolicLink()
      || !sameIdentity(opened, named)) {
      throw new Error(`${label} must be a stable plain directory.`);
    }
    return {
      canonical,
      handle,
      identity: { dev: opened.dev, ino: opened.ino },
      requested,
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function assertBoundDirectory(bound, label, { checkRequested = true } = {}) {
  const [opened, named, requestedCanonical] = await Promise.all([
    bound.handle.stat(),
    lstat(bound.canonical),
    checkRequested ? realpath(bound.requested) : Promise.resolve(bound.canonical),
  ]);
  if (!opened.isDirectory() || !named.isDirectory() || named.isSymbolicLink()
    || requestedCanonical !== bound.canonical
    || !sameIdentity(opened, bound.identity) || !sameIdentity(named, bound.identity)) {
    throw new Error(`${label} changed during publication.`);
  }
}

async function assertOwnedDirectory(candidate, identity, label) {
  const current = await lstat(candidate);
  if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, identity)) {
    throw new Error(`${label} changed during publication.`);
  }
}

async function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const handle = await open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function publishDiagnosticsProjection({
  outputPath,
  bundleBytes: suppliedBundle,
  localHistoryBytes: suppliedLocalHistory = null,
  analysisBytes: suppliedAnalysis,
  collectionManifestBytes: suppliedCollectionManifest,
  summaryBytes: suppliedSummary,
  sourceAllowlist = null,
  beforeWrite = null,
  beforeCompletion = null,
} = {}, { localHistory = false, protectLocalPublication = null } = {}) {
  if (typeof outputPath !== "string" || !path.isAbsolute(outputPath)) {
    throw new TypeError("Diagnostics export path must be absolute.");
  }
  const expectedAllowlist = localHistory
    ? LOCAL_DIAGNOSTICS_EXPORT_SOURCE_ALLOWLIST
    : DIAGNOSTICS_EXPORT_SOURCE_ALLOWLIST;
  sourceAllowlist ??= expectedAllowlist;
  if (!Array.isArray(sourceAllowlist)
    || sourceAllowlist.length !== expectedAllowlist.length
    || !expectedAllowlist.every((name) => sourceAllowlist.includes(name))) {
    throw new TypeError("Diagnostics export source allowlist is invalid.");
  }
  if ((beforeWrite !== null && typeof beforeWrite !== "function")
    || (beforeCompletion !== null && typeof beforeCompletion !== "function")) {
    throw new TypeError("Diagnostics export publication hook is invalid.");
  }
  const bundleBytes = boundedBytes(suppliedBundle, "Diagnostic bundle");
  const localHistoryBytes = localHistory
    ? boundedBytes(suppliedLocalHistory, "Local diagnostic history")
    : null;
  const analysisBytes = boundedBytes(suppliedAnalysis, "Diagnostic analysis");
  const collectionManifestBytes = boundedBytes(
    suppliedCollectionManifest,
    "Diagnostic collection manifest",
  );
  const summaryBytes = boundedBytes(suppliedSummary, "Diagnostic summary");
  const bundle = parseSuppliedJson(bundleBytes, "Diagnostic bundle");
  const localHistoryDocument = localHistory
    ? parseSuppliedJson(localHistoryBytes, "Local diagnostic history")
    : null;
  const analysis = parseSuppliedJson(analysisBytes, "Diagnostic analysis");
  const collectionManifest = parseSuppliedJson(
    collectionManifestBytes,
    "Diagnostic collection manifest",
  );
  if (!plainRecord(bundle)
    || !plainRecord(bundle.manifest)
    || bundle.manifest.bundleSchemaVersion !== DIAGNOSTICS_BUNDLE_SCHEMA_VERSION
    || !Array.isArray(bundle.events)
    || !Array.isArray(bundle.errors)) {
    throw new TypeError("Diagnostic bundle validation evidence is invalid.");
  }
  if (localHistory && !validateLocalDiagnosticsHistory(localHistoryDocument, {
    validateError: validateProjectedErrorRecord,
    validateEvent: validateObservabilityEventInput,
  })) {
    throw new TypeError("Local diagnostic history is invalid.");
  }
  const identity = analysisIdentity(analysis);
  if (analysis.classification !== "valid" || analysis.completeness === "insufficient"
    || !identity.modules.some(({ moduleId, schemaVersion, status }) => (
      moduleId === "observability-bundle-v2"
      && schemaVersion === DIAGNOSTICS_BUNDLE_SCHEMA_VERSION
      && status === "present"
    ))) {
    throw new TypeError("Insufficient core diagnostic evidence cannot be published.");
  }
  if (!validateDiagnosticsCollectionManifest(collectionManifest)) {
    throw new TypeError("Diagnostic collection manifest is invalid.");
  }
  const bundleModule = collectionManifest.modules.find(({ moduleId }) => (
    moduleId === "observability-bundle-v2"
  ));
  if (bundleModule?.status !== "present"
    || bundleModule.bytes !== bundleBytes.length
    || bundleModule.sha256 !== sha256(bundleBytes)
    || bundleModule.loss !== (analysis.completeness === "complete" ? "none" : "reported")) {
    throw new TypeError("Diagnostic collection manifest does not match the bundle.");
  }
  const localHistoryModule = collectionManifest.modules.find(({ moduleId }) => (
    moduleId === LOCAL_DIAGNOSTICS_HISTORY_MODULE
  ));
  if (localHistory && (localHistoryModule?.status !== "present"
    || localHistoryModule.schemaVersion !== LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION
    || localHistoryModule.bytes !== localHistoryBytes.length
    || localHistoryModule.sha256 !== sha256(localHistoryBytes)
    || localHistoryModule.loss !== "unknown")) {
    throw new TypeError("Diagnostic collection manifest does not match local history.");
  }
  if (!localHistory && (suppliedLocalHistory !== null || localHistoryModule !== undefined)) {
    throw new TypeError("Support diagnostics cannot publish local history.");
  }

  const destination = path.resolve(outputPath);
  const parent = await bindDirectory(path.dirname(destination), "Diagnostics export parent");
  const publication = path.join(parent.canonical, path.basename(destination));
  let publicationIdentity = null;
  let publicationHandle = null;
  const reservedFiles = new Map();
  try {
    await assertBoundDirectory(parent, "Diagnostics export parent");
    try {
      await mkdir(publication, { mode: 0o700 });
    } catch (error) {
      if (error?.code === "EEXIST") throw new Error("Diagnostics export already exists.");
      throw error;
    }
    const reserved = await lstat(publication);
    if (!reserved.isDirectory() || reserved.isSymbolicLink()) {
      throw new Error("Diagnostics export reservation is unsafe.");
    }
    publicationIdentity = { dev: reserved.dev, ino: reserved.ino };
    publicationHandle = await open(
      publication,
      constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
    if (!sameIdentity(await publicationHandle.stat(), publicationIdentity)) {
      throw new Error("Diagnostics export reservation changed while it was opened.");
    }
    const publicationNonce = randomUUID();
    const knowledge = await loadDiagnosticsKnowledge();
    const artifacts = deriveDiagnosticsKnowledgeArtifacts(knowledge);
    const files = {
      "analysis.json": analysisBytes,
      "collection-manifest.json": collectionManifestBytes,
      "observability-bundle-v2.json": bundleBytes,
      "summary.md": summaryBytes,
      ...(localHistory ? { "local-diagnostics-history-v1.json": localHistoryBytes } : {}),
      ...artifacts,
      "export-manifest.json": canonicalDiagnosticsJson({
        exportSchemaVersion: 1,
        files: [...sourceAllowlist, ...Object.keys(artifacts)].sort(),
        knowledgeDigest: knowledge.digest,
        sourceDigests: {
          "analysis.json": sha256(analysisBytes),
          "collection-manifest.json": sha256(collectionManifestBytes),
          "observability-bundle-v2.json": sha256(bundleBytes),
          "summary.md": sha256(summaryBytes),
          ...(localHistory
            ? { "local-diagnostics-history-v1.json": sha256(localHistoryBytes) }
            : {}),
        },
      }),
    };
    for (const name of [INCOMPLETE_MARKER, COMPLETE_MARKER, ...Object.keys(files)]) {
      await assertBoundDirectory(parent, "Diagnostics export parent");
      await assertOwnedDirectory(publication, publicationIdentity, "Diagnostics export directory");
      reservedFiles.set(name, await reserveExclusiveFile(path.join(publication, name)));
    }
    await assertBoundDirectory(parent, "Diagnostics export parent");
    await assertOwnedDirectory(publication, publicationIdentity, "Diagnostics export directory");
    for (const [name, reservedFile] of reservedFiles) {
      const current = await lstat(path.join(publication, name));
      if (!current.isFile() || current.isSymbolicLink()
        || !sameIdentity(current, reservedFile.identity)) {
        throw new Error("Diagnostics export contents changed after reservation.");
      }
    }
    await beforeWrite?.({ outputPath: destination });
    await writeReservedFile(reservedFiles.get(INCOMPLETE_MARKER), publicationNonce);
    for (const [name, bytes] of Object.entries(files)) {
      await writeReservedFile(reservedFiles.get(name), bytes);
    }
    if (process.platform !== "win32") {
      await publicationHandle.chmod(0o700);
      await publicationHandle.sync();
    }
    await syncDirectory(parent.canonical);
    await beforeCompletion?.({ outputPath: destination });
    await assertBoundDirectory(parent, "Diagnostics export parent");
    await assertOwnedDirectory(publication, publicationIdentity, "Diagnostics export directory");
    for (const [name, reservedFile] of reservedFiles) {
      const current = await lstat(path.join(publication, name));
      if (!current.isFile() || current.isSymbolicLink()
        || !sameIdentity(current, reservedFile.identity)) {
        throw new Error("Diagnostics export contents changed before completion.");
      }
    }
    for (const [name, reservedFile] of reservedFiles) {
      if (name === COMPLETE_MARKER) continue;
      await verifyReservedFile(
        reservedFile,
        `Diagnostics export file ${name} changed before completion.`,
      );
    }
    if (protectLocalPublication !== null) {
      await protectLocalPublication(publication);
      await assertBoundDirectory(parent, "Diagnostics export parent");
      await assertOwnedDirectory(publication, publicationIdentity, "Diagnostics export directory");
      const actualNames = (await readdir(publication)).sort();
      const expectedNames = [...reservedFiles.keys()].sort();
      if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
        throw new Error("Diagnostics export contents changed during ACL protection.");
      }
      for (const [name, reservedFile] of reservedFiles) {
        const current = await lstat(path.join(publication, name));
        if (!current.isFile() || current.isSymbolicLink()
          || !sameIdentity(current, reservedFile.identity)) {
          throw new Error("Diagnostics export contents changed during ACL protection.");
        }
      }
    }
    await writeReservedFile(reservedFiles.get(COMPLETE_MARKER), publicationNonce);
    if (process.platform !== "win32") await publicationHandle.sync();
    await syncDirectory(parent.canonical);
    return Object.freeze({ outputPath: destination, knowledgeDigest: knowledge.digest });
  } finally {
    await Promise.allSettled([
      ...[...reservedFiles.values()].map(({ handle }) => handle.close()),
      publicationHandle?.close(),
      parent.handle.close(),
    ].filter(Boolean));
  }
}

export async function publishDiagnosticsExport(options = {}) {
  if (Object.hasOwn(options, "localHistoryBytes")) {
    throw new TypeError("Support diagnostics cannot publish local history.");
  }
  return publishDiagnosticsProjection(options);
}

export async function publishLocalDiagnosticsExport(options = {}, {
  platform = process.platform,
  protectWindowsAcl = applyWindowsOwnerOnlyAcl,
} = {}) {
  if (typeof protectWindowsAcl !== "function") {
    throw new TypeError("Local diagnostics ACL protector is invalid.");
  }
  return publishDiagnosticsProjection(options, {
    localHistory: true,
    protectLocalPublication: platform === "win32"
      ? (directory) => protectWindowsAcl(directory)
      : null,
  });
}

export const exportSelfServiceDiagnostics = publishDiagnosticsExport;
