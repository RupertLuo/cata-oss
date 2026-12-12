#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { open, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { validateAuthenticodeReport } from "./windows-authenticode-contract.mjs";
import {
  desktopRuntimeLockDigest,
  desktopRuntimeLockDigestVariants,
} from "../desktop-runtime-lock-digest.mjs";
import { loadWindowsElectronRecoveryContract } from "../../packaging/electron/windows-ffmpeg-recovery.mjs";
import { resolveDesktopPackageVersion } from "./desktop-package-version.mjs";

const repoRoot = path.dirname(
  path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))),
);
const WINDOWS_PLATFORM = "windows-x64";
const SHA256 = /^[0-9a-f]{64}$/u;
const WINDOWS_ELECTRON_RECOVERY_LOCK =
  await loadWindowsElectronRecoveryContract();

function ffmpegRecoveryIdentity(value = WINDOWS_ELECTRON_RECOVERY_LOCK) {
  if (
    value?.files
    && (value.schemaVersion !== 1
      || typeof value.electronVersion !== "string"
      || value.electronVersion.length === 0)
  ) {
    throw new Error("Windows Electron ffmpeg recovery lock is invalid");
  }
  const file = value?.files?.["ffmpeg.dll"] ?? value;
  if (
    !Number.isSafeInteger(file?.length)
    || file.length < 1
    || !SHA256.test(file.sha256 ?? "")
  ) {
    throw new Error("Windows Electron ffmpeg recovery lock is invalid");
  }
  return { length: file.length, sha256: file.sha256 };
}

const OFFICIAL_FFMPEG_RECOVERY_IDENTITY = ffmpegRecoveryIdentity();

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonical(child)]),
  );
}

function canonicalJson(value) {
  return `${JSON.stringify(canonical(value))}\n`;
}

async function sha256File(file) {
  const handle = await open(file, "r");
  const digest = createHash("sha256");
  try {
    for await (const chunk of handle.createReadStream()) digest.update(chunk);
  } finally {
    await handle.close();
  }
  return digest.digest("hex");
}

function packagedRuntimePath(active, field) {
  const value = active?.bundled?.paths?.[field];
  if (
    active?.schemaVersion !== 4
    || active?.platform !== WINDOWS_PLATFORM
    || typeof value !== "string"
    || value.length === 0
  ) {
    throw new Error(`packaged schema 4 bundled ${field} path is invalid`);
  }
  const portable = value.replaceAll("\\", "/");
  if (
    portable.startsWith("/")
    || /^[A-Za-z]:/u.test(portable)
    || portable
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`packaged schema 4 bundled ${field} path is invalid`);
  }
  return portable;
}

