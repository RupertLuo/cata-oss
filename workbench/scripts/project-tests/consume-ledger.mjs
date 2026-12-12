#!/usr/bin/env node

import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

import { catalogDigest, loadCatalog } from "./catalog.mjs";
import { readSourceSnapshot } from "./cli.mjs";
import { normalizeSuiteResult } from "./result.mjs";
import { selectSuites } from "./selector.mjs";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const SAFE_HEAD = /^[a-f0-9]{40}$/u;
const SAFE_DIGEST = /^[a-f0-9]{64}$/u;
const TARGETS = new Set(["darwin-arm64", "win32-x64"]);
const TOP_LEVEL_KEYS = new Set([
  "schemaVersion", "profile", "snapshot", "catalog", "platform", "architecture", "features", "results",
]);

function safeCliErrorCode(error) {
  return error instanceof Error
    ? "project-source-ledger-invalid"
    : "project-source-ledger-invalid";
}

export const PROJECT_TEST_LEDGER_USAGE = `Usage:
  node scripts/project-tests/consume-ledger.mjs \
    --ledger <repository-relative-ledger.json> \
    --expected-head <40-char-commit> \
    --expected-platform <darwin|win32> \
    --expected-architecture <arm64|x64> \
    --attempt <positive-integer>`;

function exactKeys(value, keys, location) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${location} must be an object`);
  }
  const actual = Object.keys(value);
  if (actual.length !== keys.size || actual.some((key) => !keys.has(key))) {
    throw new Error(`${location} fields are invalid`);
  }
}

function canonicalRelativePath(value, location) {
  if (typeof value !== "string" || value.length === 0 || path.isAbsolute(value)
      || value.startsWith("./") || value.includes("\\")
      || value.split("/").some((segment) => segment.length === 0 || segment === "..")) {
    throw new Error(`${location} must be a canonical repository-relative path`);
  }
  return value;
}

function expectedTarget(options) {
  const target = `${options.expectedPlatform}-${options.expectedArchitecture}`;
  if (!TARGETS.has(target)) throw new Error("expected platform and architecture are unsupported");
  return target;
}

function expectedLogRef(suiteId, ledger, attempt) {
  const snapshotKey = ledger.snapshot.head.slice(0, 12);
  const catalogKey = `${ledger.catalog.revision}-${ledger.catalog.digest.slice(0, 12)}`;
  return `target/test-results/${snapshotKey}/${catalogKey}/${suiteId}-attempt-${attempt}.log`;
}

export function parseConsumerArgs(argv) {
  const normalized = argv[0] === "--" ? argv.slice(1) : argv;
  const result = { help: false };
  const options = new Map([
    ["--ledger", "ledgerPath"],
    ["--expected-head", "expectedHead"],
    ["--expected-platform", "expectedPlatform"],
    ["--expected-architecture", "expectedArchitecture"],
    ["--attempt", "attempt"],
  ]);
  for (let index = 0; index < normalized.length; index += 1) {
    const option = normalized[index];
    if (option === "--help" || option === "-h") {
      result.help = true;
      continue;
    }
    const key = options.get(option);
    if (!key) throw new Error(`unknown option ${option}`);
    if (result[key] !== undefined) throw new Error(`${option} may only be specified once`);
    const value = normalized[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${option} requires a value`);
    result[key] = value;
    index += 1;
  }
  if (result.help) return result;
  for (const key of options.values()) {
    if (result[key] === undefined) throw new Error(`missing required consumer option ${key}`);
  }
  result.ledgerPath = canonicalRelativePath(result.ledgerPath, "ledger path");
  if (!SAFE_HEAD.test(result.expectedHead)) throw new Error("expected head must be a 40-character commit");
  if (!/^[1-9][0-9]*$/u.test(result.attempt)) throw new Error("attempt must be a positive integer");
  result.attempt = Number(result.attempt);
  expectedTarget(result);
  return result;
}

