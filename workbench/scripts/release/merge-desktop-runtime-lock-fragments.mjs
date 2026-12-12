#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES,
  DESKTOP_RUNTIME_FILE_COUNT_MAX,
  DESKTOP_RUNTIME_PUBLIC_BASE_URL,
  DESKTOP_RUNTIME_UNPACKED_MAX_BYTES,
  desktopRuntimeComponentSetId,
  desktopRuntimeObjectKey,
  fetchDesktopRuntimeCoordinationFragments,
  verifyPublishedDesktopRuntimeLock,
} from "./desktop-runtime-oss.mjs";

const SHA40 = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const REQUIRED = new Map([
  ["darwin-arm64", new Set(["funasr"])],
  ["windows-x64", new Set(["funasr"])],
]);
const CLIENT_FIELDS = [
  "name", "contentId", "url", "length", "sha256", "manifestSha256", "fileCount",
  "unpackedLength",
];

export async function mergeDesktopRuntimeLockFragments({
  baseLock,
  fragments,
  requiredPlatforms = ["darwin-arm64", "windows-x64"],
  workflowCommit,
  recoverMissingComponentUrl = false,
  fetchImpl = fetch,
}) {
  validateBaseLock(baseLock);
  if (!SHA40.test(workflowCommit ?? "") || !Array.isArray(fragments)) {
    throw new Error("desktop Runtime fragment workflow identity is invalid");
  }
  const platforms = [...new Set(requiredPlatforms)].sort();
  if (platforms.length === 0 || platforms.some((platform) => !REQUIRED.has(platform))) {
    throw new Error("desktop Runtime fragment platform set is invalid");
  }

  const selected = new Map(platforms.map((platform) => [platform, new Map()]));
  for (const sourceFragment of fragments) {
    const fragment = recoverMissingComponentUrl
      ? recoverFragmentComponentUrl(sourceFragment)
      : sourceFragment;
    validateFragment(fragment, workflowCommit, selected);
    const platformFragments = selected.get(fragment.platform);
    if (platformFragments.has(fragment.component.name)) {
      throw new Error(`desktop Runtime component fragment is duplicated: ${fragment.platform}/${fragment.component.name}`);
    }
    platformFragments.set(fragment.component.name, fragment);
  }
  if (fragments.length === 0) throw new Error("desktop Runtime component fragments are missing");

  const lock = {
    schemaVersion: 3,
    published: true,
    signingKeyId: baseLock.signingKeyId,
    signingPublicKeyPem: baseLock.signingPublicKeyPem,
    platforms: {},
  };
  const provenancePlatforms = {};
  const verificationEvidence = {};
  for (const platform of platforms) {
    const expected = REQUIRED.get(platform);
    const found = selected.get(platform);
    if (found.size !== expected.size || [...expected].some((name) => !found.has(name))) {
      throw new Error(`${platform} desktop Runtime component fragments are incomplete`);
    }
    const platformFragments = [...found.values()]
      .sort((left, right) => left.component.name.localeCompare(right.component.name, "en"));
    const components = platformFragments.map(({ component }) => Object.fromEntries(
      CLIENT_FIELDS.map((field) => [field, component[field]]),
    ));
    lock.platforms[platform] = {
      componentSetId: desktopRuntimeComponentSetId({
        platform, components, identityVersion: 2,
      }),
      components,
    };
    provenancePlatforms[platform] = {
      schemaVersion: 2,
      platform,
      components: platformFragments.map(({ component }) => ({
        name: component.name,
        contentId: component.contentId,
        inputFingerprint: component.inputFingerprint,
        sourceIdentity: component.sourceIdentity,
      })),
    };
    verificationEvidence[platform] = Object.fromEntries(platformFragments.map(({ component }) => [
      component.name,
      component.verificationEvidence,
    ]));
  }

  await verifyPublishedDesktopRuntimeLock(lock, { requiredPlatforms: platforms, fetchImpl });
  const lockDigest = createHash("sha256").update(pretty(lock), "utf8").digest("hex");
  return {
    lock,
    provenance: {
      schemaVersion: 2,
      workflowCommit,
      lockDigest,
      platforms: provenancePlatforms,
      verificationEvidence,
    },
  };
}

function recoverFragmentComponentUrl(fragment) {
  const component = fragment?.component;
  if (!component || typeof component !== "object" || Array.isArray(component)
    || "url" in component || !SHA256.test(component.contentId ?? "")) {
    return fragment;
  }
  try {
    const objectKey = desktopRuntimeObjectKey({
      platform: fragment.platform,
      component: component.name,
      contentId: component.contentId,
      archiveSha256: component.sha256,
      filename: `${component.sha256}.zip`,
    });
    return {
      ...fragment,
      component: {
        ...component,
        url: `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`,
      },
    };
  } catch {
    return fragment;
  }
}