export async function writeWindowsBuildProvenance({
  tag,
  authenticodeReport,
  signingPublisher,
  signingThumbprint,
  outputRoot,
  unpackedRoot = path.join(outputRoot, "win-unpacked"),
  commit,
  runtimeSourceCommit,
  codexRevision,
  runtimeLockDigest,
  acceptedRuntimeLockDigests = [runtimeLockDigest],
  signingProbe,
  ffmpegRecoveryIdentity: requestedFfmpegRecoveryIdentity =
    OFFICIAL_FFMPEG_RECOVERY_IDENTITY,
}) {
  const expectedFfmpeg = ffmpegRecoveryIdentity(
    requestedFfmpegRecoveryIdentity,
  );
  const desktop = JSON.parse(
    await readFile(
      path.join(repoRoot, "apps", "desktop", "package.json"),
      "utf8",
    ),
  );
  desktop.version = resolveDesktopPackageVersion(desktop.version);
  if (tag !== `desktop-v${desktop.version}`) {
    throw new Error("desktop tag does not match package version");
  }
  validateAuthenticodeReport(authenticodeReport, {
    thumbprint: signingThumbprint,
    publisher: signingPublisher,
  });
  for (const required of [
    "Cata.exe",
    "Cata Launcher.exe",
    "Cata Process Supervisor.exe",
  ]) {
    if (!authenticodeReport.files.some((file) => file.path === required)) {
      throw new Error(`Authenticode report is missing ${required}`);
    }
  }
  if (!/^[0-9a-f]{40}$/u.test(commit))
    throw new Error("release commit is invalid");
  if (!/^[0-9a-f]{40}$/u.test(runtimeSourceCommit)) {
    throw new Error("Runtime source commit is invalid");
  }
  if (!/^[0-9a-f]{40}$/u.test(codexRevision))
    throw new Error("Codex revision is invalid");
  if (!/^[0-9a-f]{64}$/u.test(runtimeLockDigest ?? "")) {
    throw new Error("Desktop Runtime lock digest is invalid");
  }
  const acceptedRuntimeLockDigestSet = new Set(acceptedRuntimeLockDigests);
  if (
    !acceptedRuntimeLockDigestSet.has(runtimeLockDigest)
    || [...acceptedRuntimeLockDigestSet].some(
      (digest) => !/^[0-9a-f]{64}$/u.test(digest ?? ""),
    )
  ) {
    throw new Error("Accepted Desktop Runtime lock digests are invalid");
  }
  const probeGeneratedAt = Date.parse(signingProbe?.generatedAt ?? "");
  const certificateNotAfter = Date.parse(
    signingProbe?.certificate?.notAfter ?? "",
  );
  const expectedThumbprint = signingThumbprint?.toUpperCase();
  if (
    !/^[0-9A-F]{40}$/u.test(expectedThumbprint ?? "")
    || typeof signingPublisher !== "string"
    || signingPublisher.length === 0
    || signingProbe?.schemaVersion !== 1
    || !Number.isFinite(probeGeneratedAt)
    || !Number.isFinite(certificateNotAfter)
    || signingProbe.certificate?.hasPrivateKey !== true
    || signingProbe.certificate?.thumbprint?.toUpperCase()
      !== expectedThumbprint
    || signingProbe.certificate?.publisher !== signingPublisher
    || signingProbe.signature?.status !== "Valid"
    || signingProbe.signature?.thumbprint?.toUpperCase() !== expectedThumbprint
    || signingProbe.signature?.publisher !== signingPublisher
    || typeof signingProbe.signature?.timestampSubject !== "string"
    || signingProbe.signature.timestampSubject.length === 0
    || signingProbe.signature?.digestAlgorithm?.toLowerCase() !== "sha256"
  ) {
    throw new Error("Windows signing probe evidence is invalid");
  }

  const activeRelative = "resources/catalyst/active.json";
  const active = JSON.parse(
    await readFile(path.join(unpackedRoot, activeRelative), "utf8"),
  );
  const core = packagedRuntimePath(active, "core");
  const appServer = packagedRuntimePath(active, "appServer");
  if (
    active.bundled.sourceCommit !== runtimeSourceCommit
    || active.bundled.codexRevision !== codexRevision
    || !acceptedRuntimeLockDigestSet.has(active.external?.lockDigest)
  ) {
    throw new Error(
      "packaged schema 4 Runtime identity does not match release provenance",
    );
  }
  const installedPaths = [
    "Cata.exe",
    "Cata Launcher.exe",
    "Cata Process Supervisor.exe",
    "ffmpeg.dll",
    "ffmpeg.dll.bak",
    "resources/app.asar",
    activeRelative,
    `resources/catalyst/${core}`,
    `resources/catalyst/${appServer}`,
    "resources/catalyst/runtime/powershell/7/pwsh.exe",
  ];
  const completedAt = new Date();
  if (
    probeGeneratedAt > completedAt.getTime()
    || certificateNotAfter <= completedAt.getTime()
  ) {
    throw new Error("Windows signing probe timing evidence is invalid");
  }
  const provenance = {
    architecture: "x64",
    codexRevision,
    completedAt: completedAt.toISOString(),
    files: [],
    platform: "win32",
    runtimeSourceCommit,
    runtimeLockDigest,
    schemaVersion: 2,
    signingProbe: {
      schemaVersion: 1,
      generatedAt: signingProbe.generatedAt,
      certificate: {
        hasPrivateKey: true,
        thumbprint: signingProbe.certificate.thumbprint.toUpperCase(),
        publisher: signingProbe.certificate.publisher,
        notAfter: signingProbe.certificate.notAfter,
      },
      signature: {
        status: signingProbe.signature.status,
        thumbprint: signingProbe.signature.thumbprint.toUpperCase(),
        publisher: signingProbe.signature.publisher,
        timestampSubject: signingProbe.signature.timestampSubject,
        digestAlgorithm: "sha256",
      },
    },
    version: desktop.version,
    workbenchCommit: commit,
  };
  const rootPrefix = `${path.resolve(unpackedRoot)}${path.sep}`;
  for (const relative of installedPaths) {
    const absolute = path.resolve(unpackedRoot, relative);
    if (!absolute.startsWith(rootPrefix)) {
      throw new Error("packaged provenance path escaped the application root");
    }
    const metadata = await stat(absolute);
    if (!metadata.isFile() || metadata.size < 1) {
      throw new Error(`packaged provenance file is invalid: ${relative}`);
    }
    provenance.files.push({
      length: metadata.size,
      path: relative,
      sha256: await sha256File(absolute),
    });
  }
  const [primaryFfmpeg, backupFfmpeg] = provenance.files.slice(3, 5);
  if (
    primaryFfmpeg.length !== expectedFfmpeg.length
    || primaryFfmpeg.sha256 !== expectedFfmpeg.sha256
    || backupFfmpeg.length !== expectedFfmpeg.length
    || backupFfmpeg.sha256 !== expectedFfmpeg.sha256
    || primaryFfmpeg.length !== backupFfmpeg.length
    || primaryFfmpeg.sha256 !== backupFfmpeg.sha256
  ) {
    throw new Error(
      "packaged Electron ffmpeg recovery pair does not match the official recovery lock",
    );
  }
  const output = path.join(outputRoot, "desktop-build-provenance.json");
  await writeFile(output, canonicalJson(provenance), "utf8");
  return { output, provenance };
}

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}

