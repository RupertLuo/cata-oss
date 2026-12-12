#!/usr/bin/env node

// Boundary: Skill-local bridge for approved agreement derivatives; invokes the sibling strict OOXML writer with explicit managed dependencies and contains no legal judgment or host discovery.
// Safety: source DOCX files are never overwritten; ambiguous or missing anchors fail closed and a failed manifest remains private evidence.

import { execFile as execFileCallback } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { validateFindingLedger } from "./validate-finding-ledger.mjs";

const execFile = promisify(execFileCallback);
const SCRIPT_ROOT = path.dirname(fileURLToPath(import.meta.url));
const WRITER = path.join(SCRIPT_ROOT, "agreement_ooxml.py");

async function regularFile(value, label) {
  const absolute = path.resolve(value ?? "");
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink file: ${absolute}`);
  }
  return absolute;
}

async function regularDirectory(value, label) {
  const absolute = path.resolve(value ?? "");
  const stat = await lstat(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink directory: ${absolute}`);
  }
  return absolute;
}

async function managedExecutable(value, label) {
  const requested = path.resolve(value ?? "");
  const resolved = await realpath(requested);
  const stat = await lstat(resolved);
  if (!stat.isFile()) throw new Error(`${label} must resolve to a regular file: ${requested}`);
  return resolved;
}

export async function applyApprovedFindings({
  inspectionPath,
  ledgerPath,
  outputDirectory,
  author,
  initials,
  manifestPath,
  pythonBin,
  pythonPackages,
}) {
  if (!author?.trim() || !initials?.trim()) {
    throw new Error("User-provided author and initials are required");
  }
  const [inspection, ledger, output, binary, writer] = await Promise.all([
    regularFile(inspectionPath, "Source inspection"),
    regularFile(ledgerPath, "Finding ledger"),
    regularDirectory(outputDirectory, "Output directory"),
    managedExecutable(pythonBin, "Managed Documents Python"),
    regularFile(WRITER, "Skill-local agreement writer"),
  ]);
  const approval = await validateFindingLedger({ inspectionPath: inspection, ledgerPath: ledger });
  if (!approval.passed) {
    throw new Error(`Finding ledger approval failed with ${approval.errors.length} error(s)`);
  }
  const manifest = path.resolve(manifestPath ?? "");
  const env = { ...process.env };
  if (pythonPackages) {
    const packages = path.resolve(pythonPackages);
    env.PYTHONPATH = env.PYTHONPATH ? `${packages}${path.delimiter}${env.PYTHONPATH}` : packages;
  }
  const args = [
    writer,
    "--inspection", inspection,
    "--ledger", ledger,
    "--output-dir", output,
    "--author", author.trim(),
    "--initials", initials.trim(),
    "--manifest", manifest,
  ];
  try {
    await execFile(binary, args, {
      encoding: "utf8",
      env,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000,
    });
  } catch (error) {
    const detail = String(error?.stderr ?? error?.stdout ?? error?.message ?? error).trim();
    throw new Error(`Agreement derivative writer failed: ${detail}`);
  }
  const result = JSON.parse(await readFile(manifest, "utf8"));
  if (result.status !== "complete") {
    throw new Error(`Agreement derivative manifest is not complete: ${result.error ?? result.status}`);
  }
  return result;
}

function parseCli(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const token = argv[index];
    const value = argv[index + 1];
    if (!token?.startsWith("--") || value == null || value.startsWith("--")) {
      throw new Error(`Invalid argument near ${token ?? "<missing>"}`);
    }
    const key = token.slice(2);
    if (values[key] != null) throw new Error(`Duplicate option: --${key}`);
    values[key] = value;
  }
  for (const key of ["inspection", "ledger", "output-dir", "author", "initials", "manifest", "python-bin"]) {
    if (!values[key]) throw new Error(`Missing required option: --${key}`);
  }
  return values;
}

export async function main(argv = process.argv.slice(2)) {
  const values = parseCli(argv);
  const result = await applyApprovedFindings({
    inspectionPath: values.inspection,
    ledgerPath: values.ledger,
    outputDirectory: values["output-dir"],
    author: values.author,
    initials: values.initials,
    manifestPath: values.manifest,
    pythonBin: values["python-bin"],
    pythonPackages: values["python-packages"],
  });
  process.stdout.write(`${JSON.stringify({ manifest: path.resolve(values.manifest), status: result.status, actions: result.actions.length })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