function assertLedgerEnvelope(ledger, catalog, options, currentSnapshot) {
  exactKeys(ledger, TOP_LEVEL_KEYS, "ledger");
  if (ledger.schemaVersion !== 1 || ledger.profile !== "source-complete") {
    throw new Error("ledger schema or profile is invalid");
  }
  exactKeys(ledger.snapshot, new Set(["head", "dirty", "fingerprint"]), "ledger.snapshot");
  if (ledger.snapshot.head !== options.expectedHead || ledger.snapshot.dirty !== false
      || !SAFE_DIGEST.test(ledger.snapshot.fingerprint)) {
    throw new Error("ledger snapshot is invalid");
  }
  if (!isDeepStrictEqual(currentSnapshot, ledger.snapshot)) {
    throw new Error("current source snapshot does not match ledger");
  }
  exactKeys(ledger.catalog, new Set(["revision", "digest"]), "ledger.catalog");
  if (ledger.catalog.revision !== catalog.revision || ledger.catalog.digest !== catalogDigest(catalog)) {
    throw new Error("ledger catalog does not match current catalog");
  }
  if (ledger.platform !== options.expectedPlatform
      || ledger.architecture !== options.expectedArchitecture
      || !isDeepStrictEqual(ledger.features, ["default"])) {
    throw new Error("ledger execution target is invalid");
  }
  expectedTarget(options);
  if (!Array.isArray(ledger.results)) throw new Error("ledger results must be an array");
}

export async function consumeProjectTestLedger({
  ledger,
  catalog,
  options,
  currentSnapshot,
  readLog,
}) {
  assertLedgerEnvelope(ledger, catalog, options, currentSnapshot);
  const plan = selectSuites(catalog, { profile: "source-complete" });
  const expectedIds = plan.suites.map(({ id }) => id);
  if (!isDeepStrictEqual(ledger.results.map((result) => result?.suiteId), expectedIds)) {
    throw new Error("ledger required suite set or order is invalid");
  }

  for (let index = 0; index < plan.suites.length; index += 1) {
    const planned = plan.suites[index];
    const suite = catalog.suitesById.get(planned.id);
    const recorded = ledger.results[index];
    if (!isDeepStrictEqual(recorded.invocation, planned.command)
        || recorded.attempt !== options.attempt
        || recorded.logRef !== expectedLogRef(planned.id, ledger, options.attempt)) {
      throw new Error(`ledger result metadata is invalid for ${planned.id}`);
    }
    const output = await readLog(recorded.logRef);
    const recomputed = normalizeSuiteResult({
      suite,
      context: {
        snapshot: ledger.snapshot,
        catalog: ledger.catalog,
        platform: ledger.platform,
        architecture: ledger.architecture,
        features: ledger.features,
      },
      invocation: planned.command,
      attempt: options.attempt,
      execution: {
        exitCode: recorded.rawExecution?.exitCode,
        signal: recorded.rawExecution?.signal,
        timedOut: recorded.rawExecution?.timedOut,
        durationMs: recorded.durationMs,
        stdout: output,
        stderr: "",
        logRef: recorded.logRef,
      },
    });
    if (!isDeepStrictEqual(recomputed, recorded)
        || recomputed.classification.status !== "passed") {
      throw new Error(`ledger result is not a reproducible pass for ${planned.id}`);
    }
  }

  return Object.freeze({
    schemaVersion: 1,
    status: "passed",
    head: ledger.snapshot.head,
    target: expectedTarget(options),
    requiredSuites: expectedIds.length,
    attempt: options.attempt,
  });
}

async function readRepositoryFile(root, relativePath) {
  const safePath = canonicalRelativePath(relativePath, "evidence path");
  const absoluteRoot = await realpath(root);
  const absolutePath = path.resolve(absoluteRoot, safePath);
  const metadata = await lstat(absolutePath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("evidence must be a regular file");
  const resolved = await realpath(absolutePath);
  const relative = path.relative(absoluteRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("evidence escaped repository");
  return readFile(resolved, "utf8");
}

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const output = dependencies.output ?? process.stdout;
  const errorOutput = dependencies.errorOutput ?? process.stderr;
  try {
    const options = parseConsumerArgs(argv);
    if (options.help) {
      output.write(`${PROJECT_TEST_LEDGER_USAGE}\n`);
      return 0;
    }
    const root = dependencies.repositoryRoot ?? repositoryRoot;
    if ((dependencies.runtimePlatform ?? process.platform) !== options.expectedPlatform
        || (dependencies.runtimeArchitecture ?? process.arch) !== options.expectedArchitecture) {
      throw new Error("consumer runtime target does not match expected target");
    }
    const catalog = await (dependencies.loadCatalog ?? loadCatalog)();
    const ledger = JSON.parse(await (dependencies.readLedger
      ? dependencies.readLedger(options.ledgerPath)
      : readRepositoryFile(root, options.ledgerPath)));
    const currentSnapshot = await (dependencies.readSourceSnapshot ?? readSourceSnapshot)(root);
    const result = await consumeProjectTestLedger({
      ledger,
      catalog,
      options,
      currentSnapshot,
      readLog: dependencies.readLog ?? ((relativePath) => readRepositoryFile(root, relativePath)),
    });
    output.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    errorOutput.write(`project source ledger error: ${safeCliErrorCode(error)}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