function requiredArgument(name) {
  const value = argument(name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function runCli() {
  const commit =
    process.env.GITHUB_SHA
    || execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
  const runtimeIdentity = JSON.parse(
    await readFile(
      path.join(repoRoot, "runtime", "desktop-bundled-source.lock.json"),
      "utf8",
    ),
  );
  const runtimeLockBytes = await readFile(
    path.join(repoRoot, "runtime", "desktop-runtime.lock.json"),
  );
  const runtimeLockDigest = desktopRuntimeLockDigest(runtimeLockBytes);
  if (
    !/^[0-9a-f]{40}$/u.test(runtimeIdentity.sourceCommit ?? "")
    || !/^[0-9a-f]{40}$/u.test(runtimeIdentity.codexRevision ?? "")
  ) {
    throw new Error("Bundled Runtime source identity is invalid");
  }
  const outputRoot = path.resolve(
    argument("--output", path.join(repoRoot, "apps", "desktop", "out")),
  );
  const authenticodeReport = JSON.parse(
    await readFile(
      path.resolve(requiredArgument("--authenticode-report")),
      "utf8",
    ),
  );
  const signingProbePath = requiredArgument("--signing-probe");
  const signingProbe = JSON.parse(
    await readFile(path.resolve(signingProbePath), "utf8"),
  );
  const result = await writeWindowsBuildProvenance({
    tag: requiredArgument("--tag"),
    authenticodeReport,
    signingPublisher: process.env.CATALYST_WINDOWS_PUBLISHER,
    signingThumbprint: process.env.CATALYST_WINDOWS_CERT_SHA1,
    outputRoot,
    commit,
    runtimeSourceCommit: runtimeIdentity.sourceCommit,
    codexRevision: runtimeIdentity.codexRevision,
    runtimeLockDigest,
    acceptedRuntimeLockDigests: [
      ...desktopRuntimeLockDigestVariants(runtimeLockBytes),
    ],
    signingProbe,
  });
  process.stdout.write(
    `${JSON.stringify({ verified: true, output: path.basename(result.output) })}\n`,
  );
}

if (
  process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
