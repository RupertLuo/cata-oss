#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import {
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

import { verifyInstallTicket } from "./windows-install-ticket.mjs";

const execFileAsync = promisify(execFile);
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
// The 35-minute worker cap leaves ten bounded minutes after the 25-minute Launcher envelope for
// install, evidence visibility, Runtime verification, controlled shutdown, and uninstall.
const VERIFY_TIMEOUT_MS = 2_100_000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function publicResult({
  requestId,
  installerSha256 = null,
  version = null,
  sourceCommit = null,
  status,
  code,
  phase,
  startedAt,
  completedAt,
}) {
  return {
    schemaVersion: 2,
    requestId,
    installerSha256,
    version,
    sourceCommit,
    status,
    code,
    phase,
    startedAt,
    completedAt,
  };
}

function normalized(value) {
  return path.resolve(value).replaceAll("/", "\\").toLocaleLowerCase("en-US");
}

function isContained(root, child) {
  const parent = normalized(root).replace(/\\+$/u, "");
  const candidate = normalized(child);
  return candidate.startsWith(`${parent}\\`) && candidate !== parent;
}

async function sha256(file) {
  return new Promise((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(digest.digest("hex")));
  });
}

async function readBoundedJson(requestPath) {
  const metadata = await stat(requestPath);
  if (!metadata.isFile() || metadata.size < 2 || metadata.size > MAX_REQUEST_BYTES) {
    throw new Error("request size is invalid");
  }
  return JSON.parse(await readFile(requestPath, "utf8"));
}

async function validateInstaller(ticket, policy) {
  const metadata = await lstat(ticket.installerPath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("installer is not a regular file");
  }
  const [workspace, installer] = await Promise.all([
    realpath(policy.workspaceRoot),
    realpath(ticket.installerPath),
  ]);
  if (!isContained(workspace, installer)
    || normalized(installer) !== normalized(ticket.installerPath)
    || await sha256(installer) !== ticket.installerSha256) {
    throw new Error("installer identity is invalid");
  }
  return installer;
}

async function defaultRunVerifier({ file, arguments: args }) {
  try {
    await execFileAsync(file, args, {
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: VERIFY_TIMEOUT_MS,
      windowsHide: true,
      shell: false,
    });
    return { exitCode: 0, phase: "completed" };
  } catch (error) {
    return {
      exitCode: Number.isInteger(error.code) ? error.code : 1,
      phase: "elevated-verification",
    };
  }
}

async function writeResult(resultRoot, result) {
  if (!REQUEST_ID.test(result.requestId)) return;
  const destination = path.join(resultRoot, `${result.requestId}.json`);
  try {
    await stat(destination);
    throw new Error("install verification result already exists");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${destination}.${process.pid}.tmp`;
  const handle = await open(temporary, "wx");
  try {
    await handle.writeFile(`${JSON.stringify(result)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, destination);
}

export async function processInstallRequest({
  requestPath,
  policy,
  now = () => new Date(),
  runVerifier = defaultRunVerifier,
}) {
  const startedAt = now().toISOString();
  let requestId = "unknown";
  let ticket;
  try {
    const envelope = await readBoundedJson(requestPath);
    if (REQUEST_ID.test(envelope?.ticket?.requestId ?? "")) {
      requestId = envelope.ticket.requestId;
      const existing = path.join(policy.resultRoot, `${requestId}.json`);
      try {
        await stat(existing);
        throw new Error("install verification result already exists");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    ticket = verifyInstallTicket(envelope, { trust: policy.trust, now: now() });
    if (ticket.verifierVersion !== policy.workerVersion) {
      const stale = new Error("installed verifier contract is stale");
      stale.publicCode = "CAT-INSTALL-VERIFIER-STALE";
      throw stale;
    }
    ticket.installerPath = await validateInstaller(ticket, policy);
  } catch (error) {
    if (/already exists/u.test(error.message)) throw error;
    const result = publicResult({
      requestId,
      status: "failed",
      code: error.publicCode ?? "CAT-INSTALL-TICKET-INVALID",
      phase: "request-validation",
      startedAt,
      completedAt: now().toISOString(),
    });
    await writeResult(policy.resultRoot, result);
    return result;
  }

  const verification = await runVerifier({
    file: policy.powershellPath,
    arguments: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      policy.verifierPath,
      "-InstallerPath",
      ticket.installerPath,
      "-ExpectedVersion",
      ticket.version,
      "-ExpectedThumbprint",
      ticket.thumbprint,
      "-ExpectedPublisher",
      ticket.publisher,
      "-RuntimeVerifierPath",
      policy.runtimeVerifierPath,
    ],
  });
  const succeeded = verification?.exitCode === 0;
  const result = publicResult({
    requestId,
    installerSha256: ticket.installerSha256,
    version: ticket.version,
    sourceCommit: ticket.sourceCommit,
    status: succeeded ? "success" : "failed",
    code: succeeded ? "CAT-INSTALL-VERIFY-OK" : "CAT-INSTALL-VERIFY-FAILED",
    phase: succeeded ? "completed" : "elevated-verification",
    startedAt,
    completedAt: now().toISOString(),
  });
  await writeResult(policy.resultRoot, result);
  return result;
}

async function removeExpiredFiles(directory, cutoff) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const target = path.join(directory, entry.name);
    const metadata = await stat(target);
    if (metadata.mtimeMs < cutoff) await rm(target, { force: true });
  }
}

async function serve(policy) {
  while (true) {
    const entries = (await readdir(policy.requestRoot, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const source = path.join(policy.requestRoot, entry.name);
      const claimed = path.join(policy.workingRoot, entry.name);
      try {
        await rename(source, claimed);
        await processInstallRequest({ requestPath: claimed, policy });
      } catch {
        // Public failures are written by processInstallRequest; retain static worker evidence for
        // claim races without exposing request names or paths.
        console.error("[catalyst-installer] request.claim-or-process:failed");
      }
    }
    const cutoff = Date.now() - RETENTION_MS;
    await Promise.all([
      removeExpiredFiles(policy.workingRoot, cutoff),
      removeExpiredFiles(policy.resultRoot, cutoff),
      removeExpiredFiles(policy.diagnosticRoot, cutoff),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

async function runCli() {
  if (process.argv[2] !== "--serve" || process.argv[3] !== "--policy" || !process.argv[4]) {
    throw new Error("usage: windows-install-verifier-worker.mjs --serve --policy <path>");
  }
  const policyPath = path.resolve(process.argv[4]);
  const policy = JSON.parse(await readFile(policyPath, "utf8"));
  await serve(policy);
}

if (process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    console.error("[catalyst-install-verifier] startup failed", error);
    process.exitCode = 1;
  });
}
