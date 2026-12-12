#!/usr/bin/env node

import OSS from "ali-oss";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  assertDesktopRuntimeBucketSupportsImmutableWrites,
  DESKTOP_RUNTIME_OSS_BUCKET,
  DESKTOP_RUNTIME_PUBLIC_BASE_URL,
  desktopRuntimeObjectKey,
  planDesktopRuntimeObjects,
  publishDesktopRuntimeCoordinationFragment,
  publishDesktopRuntimeObject,
  redactDesktopRuntimeSecrets,
  validateDesktopRuntimeOssEnvironment,
  validatePublishedDesktopRuntimeLock,
  verifyPublicDesktopRuntimeObject,
  verifyPublishedDesktopRuntimeLock,
} from "./desktop-runtime-oss.mjs";
import {
  prepareDataOnlyRuntimeComponentEvidence,
} from "./desktop-runtime-component-evidence.mjs";

const SHA256 = /^[0-9a-f]{64}$/u;
const SHA40 = /^[0-9a-f]{40}$/u;
const CLIENT_COMPONENT_FIELDS = [
  "name", "contentId", "url", "length", "sha256", "manifestSha256", "fileCount",
  "unpackedLength",
];

export async function publishDesktopRuntimeComponent({
  platform,
  component,
  decision,
  inputFingerprint,
  sourceIdentity,
  workflowCommit,
  activeLock,
  activeProvenance,
  plannedObject,
  client,
  fetchImpl = fetch,
  verifyBuildEvidence,
}) {
  validateFragmentInputs({
    platform, component, decision, inputFingerprint, sourceIdentity, workflowCommit,
  });
  if (!client) throw new Error("OSS client is required for component publication");

  let published;
  let verificationEvidence;
  if (decision === "reuse") {
    validatePublishedDesktopRuntimeLock(activeLock, { requiredPlatforms: [platform] });
    if (typeof client.head !== "function") {
      throw new Error("OSS client cannot authenticate reusable component metadata");
    }
    const activePlatform = activeProvenance?.platforms?.[platform];
    if (!exact(activePlatform, ["schemaVersion", "platform", "components"])
      || activePlatform.schemaVersion !== 2 || activePlatform.platform !== platform
      || !Array.isArray(activePlatform.components)) {
      throw new Error(`${platform}/${component} reusable component provenance is invalid`);
    }
    const selected = activeLock?.platforms?.[platform]?.components?.find(
      (candidate) => candidate.name === component,
    );
    const provenance = activePlatform.components.find(
      (candidate) => candidate.name === component,
    );
    verificationEvidence = activeProvenance?.verificationEvidence?.[platform]?.[component];
    if (!selected || provenance?.contentId !== selected.contentId
      || provenance.inputFingerprint !== inputFingerprint
      || provenance.sourceIdentity !== sourceIdentity
      || !validVerificationEvidence({
        platform, component, published: selected, evidence: verificationEvidence,
      })) {
      throw new Error(`${platform}/${component} reusable component provenance is invalid`);
    }
    const objectKey = desktopRuntimeObjectKey({
      platform,
      component,
      contentId: selected.contentId,
      archiveSha256: selected.sha256,
      filename: `${selected.sha256}.zip`,
    });
    if (selected.url !== `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`) {
      throw new Error(`${platform}/${component} reusable component URL is not immutable`);
    }
    await client.head(objectKey);
    await verifyPublicDesktopRuntimeObject({
      publicUrl: selected.url,
      length: selected.length,
      sha256: selected.sha256,
      contentType: "application/zip",
      cacheControl: "public,max-age=31536000,immutable",
    }, { fetchImpl });
    published = selected;
  } else {
    if (!plannedObject || plannedObject.name !== component
      || plannedObject.inputFingerprint !== inputFingerprint
      || plannedObject.sourceIdentity !== sourceIdentity) {
      throw new Error(`${platform}/${component} planned build object is invalid`);
    }
    if (typeof verifyBuildEvidence !== "function") {
      throw new Error("component build signature evidence verifier is required");
    }
    verificationEvidence = await verifyBuildEvidence(plannedObject);
    if (!validVerificationEvidence({
      platform, component, published: plannedObject, evidence: verificationEvidence,
    })) {
      throw new Error(`${platform}/${component} verification evidence is invalid`);
    }
    published = await publishDesktopRuntimeObject(plannedObject, { client, fetchImpl });
  }

  return {
    schemaVersion: 2,
    workflowCommit,
    platform,
    component: {
      name: component,
      inputFingerprint,
      sourceIdentity,
      published: true,
      verificationEvidence: structuredClone(verificationEvidence),
      ...Object.fromEntries(CLIENT_COMPONENT_FIELDS
        .filter((field) => field !== "name")
        .map((field) => [
          field,
          field === "url" ? (published.url ?? published.publicUrl) : published[field],
        ])),
    },
  };
}

