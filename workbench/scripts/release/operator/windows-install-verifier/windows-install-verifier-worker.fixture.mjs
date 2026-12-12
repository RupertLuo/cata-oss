import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createInstallTicket,
} from "./windows-install-ticket.mjs";

function signingFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKeyBase64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    trust: {
      schemaVersion: 1,
      keyId: "desktop-update-v1",
      publicKeyBase64: publicDer.subarray(-32).toString("base64"),
    },
  };
}

export async function installWorkerFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-install-worker-"));
  const workspaceRoot = path.join(root, "_work");
  const requestRoot = path.join(root, "requests");
  const workingRoot = path.join(root, "working");
  const resultRoot = path.join(root, "results");
  const diagnosticRoot = path.join(root, "diagnostics");
  await Promise.all([
    mkdir(workspaceRoot, { recursive: true }),
    mkdir(requestRoot),
    mkdir(workingRoot),
    mkdir(resultRoot),
    mkdir(diagnosticRoot),
  ]);
  const installerPath = path.join(workspaceRoot, "repo", "Cata-0.1.29-x64-setup.exe");
  await mkdir(path.dirname(installerPath), { recursive: true });
  await writeFile(installerPath, "signed-installer-fixture");
  const signing = signingFixture();
  const canonicalWorkspaceRoot = await realpath(workspaceRoot);
  const canonicalInstallerPath = await realpath(installerPath);
  const policy = {
    schemaVersion: 1,
    workerVersion: "1.1.0",
    workspaceRoot: canonicalWorkspaceRoot,
    requestRoot,
    workingRoot,
    resultRoot,
    diagnosticRoot,
    powershellPath: String.raw`C:\Program Files\PowerShell\7\pwsh.exe`,
    verifierPath: String.raw`C:\Program Files\Catalyst Release Verifier\verify-windows-install.ps1`,
    runtimeVerifierPath: String.raw`C:\Program Files\Catalyst Release Verifier\verify-installed-runtime.mjs`,
    trust: signing.trust,
  };
  return { root, installerPath: canonicalInstallerPath, policy, signing };
}

export function installTicket(installerPath, signing, overrides = {}) {
  const installerSha256 = createHash("sha256")
    .update("signed-installer-fixture")
    .digest("hex");
  return createInstallTicket({
    privateKeyBase64: signing.privateKeyBase64,
    trust: signing.trust,
    ticket: {
      schemaVersion: 1,
      requestId: "019fdb91-89a8-7a35-895f-f1198d411234",
      installerPath,
      installerSha256,
      version: "0.1.29",
      thumbprint: "B".repeat(40),
      publisher: "Shanghai WiseToken Technology Co., Ltd.",
      sourceCommit: "c".repeat(40),
      verifierVersion: "1.1.0",
      issuedAt: "2026-08-07T14:00:00.000Z",
      expiresAt: "2026-08-07T14:20:00.000Z",
      ...overrides,
    },
  });
}

export async function writeInstallRequest(policy, envelope, name = "request.json") {
  const requestPath = path.join(policy.workingRoot, name);
  await writeFile(requestPath, `${JSON.stringify(envelope)}\n`);
  return requestPath;
}
