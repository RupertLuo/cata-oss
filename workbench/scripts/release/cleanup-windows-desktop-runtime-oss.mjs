#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import OSS from "ali-oss";

import {
  DESKTOP_RUNTIME_LEGACY_OSS_PREFIX as DESKTOP_RUNTIME_OSS_PREFIX,
  DESKTOP_RUNTIME_OSS_REGION,
  DESKTOP_RUNTIME_PUBLIC_BASE_URL,
  redactDesktopRuntimeSecrets,
  validateDesktopRuntimeOssEnvironment,
} from "./desktop-runtime-oss.mjs";

const execFileAsync = promisify(execFile);
const SHA256 = "[0-9a-f]{64}";
const LEGACY_WINDOWS_COMPONENTS = "python|pandoc|officecli|node|powershell";
const LEGACY_WINDOWS_ARCHIVE = new RegExp(
  `^${DESKTOP_RUNTIME_OSS_PREFIX}/windows-x64/(${LEGACY_WINDOWS_COMPONENTS})/(${SHA256})/(${SHA256})\\.zip$`,
  "u",
);
const ACTIVE_WINDOWS_MODEL_ARCHIVE = new RegExp(
  `^${DESKTOP_RUNTIME_OSS_PREFIX}/windows-x64/funasr/(${SHA256})/(${SHA256})\\.zip$`,
  "u",
);
const LOCK_PATH = "runtime/desktop-runtime.lock.json";

function normalizeLastModified(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.length > 0) return value;
  throw new Error("OSS object lastModified is invalid");
}

function normalizeObject(value) {
  if (typeof value?.name !== "string" || value.name.length === 0
    || !Number.isSafeInteger(Number(value.size)) || Number(value.size) < 0
    || typeof value.etag !== "string" || value.etag.length === 0) {
    throw new Error("OSS object identity is invalid");
  }
  return {
    name: value.name,
    size: Number(value.size),
    etag: value.etag,
    lastModified: normalizeLastModified(value.lastModified),
  };
}

function compareByName(left, right) {
  return left.name.localeCompare(right.name, "en");
}

function isContentAddressedArchive(expression, name) {
  const match = expression.exec(name);
  if (!match) return false;
  return match.at(-1) === match.at(-2);
}

function semanticCleanupReport(report) {
  return {
    schemaVersion: report.schemaVersion,
    platform: report.platform,
    prefix: report.prefix,
    candidates: report.candidates,
    preserved: report.preserved,
  };
}

export function windowsDesktopRuntimeCleanupDigest(report) {
  return createHash("sha256")
    .update("catalyst-windows-desktop-runtime-cleanup-v1\0", "utf8")
    .update(JSON.stringify(semanticCleanupReport(report)), "utf8")
    .digest("hex");
}

export function createWindowsDesktopRuntimeCleanupAudit({
  objects,
  referencedKeys,
  generatedAt = new Date().toISOString(),
}) {
  if (!Array.isArray(objects) || !(referencedKeys instanceof Set)) {
    throw new Error("cleanup audit inputs are invalid");
  }
  const seen = new Set();
  const candidates = [];
  const preserved = [];
  for (const object of objects.map(normalizeObject).sort(compareByName)) {
    if (seen.has(object.name)) throw new Error(`duplicate OSS object in cleanup audit: ${object.name}`);
    seen.add(object.name);
    if (referencedKeys.has(object.name)) {
      preserved.push({ ...object, reason: "referenced-by-repository-history" });
    } else if (isContentAddressedArchive(ACTIVE_WINDOWS_MODEL_ARCHIVE, object.name)) {
      preserved.push({ ...object, reason: "active-model-component" });
    } else if (isContentAddressedArchive(LEGACY_WINDOWS_ARCHIVE, object.name)) {
      candidates.push({ ...object, reason: "unreachable-legacy-bundled-component" });
    } else {
      preserved.push({ ...object, reason: "outside-legacy-windows-archive-contract" });
    }
  }
  const report = {
    schemaVersion: 1,
    platform: "windows-x64",
    prefix: `${DESKTOP_RUNTIME_OSS_PREFIX}/`,
    generatedAt,
    candidates,
    preserved,
  };
  return { ...report, reportDigest: windowsDesktopRuntimeCleanupDigest(report) };
}

function sameIdentity(left, right) {
  return left.name === right.name && left.size === right.size
    && left.etag === right.etag && left.lastModified === right.lastModified;
}

