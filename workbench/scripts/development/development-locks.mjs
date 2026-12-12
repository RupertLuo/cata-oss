import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertRuntimeSkillCompatible,
  runtimePlatform,
  targetRuntimePlatform,
  validateRuntimeLock,
} from "../runtime-release-lock.mjs";

export const REQUIRED = Object.freeze({
  node: "24.14.0",
  pnpm: "11.7.0",
  rust: "1.95.0",
});

const ERROR_ORDER = [
  "NODE_VERSION_MISSING",
  "NODE_VERSION_MISMATCH",
  "PNPM_VERSION_MISSING",
  "PNPM_VERSION_MISMATCH",
  "RUST_VERSION_MISSING",
  "RUST_VERSION_MISMATCH",
  "RUNTIME_LOCK_MISSING",
  "PROTOCOL_IDENTITY_MISMATCH",
  "FUNASR_RELEASE_LOCK_MISSING",
  "FUNASR_RELEASE_LOCK_INVALID",
];

const RUST_TOOLCHAINS = [
  "rust-toolchain.toml",
];

function readText(root, relativePath, errors, missingCode) {
  try {
    return readFileSync(path.join(root, relativePath), "utf8");
  } catch {
    errors.add(missingCode);
    return null;
  }
}

function readJson(root, relativePath, errors, missingCode) {
  const text = readText(root, relativePath, errors, missingCode);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    errors.add(missingCode);
    return null;
  }
}

export function validateDevelopmentLocks(root) {
  const resolvedRoot = path.resolve(root);
  const errors = new Set();

  const nodeVersion = readText(
    resolvedRoot,
    ".node-version",
    errors,
    "NODE_VERSION_MISSING",
  );
  if (nodeVersion !== null && nodeVersion.trim() !== REQUIRED.node) {
    errors.add("NODE_VERSION_MISMATCH");
  }

  const packageJson = readJson(
    resolvedRoot,
    "package.json",
    errors,
    "PNPM_VERSION_MISSING",
  );
  if (
    packageJson !== null
    && packageJson.packageManager !== `pnpm@${REQUIRED.pnpm}`
  ) {
    errors.add("PNPM_VERSION_MISMATCH");
  }

  for (const relativePath of RUST_TOOLCHAINS) {
    const toolchain = readText(
      resolvedRoot,
      relativePath,
      errors,
      "RUST_VERSION_MISSING",
    );
    if (toolchain === null) continue;
    const channel = toolchain.match(/^\s*channel\s*=\s*"([^"]+)"\s*$/m)?.[1];
    if (channel !== REQUIRED.rust) errors.add("RUST_VERSION_MISMATCH");
  }

  const runtimeLock = readJson(
    resolvedRoot,
    "runtime/runtime-release.lock.json",
    errors,
    "RUNTIME_LOCK_MISSING",
  );
  if (runtimeLock !== null) {
    const skillLock = readJson(
      resolvedRoot,
      "runtime/skill-release.lock.json",
      errors,
      "PROTOCOL_IDENTITY_MISMATCH",
    );
    let selectedRuntime = null;
    try {
      validateRuntimeLock(runtimeLock);
      if (skillLock === null) throw new Error("skill lock missing");
      for (const identity of Object.values(runtimeLock.platforms)) {
        assertRuntimeSkillCompatible(identity, skillLock);
      }
      selectedRuntime = runtimePlatform(
        runtimeLock,
        targetRuntimePlatform(process.platform, process.arch),
      );
    } catch {
      errors.add("PROTOCOL_IDENTITY_MISMATCH");
    }
    const expected = selectedRuntime && {
      catalystPackageVersion: selectedRuntime.catalystPackageVersion,
      codexRevision: selectedRuntime.codexRevision,
      privateProtocolVersion: selectedRuntime.privateProtocolVersion,
      schemaDigest: selectedRuntime.protocolSchemaDigest,
    };
    for (const relativePath of [
      "runtime/protocol-lock.json",
      "runtime/protocol/json/manifest.json",
      "runtime/protocol/typescript/manifest.json",
    ]) {
      const manifest = readJson(
        resolvedRoot,
        relativePath,
        errors,
        "PROTOCOL_IDENTITY_MISMATCH",
      );
      if (
        manifest === null
        || expected === null
        || Object.entries(expected).some(([key, value]) => manifest[key] !== value)
      ) {
        errors.add("PROTOCOL_IDENTITY_MISMATCH");
      }
    }
  }

  const funasrLock = readJson(
    resolvedRoot,
    "runtime/funasr-release.lock.json",
    errors,
    "FUNASR_RELEASE_LOCK_MISSING",
  );
  if (funasrLock !== null) {
    const platforms = Object.keys(funasrLock.platforms || {});
    const darwin = funasrLock.platforms?.["darwin-arm64"];
    const windows = funasrLock.platforms?.["windows-x64"];
    const validPlatformIdentity = (entry) => (
      typeof entry?.version === "string"
      && entry.releaseTag === `v${entry.version}`
      && /^[0-9a-f]{40}$/.test(entry.sourceCommit || "")
    );
    if (
      funasrLock.schemaVersion !== 3
      || typeof funasrLock.signingKeyId !== "string"
      || typeof funasrLock.signingPublicKeyPem !== "string"
      || platforms.length !== 2
      || !platforms.includes("darwin-arm64")
      || !platforms.includes("windows-x64")
      || !validPlatformIdentity(darwin)
      || !validPlatformIdentity(windows)
      || !/^[0-9a-f]{64}$/.test(darwin?.archive?.sha256 || "")
      || !/^[0-9a-f]{64}$/.test(darwin?.manifest?.sha256 || "")
      || !/^[0-9a-f]{40}$/.test(windows?.sourceRevision || "")
      || !/^[0-9a-f]{64}$/.test(windows?.archive?.sha256 || "")
      || !/^[0-9a-f]{64}$/.test(windows?.manifest?.sha256 || "")
      || !/^[0-9a-f]{64}$/.test(windows?.signature?.sha256 || "")
    ) errors.add("FUNASR_RELEASE_LOCK_INVALID");
  }

  return ERROR_ORDER.filter((code) => errors.has(code));
}

function runCli() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const errors = validateDevelopmentLocks(root);
  if (errors.length === 0) {
    process.stdout.write("Development locks verified.\n");
    return;
  }
  for (const error of errors) process.stderr.write(`${error}\n`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
