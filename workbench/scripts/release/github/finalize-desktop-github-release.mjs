#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

import {
  expectedDesktopRelease,
  validateWindowsInstallVerifierResult,
} from "./desktop-release-manifest.mjs";
import {
  desktopRuntimeLockDigest,
  desktopRuntimeLockDigestVariants,
} from "../desktop-runtime-lock-digest.mjs";
import { retryGitHubCommand } from "./github-command-retry.mjs";
import { validateAuthenticodeReport } from "../desktop/windows-authenticode-contract.mjs";
import { loadWindowsElectronRecoveryContract } from "../../packaging/electron/windows-ffmpeg-recovery.mjs";

const repoRoot = path.dirname(
  path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))),
);
const RELEASE_REPOSITORY = "RupertLuo/catalyst-workbench-private";
const COMMIT = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const SHA512 = /^[A-Za-z0-9+/]{86}==$/u;
const WINDOWS_PROVENANCE_PATHS = [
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
const WINDOWS_ELECTRON_RECOVERY_LOCK =
  await loadWindowsElectronRecoveryContract();
const LOCKED_FFMPEG = WINDOWS_ELECTRON_RECOVERY_LOCK?.files?.["ffmpeg.dll"];
if (
  WINDOWS_ELECTRON_RECOVERY_LOCK?.schemaVersion !== 1
  || typeof WINDOWS_ELECTRON_RECOVERY_LOCK.electronVersion !== "string"
  || WINDOWS_ELECTRON_RECOVERY_LOCK.electronVersion.length === 0
  || !Number.isSafeInteger(LOCKED_FFMPEG?.length)
  || LOCKED_FFMPEG.length < 1
  || !SHA256.test(LOCKED_FFMPEG.sha256 ?? "")
) {
  throw new Error("Windows Electron ffmpeg recovery lock is invalid.");
}

export function validateDesktopReleaseForFinalization({
  expected,
  release,
  smallFiles,
  expectedIdentity,
  windowsIdentity,
  macIdentity,
}) {
  assertExpectedIdentity(expected, expectedIdentity);
  const acceptedRuntimeLockDigests = runtimeLockDigests(expectedIdentity);
  if (
    release?.tagName !== expected.tag
    || release.targetCommitish !== expected.commit
    || !Array.isArray(release.assets)
  ) {
    throw new Error("GitHub release does not target the exact tag and commit.");
  }
  const remote = uniqueRemoteAssets(release.assets);
  const requiredSmallNames = new Set([
    "desktop-release-expected.json",
    ...Object.values(expected.platforms).flatMap(
      ({ inventory, evidence, updater }) => [
        inventory,
        ...evidence,
        ...updater.filter((name) => name.endsWith(".yml")),
      ],
    ),
  ]);
  const requiredSmall = new Map(
    [...requiredSmallNames].map((name) => {
      const bytes = requiredSmallFile(smallFiles, name);
      assertRemoteBytes(remote, name, bytes);
      return [name, bytes];
    }),
  );
  const expectedBytes = requiredSmall.get("desktop-release-expected.json");
  if (!deepEqual(JSON.parse(expectedBytes), expected)) {
    throw new Error(
      "Published expected release manifest does not match the reviewed identity.",
    );
  }

  const inventories = {};
  for (const [platform, contract] of Object.entries(expected.platforms)) {
    const bytes = requiredSmall.get(contract.inventory);
    const inventory = JSON.parse(bytes);
    validatePlatformInventory(inventory, {
      expected,
      platform,
      contract,
      acceptedRuntimeLockDigests,
    });
    inventories[platform] = inventory;
  }

  const signingDurationsMs = {};
  if (inventories["windows-x64"]) {
    const installerName = `Cata-${expected.version}-x64-setup.exe`;
    const installer = inventories["windows-x64"].assets.find(
      ({ name }) => name === installerName,
    );
    validateWindowsInstallVerifierResult(
      JSON.parse(requiredSmall.get("windows-install-verifier-result.json")),
      {
        installerSha256: installer?.sha256,
        version: expected.version,
        sourceCommit: expected.commit,
      },
    );
    validateUpdater({
      yaml: requiredSmall.get("latest.yml"),
      platform: "windows-x64",
      version: expected.version,
      primaryName: installerName,
      inventory: inventories["windows-x64"],
    });
    signingDurationsMs["windows-x64"] = validateWindowsEvidence({
      provenance: JSON.parse(
        requiredSmall.get("desktop-build-provenance.json"),
      ),
      authenticode: JSON.parse(
        requiredSmall.get("windows-authenticode-report.json"),
      ),
      expected,
      identity: windowsIdentity,
      acceptedRuntimeLockDigests,
    });
  }
  if (inventories["darwin-arm64"]) {
    validateUpdater({
      yaml: requiredSmall.get("latest-mac.yml"),
      platform: "darwin-arm64",
      version: expected.version,
      primaryName: `Cata-${expected.version}-arm64.zip`,
      inventory: inventories["darwin-arm64"],
    });
    signingDurationsMs["darwin-arm64"] = validateMacEvidence({
      evidence: JSON.parse(
        requiredSmall.get("macos-signing-notarization-report.json"),
      ),
      expected,
      identity: macIdentity,
      acceptedRuntimeLockDigests,
    });
  }

  const expectedAssetNames = new Set(requiredSmallNames);
  for (const [platform, inventory] of Object.entries(inventories)) {
    for (const asset of inventory.assets) {
      expectedAssetNames.add(asset.name);
      const selected = remote.get(asset.name);
      if (
        !selected
        || selected.size !== asset.length
        || selected.digest !== `sha256:${asset.sha256}`
      ) {
        throw new Error(
          `GitHub SHA-256 or size does not match ${platform} inventory: ${asset.name}.`,
        );
      }
      if (Object.hasOwn(smallFiles, asset.name)) {
        assertRemoteBytes(remote, asset.name, smallFiles[asset.name]);
      }
    }
  }
  if (
    remote.size !== expectedAssetNames.size
    || [...remote.keys()].some((name) => !expectedAssetNames.has(name))
  ) {
    throw new Error(
      "GitHub release assets do not match the exact reviewed asset matrix.",
    );
  }
  return {
    assetCount: remote.size,
    releaseUrl: release.url,
    signingDurationsMs,
    platformAssetCounts: Object.fromEntries(
      Object.entries(inventories).map(([platform, inventory]) => [
        platform,
        inventory.assets.length,
      ]),
    ),
  };
}

export function finalizationDecision(_verification, release) {
  if (release.isPrerelease !== true) {
    throw new Error(
      "Desktop release must remain a prerelease during finalization.",
    );
  }
  if (release.isDraft === true) return "publish";
  if (release.isDraft === false) return "already-finalized";
  throw new Error("GitHub release draft state is invalid.");
}

function assertExpectedIdentity(expected, identity) {
  if (
    expected?.schemaVersion !== 1
    || expected.version !== identity?.version
    || expected.tag !== identity.tag
    || expected.commit !== identity.commit
    || expected.runtimeLockDigest !== identity.runtimeLockDigest
  ) {
    throw new Error(
      "Desktop expected identity or Runtime lock digest is invalid.",
    );
  }
}

function validatePlatformInventory(
  inventory,
  { expected, platform, contract, acceptedRuntimeLockDigests },
) {
  if (
    inventory?.schemaVersion !== 1
    || inventory.platform !== platform
    || inventory.version !== expected.version
    || inventory.tag !== expected.tag
    || inventory.commit !== expected.commit
    || !acceptedRuntimeLockDigests.has(inventory.runtimeLockDigest)
    || !Array.isArray(inventory.assets)
  ) {
    throw new Error(
      `${platform} inventory has a mismatched Runtime lock or release identity.`,
    );
  }
  const names = inventory.assets.map(({ name }) => name);
  if (
    names.length !== contract.assets.length
    || new Set(names).size !== names.length
    || [...names].sort().join("\0") !== [...contract.assets].sort().join("\0")
  ) {
    throw new Error(
      `${platform} inventory does not contain the exact release assets.`,
    );
  }
  for (const asset of inventory.assets) {
    if (
      !asset
      || !Number.isSafeInteger(asset.length)
      || asset.length <= 0
      || !SHA256.test(asset.sha256 ?? "")
      || !SHA512.test(asset.sha512 ?? "")
    ) {
      throw new Error(
        `${platform} inventory contains invalid size, SHA-256, or SHA-512 evidence.`,
      );
    }
  }
}

function validateUpdater({ yaml, platform, version, primaryName, inventory }) {
  let document;
  try {
    document = parseYaml(yaml);
  } catch (error) {
    throw new Error("Electron updater YAML is invalid.", { cause: error });
  }
  const files = document?.files;
  const file =
    Array.isArray(files) && files.length === 1 ? files[0] : undefined;
  const hasTopLevelAdminRights = Object.hasOwn(
    document ?? {},
    "isAdminRightsRequired",
  );
  const invalidAdminRights =
    platform === "windows-x64"
      ? hasTopLevelAdminRights || file?.isAdminRightsRequired !== true
      : hasTopLevelAdminRights
        || Object.hasOwn(file ?? {}, "isAdminRightsRequired");
  if (invalidAdminRights) {
    throw new Error(
      `Electron updater YAML has invalid ${platform} admin-rights metadata.`,
    );
  }
  const expected = inventory.assets.find(({ name }) => name === primaryName);
  if (
    document?.version !== version
    || !file
    || !expected
    || file.url !== primaryName
    || file.size !== expected.length
    || file.sha512 !== expected.sha512
    || document.path !== primaryName
    || document.sha512 !== expected.sha512
  ) {
    throw new Error(
      `Electron updater YAML does not match ${primaryName}, size, or SHA-512.`,
    );
  }
}

function validateWindowsEvidence({
  provenance,
  authenticode,
  expected,
  identity,
  acceptedRuntimeLockDigests,
}) {
  const probe = provenance?.signingProbe;
  const generatedAt = Date.parse(probe?.generatedAt ?? "");
  const completedAt = Date.parse(provenance?.completedAt ?? "");
  const notAfter = Date.parse(probe?.certificate?.notAfter ?? "");
  const expectedThumbprint = identity?.thumbprint?.toUpperCase();
  if (
    !/^[0-9A-F]{40}$/u.test(expectedThumbprint ?? "")
    || typeof identity?.publisher !== "string"
    || identity.publisher.length === 0
    || !hasExactFields(provenance, [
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
    || provenance?.schemaVersion !== 2
    || provenance.version !== expected.version
    || provenance.workbenchCommit !== expected.commit
    || provenance.platform !== "win32"
    || provenance.architecture !== "x64"
    || !COMMIT.test(provenance.runtimeSourceCommit ?? "")
    || !COMMIT.test(provenance.codexRevision ?? "")
    || !acceptedRuntimeLockDigests.has(provenance.runtimeLockDigest)
    || probe?.schemaVersion !== 1
    || probe.certificate?.hasPrivateKey !== true
    || probe.certificate?.thumbprint?.toUpperCase() !== expectedThumbprint
    || probe.certificate?.publisher !== identity?.publisher
    || probe.signature?.status !== "Valid"
    || probe.signature?.thumbprint?.toUpperCase() !== expectedThumbprint
    || probe.signature?.publisher !== identity?.publisher
    || typeof probe.signature?.timestampSubject !== "string"
    || probe.signature.timestampSubject.length === 0
    || probe.signature?.digestAlgorithm?.toLowerCase() !== "sha256"
    || !Number.isFinite(generatedAt)
    || !Number.isFinite(completedAt)
    || !Number.isFinite(notAfter)
    || completedAt < generatedAt
    || notAfter <= completedAt
  ) {
    throw new Error(
      "Windows Authenticode provenance or Runtime lock evidence is invalid.",
    );
  }
  const required = [
    "Cata.exe",
    "Cata Launcher.exe",
    "Cata Process Supervisor.exe",
  ];
  validateAuthenticodeReport(authenticode, identity ?? {});
  for (const requiredPath of required) {
    if (
      authenticode.files.filter(
        ({ path: filePath }) => filePath === requiredPath,
      ).length !== 1
    ) {
      throw new Error(
        `Windows Authenticode report is incomplete or ambiguous: ${requiredPath}.`,
      );
    }
  }
  if (
    !Array.isArray(provenance.files)
    || provenance.files.length !== WINDOWS_PROVENANCE_PATHS.length
  ) {
    throw new Error(
      "Windows build provenance must contain the exact ten installed files, including Cata Process Supervisor.exe and the Electron ffmpeg recovery pair.",
    );
  }
  const seen = new Set();
  for (const [index, file] of provenance.files.entries()) {
    if (
      !hasExactFields(file, ["length", "path", "sha256"])
      || file.path !== WINDOWS_PROVENANCE_PATHS[index]
      || seen.has(file.path)
      || !Number.isSafeInteger(file.length)
      || file.length < 1
      || !SHA256.test(file.sha256 ?? "")
    ) {
      throw new Error(
        "Windows build provenance file order, length, or SHA-256 is invalid.",
      );
    }
    seen.add(file.path);
  }
  const primaryFfmpeg = provenance.files[3];
  const backupFfmpeg = provenance.files[4];
  if (
    primaryFfmpeg.length !== LOCKED_FFMPEG.length
    || primaryFfmpeg.sha256 !== LOCKED_FFMPEG.sha256
    || backupFfmpeg.length !== LOCKED_FFMPEG.length
    || backupFfmpeg.sha256 !== LOCKED_FFMPEG.sha256
    || primaryFfmpeg.length !== backupFfmpeg.length
    || primaryFfmpeg.sha256 !== backupFfmpeg.sha256
  ) {
    throw new Error(
      "Windows Electron ffmpeg recovery pair does not match the official recovery lock.",
    );
  }
  return completedAt - generatedAt;
}

function hasExactFields(value, fields) {
  return (
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0")
  );
}

function validateMacEvidence({
  evidence,
  expected,
  identity,
  acceptedRuntimeLockDigests,
}) {
  const accepted = (value) =>
    value?.status === "Accepted"
    && typeof value.id === "string"
    && value.id.length > 0
    && value.stapled === true;
  const startedAt = Date.parse(evidence?.startedAt ?? "");
  const completedAt = Date.parse(evidence?.completedAt ?? "");
  if (
    evidence?.schemaVersion !== 1
    || evidence.version !== expected.version
    || evidence.workbenchCommit !== expected.commit
    || evidence.platform !== "darwin"
    || evidence.architecture !== "arm64"
    || !acceptedRuntimeLockDigests.has(evidence.runtimeLockDigest)
    || evidence.teamId !== identity?.teamId
    || evidence.applicationIdentity !== identity?.applicationIdentity
    || evidence.developerIdVerified !== true
    || evidence.gatekeeperVerified !== true
    || !Number.isFinite(startedAt)
    || !Number.isFinite(completedAt)
    || completedAt < startedAt
    || !accepted(evidence.notarization?.dmg)
  ) {
    throw new Error(
      "macOS Developer ID, notarization, or stapling evidence is invalid.",
    );
  }
  return completedAt - startedAt;
}

function uniqueRemoteAssets(assets) {
  const selected = new Map();
  for (const asset of assets) {
    if (
      !asset
      || typeof asset.name !== "string"
      || selected.has(asset.name)
      || !Number.isSafeInteger(asset.size)
      || asset.size <= 0
      || !/^sha256:[0-9a-f]{64}$/u.test(asset.digest ?? "")
    ) {
      throw new Error(
        "GitHub release asset metadata is invalid or lacks SHA-256.",
      );
    }
    selected.set(asset.name, asset);
  }
  return selected;
}

function requiredSmallFile(files, name, platform = "release") {
  const value = files?.[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${platform} required small evidence is missing: ${name}.`);
  }
  return value;
}

function assertRemoteBytes(remote, name, bytes) {
  const selected = remote.get(name);
  if (
    !selected
    || selected.size !== Buffer.byteLength(bytes)
    || selected.digest
      !== `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  ) {
    throw new Error(
      `GitHub SHA-256 or size does not match downloaded evidence: ${name}.`,
    );
  }
}

function deepEqual(left, right) {
  return JSON.stringify(sortValue(left)) === JSON.stringify(sortValue(right));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, sortValue(child)]),
  );
}