export async function applyWindowsDesktopRuntimeCleanup({
  client,
  report,
  confirmDigest,
  expectedKeys,
  currentObjects,
  referencedKeys,
}) {
  if (!client || typeof client.delete !== "function") throw new Error("OSS client is required");
  if (confirmDigest !== report?.reportDigest
    || confirmDigest !== windowsDesktopRuntimeCleanupDigest(report)) {
    throw new Error("reviewed cleanup digest does not match the audit report");
  }
  const auditedKeys = report.candidates.map(({ name }) => name).sort();
  const confirmedKeys = Array.isArray(expectedKeys) ? [...expectedKeys].sort() : null;
  if (!confirmedKeys || JSON.stringify(confirmedKeys) !== JSON.stringify(auditedKeys)) {
    throw new Error("confirmed keys must equal the exact candidate list");
  }
  for (const key of auditedKeys) {
    if (referencedKeys.has(key)) {
      throw new Error(`cleanup candidate became newly referenced: ${key}`);
    }
  }
  const currentByName = new Map(currentObjects.map(normalizeObject).map((object) => [object.name, object]));
  for (const audited of report.candidates) {
    const current = currentByName.get(audited.name);
    if (!current || !sameIdentity(audited, current)) {
      throw new Error(`cleanup candidate remote identity changed: ${audited.name}`);
    }
  }
  const fresh = createWindowsDesktopRuntimeCleanupAudit({ objects: currentObjects, referencedKeys });
  if (fresh.reportDigest !== confirmDigest) {
    throw new Error("live OSS cleanup audit differs from the reviewed digest");
  }
  const deleted = [];
  for (const key of auditedKeys) {
    await client.delete(key);
    deleted.push(key);
  }
  return { deleted };
}

function collectObjectKeys(value, output) {
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, output);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const item of Object.values(value)) {
    if (typeof item === "string" && item.startsWith(`${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/`)) {
      output.add(item.slice(DESKTOP_RUNTIME_PUBLIC_BASE_URL.length + 1));
    } else {
      collectObjectKeys(item, output);
    }
  }
}

async function readJsonObjectKeys(document, source, output) {
  let value;
  try {
    value = JSON.parse(document);
  } catch (error) {
    throw new Error(`cannot parse historical desktop Runtime lock ${source}: ${error.message}`);
  }
  collectObjectKeys(value, output);
}

export async function collectReferencedDesktopRuntimeKeys({ repositoryRoot = process.cwd() } = {}) {
  const output = new Set();
  try {
    await readJsonObjectKeys(
      await readFile(path.join(repositoryRoot, LOCK_PATH), "utf8"),
      "working tree",
      output,
    );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const { stdout } = await execFileAsync(
    "git",
    ["rev-list", "--all", "--", LOCK_PATH],
    { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  for (const revision of stdout.split(/\r?\n/u).filter(Boolean)) {
    try {
      const historical = await execFileAsync(
        "git",
        ["show", `${revision}:${LOCK_PATH}`],
        { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      );
      await readJsonObjectKeys(historical.stdout, revision, output);
    } catch (error) {
      if (error?.code !== 128) throw error;
    }
  }
  return output;
}

async function listRuntimeObjects(client) {
  const objects = [];
  let marker;
  do {
    const result = await client.list({
      prefix: `${DESKTOP_RUNTIME_OSS_PREFIX}/`,
      marker,
      "max-keys": 1000,
    });
    objects.push(...(result.objects ?? []));
    marker = result.isTruncated ? result.nextMarker : undefined;
    if (result.isTruncated && !marker) throw new Error("OSS listing is truncated without a continuation marker");
  } while (marker);
  return objects;
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const mode = argument("--mode");
  const outputPath = argument("--output");
  if (!["audit", "apply"].includes(mode) || !outputPath) {
    throw new Error("usage: cleanup-windows-desktop-runtime-oss.mjs --mode audit|apply --output <report.json> [--confirm-digest <sha256> --expected-keys-json <json>]");
  }
  const config = validateDesktopRuntimeOssEnvironment(process.env);
  const client = new OSS({
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: DESKTOP_RUNTIME_OSS_REGION,
    secure: true,
    timeout: 60_000,
  });
  const [objects, referencedKeys] = await Promise.all([
    listRuntimeObjects(client),
    collectReferencedDesktopRuntimeKeys(),
  ]);
  const report = createWindowsDesktopRuntimeCleanupAudit({ objects, referencedKeys });
  let result = { mode: "audit", deleted: [] };
  if (mode === "apply") {
    const confirmDigest = argument("--confirm-digest");
    const expectedKeysJson = argument("--expected-keys-json");
    if (!confirmDigest || !expectedKeysJson) {
      throw new Error("apply mode requires --confirm-digest and --expected-keys-json");
    }
    result = {
      mode: "apply",
      ...await applyWindowsDesktopRuntimeCleanup({
        client,
        report,
        confirmDigest,
        expectedKeys: JSON.parse(expectedKeysJson),
        currentObjects: objects,
        referencedKeys,
      }),
    };
  }
  const document = { ...report, result };
  await writeFile(outputPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runCli().catch((error) => {
    process.stderr.write(`${redactDesktopRuntimeSecrets(error instanceof Error ? error.message : error)}\n`);
    process.exitCode = 1;
  });
}