function validateBaseLock(lock) {
  if (!exact(lock, ["schemaVersion", "published", "signingKeyId", "signingPublicKeyPem", "platforms"])
    || ![2, 3].includes(lock.schemaVersion) || typeof lock.published !== "boolean"
    || typeof lock.signingKeyId !== "string" || lock.signingKeyId.length === 0
    || typeof lock.signingPublicKeyPem !== "string" || lock.signingPublicKeyPem.length === 0
    || !lock.platforms || typeof lock.platforms !== "object" || Array.isArray(lock.platforms)) {
    throw new Error("desktop Runtime base lock is invalid");
  }
}

function validateFragment(fragment, workflowCommit, selected) {
  if (!exact(fragment, [
    "schemaVersion", "workflowCommit", "platform", "component",
  ]) || fragment.schemaVersion !== 2 || fragment.workflowCommit !== workflowCommit
    || !selected.has(fragment.platform)) {
    throw new Error("desktop Runtime component fragment workflow/platform identity is invalid");
  }
  const component = fragment.component;
  if (!exact(component, [
    "name", "inputFingerprint", "sourceIdentity", "published", "verificationEvidence",
    ...CLIENT_FIELDS.filter((field) => field !== "name"),
  ]) || !REQUIRED.get(fragment.platform).has(component.name)
    || !SHA256.test(component.inputFingerprint ?? "") || !SHA256.test(component.sourceIdentity ?? "")
    || component.published !== true || !SHA256.test(component.contentId ?? "")
    || !SHA256.test(component.sha256 ?? "") || component.manifestSha256 !== component.contentId
    || typeof component.url !== "string" || !Number.isSafeInteger(component.length) || component.length <= 0
    || component.length > DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES
    || !Number.isSafeInteger(component.fileCount) || component.fileCount <= 0
    || component.fileCount > DESKTOP_RUNTIME_FILE_COUNT_MAX
    || !Number.isSafeInteger(component.unpackedLength) || component.unpackedLength <= 0
    || component.unpackedLength > DESKTOP_RUNTIME_UNPACKED_MAX_BYTES) {
    throw new Error("desktop Runtime component fragment is invalid or unpublished");
  }
  const evidence = component.verificationEvidence;
  if (!exact(evidence, [
    "schemaVersion", "platform", "component", "contentId", "archiveSha256", "fileCount",
    "unpackedLength", "kind", "verified",
  ]) || evidence.schemaVersion !== 1 || evidence.platform !== fragment.platform
    || evidence.component !== component.name || evidence.contentId !== component.contentId
    || evidence.archiveSha256 !== component.sha256 || evidence.fileCount !== component.fileCount
    || evidence.unpackedLength !== component.unpackedLength
    || evidence.kind !== "data-only" || evidence.verified !== true) {
    throw new Error(`desktop Runtime component verification evidence is invalid: ${fragment.platform}/${component.name}`);
  }
}

function exact(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

function pretty(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function readFragments(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await readFragments(candidate));
    else if (entry.isFile() && entry.name.endsWith(".json")) {
      result.push(JSON.parse(await readFile(candidate, "utf8")));
    }
  }
  return result;
}

async function atomicWrite(filePath, value) {
  const target = path.resolve(filePath);
  const temporary = `${target}.tmp-${process.pid}`;
  await writeFile(temporary, pretty(value), { encoding: "utf8", mode: 0o600 });
  await rename(temporary, target);
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const baseLockPath = argument("--base-lock");
  const fragmentsDirectory = argument("--fragments-dir");
  const outputLock = argument("--output-lock");
  const outputProvenance = argument("--output-provenance");
  const workflowCommit = argument("--workflow-commit");
  const fetchCoordination = process.argv.includes("--fetch-coordination");
  const recoverMissingComponentUrl = process.argv.includes("--recover-missing-component-url");
  if (!baseLockPath || !outputLock || !outputProvenance || !workflowCommit
    || Boolean(fragmentsDirectory) === fetchCoordination) {
    throw new Error("--base-lock, exactly one fragment source, --output-lock, --output-provenance, and --workflow-commit are required");
  }
  if (fragmentsDirectory && !(await stat(fragmentsDirectory)).isDirectory()) {
    throw new Error("fragment path is not a directory");
  }
  const result = await mergeDesktopRuntimeLockFragments({
    baseLock: JSON.parse(await readFile(path.resolve(baseLockPath), "utf8")),
    fragments: fetchCoordination
      ? await fetchDesktopRuntimeCoordinationFragments({ workflowCommit })
      : await readFragments(path.resolve(fragmentsDirectory)),
    workflowCommit,
    recoverMissingComponentUrl,
  });
  await atomicWrite(outputLock, result.lock);
  await atomicWrite(outputProvenance, result.provenance);
  process.stdout.write(`${JSON.stringify({ lockDigest: result.provenance.lockDigest })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "fragment merge failed"}\n`);
    process.exitCode = 1;
  });
}