function exact(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

export async function verifyCompleteLock(lock, { fetchImpl = fetch } = {}) {
  await verifyPublishedDesktopRuntimeLock({ ...lock, published: true }, { fetchImpl });
}

function validateFragmentInputs({
  platform,
  component,
  decision,
  inputFingerprint,
  sourceIdentity,
  workflowCommit,
}) {
  const allowed = new Set(["funasr"]);
  if (!["windows-x64", "darwin-arm64"].includes(platform)) {
    throw new Error("desktop Runtime component fragment inputs are invalid");
  }
  if (!allowed?.has(component) || !new Set(["reuse", "build"]).has(decision)
    || !SHA256.test(inputFingerprint ?? "") || !SHA256.test(sourceIdentity ?? "")
    || !SHA40.test(workflowCommit ?? "")) {
    throw new Error("desktop Runtime component fragment inputs are invalid");
  }
}

function validVerificationEvidence({ platform, component, published, evidence }) {
  return exact(evidence, [
    "schemaVersion", "platform", "component", "contentId", "archiveSha256", "fileCount",
    "unpackedLength", "kind", "verified",
  ]) && evidence.schemaVersion === 1 && evidence.platform === platform
    && evidence.component === component && evidence.contentId === published?.contentId
    && evidence.archiveSha256 === published?.sha256 && evidence.fileCount === published?.fileCount
    && evidence.unpackedLength === published?.unpackedLength
    && evidence.kind === "data-only" && evidence.verified === true;
}

function createOssClient(config) {
  return new OSS({
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    bucket: config.bucket,
    endpoint: config.endpoint,
    secure: true,
    timeout: 30 * 60 * 1_000,
  });
}

async function atomicWriteJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, filePath);
}

async function readJson(filePath) {
  const value = JSON.parse(await readFile(filePath, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`JSON document is invalid: ${filePath}`);
  }
  return value;
}

async function readOptionalJson(filePath, fallback) {
  try {
    return await readJson(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const platform = argument("--platform");
  const component = argument("--component");
  const decision = argument("--decision");
  const inputFingerprint = argument("--input-fingerprint");
  const sourceIdentity = argument("--source-identity");
  const workflowCommit = argument("--workflow-commit");
  const componentsRoot = argument("--components-root");
  const evidenceRoot = argument("--evidence-root");
  const activeLockPath = argument("--active-lock");
  const activeProvenancePath = argument("--active-provenance");
  const fragmentPath = argument("--fragment");
  const publishCoordinationFragment = process.argv.includes("--publish-coordination-fragment");
  if (!platform || !component || !decision || !inputFingerprint || !sourceIdentity
    || !workflowCommit || !activeLockPath || !activeProvenancePath
    || !fragmentPath) {
    throw new Error("component identity, active lock/provenance, and fragment arguments are required");
  }
  if (decision === "build" && !componentsRoot) {
    throw new Error("--components-root is required for a component build");
  }
  const [activeLock, activeProvenance] = await Promise.all([
    readJson(path.resolve(activeLockPath)),
    readOptionalJson(path.resolve(activeProvenancePath), {
      platforms: {}, verificationEvidence: {},
    }),
  ]);
  const ossConfig = validateDesktopRuntimeOssEnvironment(process.env);
  if (ossConfig.bucket !== DESKTOP_RUNTIME_OSS_BUCKET) {
    throw new Error(`CATALYST_OSS_BUCKET must equal ${DESKTOP_RUNTIME_OSS_BUCKET}`);
  }
  const client = createOssClient(ossConfig);
  await assertDesktopRuntimeBucketSupportsImmutableWrites(client, { bucket: ossConfig.bucket });

  let plannedObject;
  let verifyBuildEvidence;
  if (decision === "build") {
    const canonicalRoot = path.resolve(componentsRoot);
    const descriptor = await readJson(path.join(canonicalRoot, "desktop-runtime-components.json"));
    if (descriptor.platform !== platform || descriptor.components?.[0]?.name !== component) {
      throw new Error("single component descriptor differs from its matrix identity");
    }
    [plannedObject] = await planDesktopRuntimeObjects({
      descriptor,
      componentsRoot: canonicalRoot,
      component,
    });
    verifyBuildEvidence = async (object) => {
      const evidence = await prepareDataOnlyRuntimeComponentEvidence({
        object,
        evidenceRoot: path.resolve(evidenceRoot ?? path.join(componentsRoot, ".evidence")),
      });
      return evidence;
    };
  }
  const fragment = await publishDesktopRuntimeComponent({
    platform,
    component,
    decision,
    inputFingerprint,
    sourceIdentity,
    workflowCommit,
    activeLock,
    activeProvenance,
    plannedObject,
    client,
    verifyBuildEvidence,
  });
  await atomicWriteJson(path.resolve(fragmentPath), fragment);
  if (publishCoordinationFragment) {
    await publishDesktopRuntimeCoordinationFragment(fragment, { client });
  }
  process.stdout.write(`${JSON.stringify({
    platform,
    component,
    decision,
    contentId: fragment.component.contentId,
  })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${redactDesktopRuntimeSecrets(error instanceof Error ? error.message : error)}\n`);
    process.exitCode = 1;
  });
}
