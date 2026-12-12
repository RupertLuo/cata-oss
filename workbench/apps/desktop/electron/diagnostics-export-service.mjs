// Boundary: Main-owned collection and local self-service publication orchestration.

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";

import { analyzeBundleBytes } from "./diagnostics-analyzer.mjs";
import {
  canonicalDiagnosticsJson,
  DIAGNOSTICS_BUNDLE_SCHEMA_VERSION,
  LOCAL_DIAGNOSTICS_HISTORY_MODULE,
  LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION,
} from "./observability-contract.mjs";
import { publishLocalDiagnosticsExport } from "./diagnostics-self-service.mjs";

const INCOMPLETE_MARKER = ".catalyst-publication.incomplete";
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const MAX_RETAINED_COLLECTIONS = 16;
const PRIVATE_TEMPORARY_DIRECTORY = "catalyst-workbench-diagnostics";
const temporaryCollectionAdmissions = new Map();
let collectionAdmissionQueue = Promise.resolve();

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function bindTemporaryRoot(candidate) {
  const requested = path.resolve(candidate);
  const canonical = await realpath(requested);
  const handle = await open(
    canonical,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = await handle.stat();
    const named = await lstat(canonical);
    if (!opened.isDirectory() || !named.isDirectory() || named.isSymbolicLink()
      || !sameIdentity(opened, named)) throw new Error("Temporary root must be a stable directory.");
    return {
      canonical,
      handle,
      identity: { dev: opened.dev, ino: opened.ino },
      requested,
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function assertTemporaryRoot(bound, { checkRequested = true } = {}) {
  const [opened, named, requestedCanonical] = await Promise.all([
    bound.handle.stat(),
    lstat(bound.canonical),
    checkRequested ? realpath(bound.requested) : Promise.resolve(bound.canonical),
  ]);
  if (!opened.isDirectory() || !named.isDirectory() || named.isSymbolicLink()
    || requestedCanonical !== bound.canonical
    || !sameIdentity(opened, bound.identity) || !sameIdentity(named, bound.identity)) {
    throw new Error("Temporary root changed during diagnostics collection.");
  }
}

async function assertOwnedCollection(directory, identity) {
  const current = await lstat(directory);
  if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, identity)) {
    throw new Error("Temporary diagnostics collection changed identity.");
  }
}

export async function prepareDiagnosticsTemporaryRoot(temporaryParent) {
  if (typeof temporaryParent !== "string" || !path.isAbsolute(temporaryParent)) {
    throw new TypeError("Diagnostics temporary parent must be an absolute path.");
  }
  const parent = await bindTemporaryRoot(temporaryParent);
  let child = null;
  try {
    const candidate = path.join(parent.canonical, PRIVATE_TEMPORARY_DIRECTORY);
    try {
      await mkdir(candidate, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    await assertTemporaryRoot(parent);
    const named = await lstat(candidate);
    if (!named.isDirectory() || named.isSymbolicLink()
      || (process.platform !== "win32" && (named.mode & 0o077) !== 0)) {
      throw new Error("Diagnostics temporary root must be a private directory.");
    }
    child = await bindTemporaryRoot(candidate);
    if (path.dirname(child.canonical) !== parent.canonical
      || !sameIdentity(named, child.identity)) {
      throw new Error("Diagnostics temporary root escaped its private parent.");
    }
    await assertTemporaryRoot(parent);
    return child.canonical;
  } finally {
    await child?.handle.close();
    await parent.handle.close();
  }
}

async function writeOwnershipMarker(file) {
  const handle = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(randomUUID());
    await handle.sync();
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1) throw new Error("Collection marker is unsafe.");
    const linked = await lstat(file);
    if (!linked.isFile() || linked.isSymbolicLink() || linked.nlink !== 1
      || !sameIdentity(opened, linked)) throw new Error("Collection marker changed while opening.");
    return { dev: opened.dev, ino: opened.ino };
  } finally {
    await handle.close();
  }
}

async function assertCollectionCapacity(root) {
  await assertTemporaryRoot(root);
  let retained = 0;
  let inspected = 0;
  const directory = await opendir(root.canonical);
  for await (const entry of directory) {
    if (inspected >= MAX_RETAINED_COLLECTIONS) {
      throw new Error("Temporary diagnostics root inspection limit was exceeded.");
    }
    inspected += 1;
    if (!entry.name.startsWith("catalyst-local-diagnosis-") || !entry.isDirectory()) {
      throw new Error("Temporary diagnostics root contains unexpected entries.");
    }
    retained += 1;
    if (retained >= MAX_RETAINED_COLLECTIONS) {
      throw new Error("Temporary diagnostics collection capacity is exhausted; retained evidence requires manual review.");
    }
  }
  await assertTemporaryRoot(root);
}

async function serializeCollectionAdmission(task) {
  const previous = collectionAdmissionQueue;
  let release;
  collectionAdmissionQueue = new Promise((resolve) => { release = resolve; });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

function reserveTemporaryCollectionAdmission(temporaryRoot) {
  const key = path.resolve(temporaryRoot);
  const current = temporaryCollectionAdmissions.get(key) ?? 0;
  if (current >= MAX_RETAINED_COLLECTIONS) {
    throw new Error("Temporary diagnostics collection capacity is exhausted; retained evidence requires manual review.");
  }
  temporaryCollectionAdmissions.set(key, current + 1);
  return () => {
    const remaining = (temporaryCollectionAdmissions.get(key) ?? 1) - 1;
    if (remaining === 0) temporaryCollectionAdmissions.delete(key);
    else temporaryCollectionAdmissions.set(key, remaining);
  };
}

function subjectBuild(environment) {
  return {
    agentRuntimeVersion: environment.agentRuntimeVersion ?? null,
    appVersion: environment.appVersion,
    buildCommit: environment.buildCommit ?? null,
    localBackendVersion: environment.localBackendVersion ?? null,
    protocolVersion: environment.protocolVersion ?? null,
  };
}

export function createCollectionManifest({
  bundle,
  bundleBytes,
  localHistoryBytes,
  analysis,
  now,
  collectionId,
}) {
  if (analysis?.classification !== "valid" || analysis.completeness === "insufficient") {
    throw new TypeError("Insufficient core diagnostic evidence cannot form a collection.");
  }
  const createdAtMs = now();
  const eventRange = bundle.manifest.eventTimeRange;
  return {
    artifactType: "diagnostics-collection",
    authority: { confirmedBy: "os-operator", owner: "electron-main", scope: "machine" },
    collectionId: collectionId(),
    createdAtMs,
    modules: [
      {
        bytes: bundleBytes.length,
        loss: analysis.completeness === "complete" ? "none" : "reported",
        moduleId: "observability-bundle-v2",
        schemaVersion: DIAGNOSTICS_BUNDLE_SCHEMA_VERSION,
        sha256: sha256(bundleBytes),
        status: "present",
      },
      {
        bytes: localHistoryBytes.length,
        loss: "unknown",
        moduleId: LOCAL_DIAGNOSTICS_HISTORY_MODULE,
        schemaVersion: LOCAL_DIAGNOSTICS_HISTORY_SCHEMA_VERSION,
        sha256: sha256(localHistoryBytes),
        status: "present",
      },
    ],
    requestedProfile: "bundle-v2-analysis",
    schemaVersion: 1,
    subjectBuild: subjectBuild(bundle.manifest.environment),
    window: eventRange ?? { startMs: createdAtMs, endMs: createdAtMs },
  };
}

export async function exportLocalDiagnosis({
  temporaryRoot,
  collectBundle,
  chooseOutputPath,
  analyzerBuildProvenance = null,
  now = Date.now,
  collectionId = randomUUID,
} = {}) {
  if (typeof temporaryRoot !== "string" || !path.isAbsolute(temporaryRoot)
    || typeof collectBundle !== "function"
    || typeof chooseOutputPath !== "function") {
    throw new TypeError("Local diagnosis export dependencies are invalid.");
  }
  const releaseAdmission = reserveTemporaryCollectionAdmission(temporaryRoot);
  let retainedCollection = false;
  let root = null;
  let staging = null;
  let stagingIdentity = null;
  try {
    root = await bindTemporaryRoot(temporaryRoot);
    staging = path.join(root.canonical, `catalyst-local-diagnosis-${randomUUID()}`);
    await serializeCollectionAdmission(async () => {
      await assertCollectionCapacity(root);
      await assertTemporaryRoot(root);
      await mkdir(staging, { mode: 0o700 });
      retainedCollection = true;
      const reserved = await lstat(staging);
      if (!reserved.isDirectory() || reserved.isSymbolicLink()) {
        throw new Error("Temporary diagnostics collection reservation is unsafe.");
      }
      stagingIdentity = { dev: reserved.dev, ino: reserved.ino };
      await writeOwnershipMarker(path.join(staging, INCOMPLETE_MARKER));
    });
    const collected = await collectBundle();
    if (collected?.status !== "collected") return collected ?? {
      status: "failed", code: "diagnostics_export_failed",
    };
    await assertTemporaryRoot(root);
    await assertOwnedCollection(staging, stagingIdentity);
    const bundleBytes = collected.bundleBytes;
    const localHistoryBytes = collected.localHistoryBytes;
    if (!Buffer.isBuffer(bundleBytes)
      || bundleBytes.length === 0
      || bundleBytes.length > MAX_BUNDLE_BYTES
      || !Buffer.isBuffer(localHistoryBytes)
      || localHistoryBytes.length === 0
      || localHistoryBytes.length > MAX_BUNDLE_BYTES) {
      return { status: "failed", code: "diagnostics_export_failed" };
    }
    const bundle = JSON.parse(bundleBytes.toString("utf8"));
    const analyzed = analyzeBundleBytes(bundleBytes, {
      buildProvenance: analyzerBuildProvenance,
    });
    if (analyzed.analysis.classification !== "valid"
      || analyzed.analysis.completeness === "insufficient") {
      return { status: "failed", code: "diagnostics_export_failed" };
    }
    const manifest = createCollectionManifest({
      bundle, bundleBytes, localHistoryBytes, analysis: analyzed.analysis, now, collectionId,
    });
    const outputPath = await chooseOutputPath({ collectionId: manifest.collectionId });
    if (outputPath === null) return { status: "cancelled" };
    await publishLocalDiagnosticsExport({
      outputPath,
      bundleBytes,
      localHistoryBytes,
      analysisBytes: analyzed.analysisBytes,
      collectionManifestBytes: canonicalDiagnosticsJson(manifest),
      summaryBytes: analyzed.summaryBytes,
    });
    return { status: "exported" };
  } finally {
    if (!retainedCollection) releaseAdmission();
    await root?.handle.close();
  }
}
