#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SHA40 = /^[0-9a-f]{40}$/u;
const SHA64 = /^[0-9a-f]{64}$/u;
const THUMBPRINT = /^[0-9A-F]{40}$/u;
const INSTALLED_PATHS = [
  "Cata.exe",
  "Cata Launcher.exe",
  "Cata Process Supervisor.exe",
  "ffmpeg.dll",
  "ffmpeg.dll.bak",
  "resources/app.asar",
  "resources/catalyst/active.json",
  "resources/catalyst/bin/catalyst-core-service.exe",
  "resources/catalyst/bin/catalyst-app-server.exe",
  "resources/catalyst/runtime/powershell/7/pwsh.exe",
];

function exact(value, fields) {
  return (
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0")
  );
}

async function sha256(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function assertDescriptor(descriptor, name) {
  if (
    !exact(descriptor, ["path", "sha256"])
    || typeof descriptor.path !== "string"
    || !SHA64.test(descriptor.sha256)
    || (await sha256(descriptor.path)) !== descriptor.sha256
  ) {
    throw new Error(`native provenance descriptor is invalid: ${name}`);
  }
}

async function assertPortableExecutable(file, name) {
  const bytes = await readFile(file);
  const peOffset = bytes.length >= 0x40 ? bytes.readUInt32LE(0x3c) : -1;
  if (
    bytes.length < 0x44
    || bytes[0] !== 0x4d
    || bytes[1] !== 0x5a
    || peOffset < 0x40
    || peOffset > bytes.length - 4
    || !bytes
      .subarray(peOffset, peOffset + 4)
      .equals(Buffer.from("PE\0\0", "binary"))
  ) {
    throw new Error(`native provenance executable is not a PE file: ${name}`);
  }
}

export async function verifyNativeProvenance({
  evidencePath,
  workbenchCommit,
  codexCommit,
}) {
  if (!SHA40.test(workbenchCommit) || !SHA40.test(codexCommit))
    throw new Error("native provenance commits are invalid");
  const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
  if (
    !exact(evidence.artifacts, [
      "installer",
      "authenticode_report",
      "build_provenance",
      "installation_root",
    ])
    || typeof evidence.artifacts.installation_root !== "string"
    || !path.isAbsolute(evidence.artifacts.installation_root)
  ) {
    throw new Error("native provenance artifact set is invalid");
  }
  for (const name of ["installer", "authenticode_report", "build_provenance"]) {
    await assertDescriptor(evidence.artifacts[name], name);
  }
  await assertPortableExecutable(
    evidence.artifacts.installer.path,
    "installer",
  );

  const authenticode = JSON.parse(
    await readFile(evidence.artifacts.authenticode_report.path, "utf8"),
  );
  if (
    !exact(authenticode, ["schemaVersion", "generatedAt", "files"])
    || authenticode.schemaVersion !== 2
    || !Number.isFinite(Date.parse(authenticode.generatedAt))
    || !Array.isArray(authenticode.files)
  ) {
    throw new Error("native Authenticode evidence is invalid");
  }

  const provenance = JSON.parse(
    await readFile(evidence.artifacts.build_provenance.path, "utf8"),
  );
  if (
    !exact(provenance, [
      "architecture",
      "codexRevision",
      "completedAt",
      "files",
      "platform",
      "runtimeLockDigest",
      "runtimeSourceCommit",
      "schemaVersion",
      "signingProbe",
      "version",
      "workbenchCommit",
    ])
    || provenance.schemaVersion !== 2
    || provenance.platform !== "win32"
    || provenance.architecture !== "x64"
    || typeof provenance.version !== "string"
    || provenance.workbenchCommit !== workbenchCommit
    || provenance.runtimeSourceCommit !== codexCommit
    || !SHA40.test(provenance.codexRevision)
    || !SHA64.test(provenance.runtimeLockDigest)
    || !Array.isArray(provenance.files)
    || provenance.files.length !== INSTALLED_PATHS.length
  ) {
    throw new Error(
      "native build provenance does not match the checked-out sources",
    );
  }
  const probe = provenance.signingProbe;
  const certificate = probe?.certificate;
  const signature = probe?.signature;
  const generatedAt = Date.parse(probe?.generatedAt ?? "");
  const completedAt = Date.parse(provenance.completedAt ?? "");
  const notAfter = Date.parse(certificate?.notAfter ?? "");
  if (
    !exact(probe, ["schemaVersion", "generatedAt", "certificate", "signature"])
    || !exact(certificate, [
      "hasPrivateKey",
      "thumbprint",
      "publisher",
      "notAfter",
    ])
    || !exact(signature, [
      "status",
      "thumbprint",
      "publisher",
      "timestampSubject",
      "digestAlgorithm",
    ])
    || probe.schemaVersion !== 1
    || certificate.hasPrivateKey !== true
    || !THUMBPRINT.test(certificate.thumbprint ?? "")
    || signature.thumbprint !== certificate.thumbprint
    || signature.publisher !== certificate.publisher
    || signature.status !== "Valid"
    || signature.digestAlgorithm !== "sha256"
    || typeof signature.timestampSubject !== "string"
    || signature.timestampSubject.length === 0
    || !Number.isFinite(generatedAt)
    || !Number.isFinite(completedAt)
    || !Number.isFinite(notAfter)
    || completedAt < generatedAt
    || notAfter <= completedAt
  ) {
    throw new Error("native build provenance signing evidence is invalid");
  }
  const signedApplicationPaths = new Set(INSTALLED_PATHS.slice(0, 3));
  const requiredSignatures = new Set(signedApplicationPaths);
  const seenSignatures = new Set();
  for (const entry of authenticode.files) {
    if (!signedApplicationPaths.has(entry?.path)) continue;
    if (seenSignatures.has(entry.path)) {
      throw new Error(
        `native Authenticode evidence is invalid: duplicate ${entry.path}`,
      );
    }
    if (
      !exact(entry, [
        "path",
        "owner",
        "status",
        "thumbprint",
        "publisher",
        "subject",
        "timestampSubject",
        "digestAlgorithm",
      ])
      || entry.owner !== "catalyst"
      || entry.status !== "Valid"
      || entry.thumbprint?.toUpperCase() !== certificate.thumbprint
      || entry.publisher !== certificate.publisher
      || !entry.subject
      || !entry.timestampSubject
      || entry.digestAlgorithm?.toLowerCase() !== "sha256"
    ) {
      throw new Error(
        `native Authenticode evidence is invalid: ${entry?.path ?? "unknown"}`,
      );
    }
    seenSignatures.add(entry.path);
    requiredSignatures.delete(entry.path);
  }
  if (requiredSignatures.size !== 0) {
    throw new Error(
      `native Authenticode evidence is invalid: ${[...requiredSignatures][0]}`,
    );
  }
  if (
    !INSTALLED_PATHS.every(
      (value, index) => provenance.files[index]?.path === value,
    )
  ) {
    throw new Error("native build provenance file set is invalid");
  }
  const primaryFfmpeg = provenance.files[3];
  const backupFfmpeg = provenance.files[4];
  if (
    primaryFfmpeg.length !== backupFfmpeg.length
    || primaryFfmpeg.sha256 !== backupFfmpeg.sha256
  ) {
    throw new Error("native ffmpeg recovery pair identity is inconsistent");
  }
  const seen = new Set();
  for (const entry of provenance.files) {
    if (
      !exact(entry, ["length", "path", "sha256"])
      || typeof entry.path !== "string"
      || path.isAbsolute(entry.path)
      || entry.path.includes("..")
      || seen.has(entry.path)
      || !Number.isSafeInteger(entry.length)
      || entry.length < 1
      || !SHA64.test(entry.sha256)
    ) {
      throw new Error("native build provenance file entry is invalid");
    }
    seen.add(entry.path);
    const installed = path.resolve(
      evidence.artifacts.installation_root,
      entry.path,
    );
    const root = `${path.resolve(evidence.artifacts.installation_root)}${path.sep}`;
    if (!installed.startsWith(root))
      throw new Error("native installed file escaped the installation root");
    const metadata = await stat(installed);
    if (
      !metadata.isFile()
      || metadata.size !== entry.length
      || (await sha256(installed)) !== entry.sha256
    ) {
      throw new Error(
        `native installed file does not match signed provenance: ${entry.path}`,
      );
    }
    if (entry.path.endsWith(".exe"))
      await assertPortableExecutable(installed, entry.path);
  }
  return true;
}

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`missing ${name}`);
  return process.argv[index + 1];
}

if (
  process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href
) {
  verifyNativeProvenance({
    evidencePath: path.resolve(argument("--evidence")),
    workbenchCommit: argument("--workbench-commit"),
    codexCommit: argument("--codex-commit"),
  })
    .then(() => process.stdout.write("MODEL_USAGE_BUILD_PROVENANCE_OK\n"))
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}
