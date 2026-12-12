import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { catalogDigest, loadCatalog } from "./catalog.mjs";
import { runProjectTestPlan } from "./runner.mjs";
import { selectSuites } from "./selector.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

const VALUE_OPTIONS = new Map([
  ["--profile", "profile"],
  ["--suite", "suiteIds"],
  ["--test", "testPaths"],
  ["--changed", "changedFiles"],
  ["--module", "modules"],
  ["--attempt", "attempt"],
]);
const REPEATED_OPTIONS = new Set(["suiteIds", "testPaths", "changedFiles", "modules"]);

class ProjectTestCliError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function safeCliErrorCode(error) {
  return error instanceof ProjectTestCliError ? error.code : "project-source-test-failed";
}

export const PROJECT_TEST_USAGE = `Usage:
  pnpm test:project-source --profile quick --test <repository-relative-test>
  pnpm test:project-source --profile affected --changed <repository-relative-file>
  pnpm test:project-source --profile module --module <catalog-module>
  pnpm test:project-source --profile source-complete

Planning is the default. Add --execute to run a focused plan. A source-complete or conservatively
expanded plan also requires --allow-source-complete after current user approval.`;

function optionValue(argv, index, option) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

export function parseCliArgs(argv) {
  const normalizedArgv = argv[0] === "--" ? argv.slice(1) : argv;
  const parsed = {
    profile: undefined,
    suiteIds: [],
    testPaths: [],
    changedFiles: [],
    modules: [],
    attempt: null,
    execute: false,
    allowSourceComplete: false,
    help: false,
  };
  for (let index = 0; index < normalizedArgv.length; index += 1) {
    const option = normalizedArgv[index];
    if (option === "--execute") {
      parsed.execute = true;
      continue;
    }
    if (option === "--allow-source-complete") {
      parsed.allowSourceComplete = true;
      continue;
    }
    if (option === "--help" || option === "-h") {
      parsed.help = true;
      continue;
    }
    const property = VALUE_OPTIONS.get(option);
    if (!property) throw new Error(`unknown option ${option}`);
    const value = optionValue(normalizedArgv, index, option);
    index += 1;
    if (REPEATED_OPTIONS.has(property)) parsed[property].push(value);
    else if (property === "attempt") {
      if (!/^[1-9][0-9]*$/u.test(value)) throw new Error("--attempt must be a positive integer");
      parsed.attempt = Number(value);
    } else if (parsed[property] !== undefined) {
      throw new Error(`${option} may only be specified once`);
    } else {
      parsed[property] = value;
    }
  }
  if (!parsed.help && !parsed.profile) throw new Error("--profile is required");
  if (!parsed.execute && parsed.allowSourceComplete) {
    throw new Error("--allow-source-complete is only valid with --execute");
  }
  if (parsed.execute && parsed.attempt === null) {
    throw new Error("--execute requires an explicit --attempt positive integer");
  }
  return parsed;
}

async function hashUntrackedFile(hash, root, relativePath) {
  if (relativePath.startsWith("/") || relativePath.split("/").includes("..")) {
    throw new Error("git returned an unsafe untracked path");
  }
  const absolutePath = path.resolve(root, relativePath);
  const relativeCheck = path.relative(root, absolutePath);
  if (relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck)) {
    throw new Error("untracked path escaped the repository");
  }
  const metadata = await lstat(absolutePath);
  hash.update(`untracked:${relativePath}\0${metadata.mode}\0`);
  if (metadata.isSymbolicLink()) {
    hash.update(`symlink:${await readlink(absolutePath)}\0`);
    return;
  }
  if (!metadata.isFile()) {
    hash.update(`non-file:${metadata.size}\0`);
    return;
  }
  for await (const chunk of createReadStream(absolutePath)) hash.update(chunk);
  hash.update("\0");
}