function runtimeLockDigests(identity) {
  const values = identity?.acceptedRuntimeLockDigests ?? [
    identity?.runtimeLockDigest,
  ];
  if (
    !Array.isArray(values)
    || values.length === 0
    || values.some((value) => !SHA256.test(value ?? ""))
    || !values.includes(identity?.runtimeLockDigest)
  ) {
    throw new Error("Accepted Runtime lock digests are invalid.");
  }
  return new Set(values);
}

async function runCli() {
  const started = Date.now();
  const tag = argument("--tag");
  const commit = argument("--commit");
  const releaseStatus =
    argument("--release-status") || "cross-platform-complete";
  const windowsPublisher = argument("--windows-publisher");
  const windowsThumbprint = argument("--windows-thumbprint")?.toUpperCase();
  const { version } = JSON.parse(
    await readFile(
      path.join(repoRoot, "apps", "desktop", "package.json"),
      "utf8",
    ),
  );
  const runtimeLockBytes = await readFile(
    path.join(repoRoot, "runtime", "desktop-runtime.lock.json"),
  );
  const runtimeLockDigest = desktopRuntimeLockDigest(runtimeLockBytes);
  const acceptedRuntimeLockDigests = [
    ...desktopRuntimeLockDigestVariants(runtimeLockBytes),
  ];
  const expected = expectedDesktopRelease({
    version,
    tag,
    commit,
    runtimeLockDigest,
    releaseStatus,
  });
  const release = await ghJson([
    "release",
    "view",
    tag,
    "--json",
    "assets,isDraft,isPrerelease,tagName,targetCommitish,url",
  ]);
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-release-finalize-"),
  );
  try {
    const names = [
      "desktop-release-expected.json",
      ...Object.values(expected.platforms).flatMap(
        ({ inventory, evidence, updater }) => [
          inventory,
          ...evidence,
          ...updater.filter((name) => name.endsWith(".yml")),
        ],
      ),
    ];
    for (const name of [...new Set(names)]) {
      await gh([
        "release",
        "download",
        tag,
        "--pattern",
        name,
        "--dir",
        temporary,
      ]);
    }
    const smallFiles = Object.fromEntries(
      await Promise.all(
        [...new Set(names)].map(async (name) => [
          name,
          await readFile(path.join(temporary, name), "utf8"),
        ]),
      ),
    );
    const verification = validateDesktopReleaseForFinalization({
      expected,
      release,
      smallFiles,
      expectedIdentity: {
        version,
        tag,
        commit,
        runtimeLockDigest,
        acceptedRuntimeLockDigests,
      },
      windowsIdentity: {
        publisher: windowsPublisher,
        thumbprint: windowsThumbprint,
      },
      macIdentity: {
        teamId: "7N3UL8HT6W",
        applicationIdentity:
          "Developer ID Application: Shanghai Ruijianzi YuanTechnology Co., Ltd (7N3UL8HT6W)",
      },
    });
    const decision = finalizationDecision(verification, release);
    if (decision === "publish") {
      await gh(["release", "edit", tag, "--draft=false", "--prerelease"]);
    }
    await writeSummary({
      decision,
      verification,
      elapsedMs: Date.now() - started,
    });
    process.stdout.write(
      `${JSON.stringify({ finalized: true, decision, ...verification })}\n`,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export function createGitHubCommandRunner({
  execute,
  repository = RELEASE_REPOSITORY,
}) {
  if (typeof execute !== "function") {
    throw new TypeError("GitHub command runner requires an execute callback.");
  }
  return async (args) => {
    const result = await retryGitHubCommand({
      execute: () => execute([...args, "--repo", repository]),
    });
    if (result.status !== 0) {
      throw new Error(
        result.stderr?.trim() || "GitHub release command failed.",
      );
    }
    return result;
  };
}

const gh = createGitHubCommandRunner({
  execute: (args) =>
    spawnSync("gh", args, {
      cwd: repoRoot,
      encoding: "utf8",
    }),
});

async function ghJson(args) {
  return JSON.parse((await gh(args)).stdout);
}

async function writeSummary({ decision, verification, elapsedMs }) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const warning =
    elapsedMs > 10 * 60_000 ? " ⚠️ migration budget exceeded" : "";
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "## Desktop GitHub finalization",
      "",
      `- Decision: \`${decision}\``,
      `- Verified existing immutable assets: ${verification.assetCount}`,
      ...Object.entries(verification.signingDurationsMs).map(
        ([platform, duration]) =>
          `- ${platform} signing/notarization duration: ${(duration / 60000).toFixed(1)}m`,
      ),
      `- Phase duration: ${(elapsedMs / 1000).toFixed(1)}s${warning}`,
      `- Recovery: rerun this finalizer; it never rewrites assets, tag, title, or notes.`,
      `- Release: ${verification.releaseUrl}`,
      "",
    ].join("\n"),
    "utf8",
  );
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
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