export async function readSourceSnapshot(root = repositoryRoot) {
  const [{ stdout: head }, { stdout: status }, { stdout: diff }, { stdout: untracked }] = await Promise.all([
    execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }),
    execFileAsync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: root,
      encoding: "utf8",
    }),
    execFileAsync("git", ["diff", "--no-ext-diff", "--binary", "HEAD", "--"], {
      cwd: root,
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
    }),
    execFileAsync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: root,
      encoding: "utf8",
    }),
  ]);
  const fingerprint = createHash("sha256");
  fingerprint.update("project-source-snapshot-v1\0");
  fingerprint.update(head.trim());
  fingerprint.update("\0status\0");
  fingerprint.update(status);
  fingerprint.update("\0diff\0");
  fingerprint.update(diff);
  for (const relativePath of untracked.split("\0").filter(Boolean).sort()) {
    await hashUntrackedFile(fingerprint, root, relativePath);
  }
  return Object.freeze({
    head: head.trim(),
    dirty: status.trim().length > 0,
    fingerprint: fingerprint.digest("hex"),
  });
}

function sameSourceSnapshot(before, after) {
  return before.head === after.head
    && before.dirty === after.dirty
    && before.fingerprint === after.fingerprint;
}

function planEvidence({ catalog, digest, snapshot, plan }) {
  return {
    schemaVersion: 1,
    mode: "dry-run",
    snapshot,
    catalog: { revision: catalog.revision, digest },
    platform: process.platform,
    architecture: process.arch,
    features: ["default"],
    plan,
  };
}

function ledgerRef(snapshot, catalog, digest, attempt) {
  return `target/test-results/project-source-${snapshot.head.slice(0, 12)}-${catalog.revision}-${digest.slice(0, 12)}-attempt-${attempt}.json`;
}

async function writeLedger(root, relativePath, ledger) {
  const absolutePath = path.resolve(root, relativePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

function writeProgress(output, event) {
  const progress = { phase: event.phase, suiteId: event.suiteId };
  if (event.phase === "finish") progress.status = event.status;
  output.write(`project source test progress: ${JSON.stringify(progress)}\n`);
}

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const output = dependencies.output ?? process.stdout;
  const errorOutput = dependencies.errorOutput ?? process.stderr;
  try {
    const options = parseCliArgs(argv);
    if (options.help) {
      output.write(`${PROJECT_TEST_USAGE}\n`);
      return 0;
    }
    const root = dependencies.repositoryRoot ?? repositoryRoot;
    const catalog = await (dependencies.loadCatalog ?? loadCatalog)();
    const digest = catalogDigest(catalog);
    const snapshot = await (dependencies.readSourceSnapshot ?? readSourceSnapshot)(root);
    const plan = (dependencies.selectSuites ?? selectSuites)(catalog, options);
    if (!options.execute) {
      output.write(`${JSON.stringify(planEvidence({ catalog, digest, snapshot, plan }), null, 2)}\n`);
      return 0;
    }
    if (plan.requiresSourceCompleteApproval && !options.allowSourceComplete) {
      throw new ProjectTestCliError("source-complete-approval-required");
    }

    const context = {
      snapshot,
      catalog: { revision: catalog.revision, digest },
      platform: process.platform,
      architecture: process.arch,
      features: ["default"],
      attempt: options.attempt,
    };
    const result = await (dependencies.runProjectTestPlan ?? runProjectTestPlan)(plan, {
      catalog,
      context,
      repoRoot: root,
      onProgress: (event) => writeProgress(errorOutput, event),
    });
    const completedSnapshot = await (dependencies.readSourceSnapshot ?? readSourceSnapshot)(root);
    if (!sameSourceSnapshot(snapshot, completedSnapshot)) {
      throw new ProjectTestCliError("source-snapshot-changed");
    }
    const evidencePath = ledgerRef(snapshot, catalog, digest, options.attempt);
    await (dependencies.writeLedger ?? writeLedger)(root, evidencePath, result.ledger);
    output.write(`${JSON.stringify({
      status: result.status,
      exitCode: result.exitCode,
      countsByStatus: result.countsByStatus,
      ledgerRef: evidencePath,
    }, null, 2)}\n`);
    return result.exitCode;
  } catch (error) {
    const errorCode = safeCliErrorCode(error);
    errorOutput.write(`project source test error: ${errorCode}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
