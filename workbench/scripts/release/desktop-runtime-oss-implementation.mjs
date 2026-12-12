import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import path from "node:path";

export const DESKTOP_RUNTIME_CACHE_CONTROL = "public,max-age=31536000,immutable";
export const DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DESKTOP_RUNTIME_FILE_COUNT_MAX = 100_000;
export const DESKTOP_RUNTIME_UNPACKED_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const DESKTOP_RUNTIME_OSS_BUCKET = "catalyst-desktop-runtime-prod-hz";
export const DESKTOP_RUNTIME_OSS_ENDPOINT = "oss-cn-hangzhou.aliyuncs.com";
export const DESKTOP_RUNTIME_PUBLIC_BASE_URL =
  `https://${DESKTOP_RUNTIME_OSS_BUCKET}.${DESKTOP_RUNTIME_OSS_ENDPOINT}`;
export const DESKTOP_RUNTIME_LEGACY_OSS_PREFIX = "desktop-runtime/v1";
export const DESKTOP_RUNTIME_OSS_PREFIX = "desktop-runtime/v3";
export const DESKTOP_RUNTIME_WORM_MINIMUM_DAYS = 3650;
export const DESKTOP_RUNTIME_OSS_REGION = "oss-cn-hangzhou";
export const DESKTOP_RUNTIME_PREFLIGHT_CANARY_KEY =
  `${DESKTOP_RUNTIME_OSS_PREFIX}/.preflight/canary-v3.txt`;
export const DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY =
  "catalyst-desktop-runtime-preflight-canary-v3\n";

const METADATA_FETCH_TIMEOUT_MS = 30_000;
const ARCHIVE_FETCH_TIMEOUT_MS = 30 * 60 * 1_000;

const SHA40 = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const PLATFORMS = new Map([
  ["darwin-arm64", new Set(["funasr"])],
  ["windows-x64", new Set(["funasr"])],
]);
const LEGACY_OBJECT_COMPONENTS = new Map([
  ["darwin-arm64", new Set(["python", "pandoc", "node", "funasr"])],
  ["windows-x64", new Set(["python", "pandoc", "node", "powershell", "funasr"])],
]);

export function desktopRuntimeComponentSetId({ platform, components, identityVersion = 1 }) {
  if (!PLATFORMS.has(platform) || !Array.isArray(components) || components.length === 0) {
    throw new Error("desktop Runtime component set identity is invalid");
  }
  if (![1, 2].includes(identityVersion)) {
    throw new Error("desktop Runtime component set identity version is invalid");
  }
  const selected = components.map(({ name, contentId, sha256 }) => {
    if (typeof name !== "string" || !PLATFORMS.get(platform).has(name)
      || !SHA256.test(contentId ?? "")
      || (identityVersion === 2 && !SHA256.test(sha256 ?? ""))) {
      throw new Error("desktop Runtime component set identity is invalid");
    }
    return identityVersion === 1 ? { contentId, name } : { contentId, name, sha256 };
  }).sort((left, right) => left.name.localeCompare(right.name, "en"));
  if (new Set(selected.map(({ name }) => name)).size !== selected.length) {
    throw new Error("desktop Runtime component set identity has duplicate components");
  }
  const document = JSON.stringify({ components: selected, platform, schemaVersion: identityVersion });
  return createHash("sha256")
    .update(`catalyst-desktop-component-set-v${identityVersion}\0`, "utf8")
    .update(document, "utf8")
    .digest("hex");
}

export function desktopRuntimeObjectKey({
  platform, component, contentId, archiveSha256 = null, filename,
}) {
  const components = archiveSha256 === null ? LEGACY_OBJECT_COMPONENTS.get(platform) : PLATFORMS.get(platform);
  if (!components?.has(component)) throw new Error("desktop Runtime platform or component is invalid");
  if (!SHA256.test(contentId ?? "")) throw new Error("desktop Runtime content ID is invalid");
  const archiveIdentity = archiveSha256 ?? contentId;
  if (!SHA256.test(archiveIdentity) || filename !== `${archiveIdentity}.zip`
    || path.basename(filename) !== filename) {
    throw new Error("desktop Runtime filename must equal its archive identity");
  }
  const prefix = archiveSha256 === null ? DESKTOP_RUNTIME_LEGACY_OSS_PREFIX : DESKTOP_RUNTIME_OSS_PREFIX;
  return `${prefix}/${platform}/${component}/${contentId}/${filename}`;
}

export function desktopRuntimeCoordinationFragmentKey({ workflowCommit, platform, component }) {
  if (!SHA40.test(workflowCommit ?? "") || !PLATFORMS.get(platform)?.has(component)) {
    throw new Error("desktop Runtime coordination fragment identity is invalid");
  }
  return `${DESKTOP_RUNTIME_OSS_PREFIX}/.coordination/${workflowCommit}/${platform}/${component}.json`;
}

export async function publishDesktopRuntimeCoordinationFragment(
  fragment,
  { client, fetchImpl = fetch },
) {
  if (!client || typeof client.put !== "function") throw new Error("OSS client is required");
  const workflowCommit = fragment?.workflowCommit;
  const platform = fragment?.platform;
  const component = fragment?.component?.name;
  const objectKey = desktopRuntimeCoordinationFragmentKey({ workflowCommit, platform, component });
  const bytes = Buffer.from(`${JSON.stringify(fragment, null, 2)}\n`, "utf8");
  const planned = {
    objectKey,
    publicUrl: `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`,
    length: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    contentType: "application/json",
    cacheControl: DESKTOP_RUNTIME_CACHE_CONTROL,
  };
  let alreadyExisted = false;
  try {
    await client.put(objectKey, bytes, {
      headers: {
        "Cache-Control": planned.cacheControl,
        "Content-MD5": createHash("md5").update(bytes).digest("base64"),
        "Content-Type": planned.contentType,
        "x-oss-forbid-overwrite": "true",
      },
    });
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    alreadyExisted = true;
  }
  await verifyPublicDesktopRuntimeObject(planned, { fetchImpl });
  return { ...planned, alreadyExisted, publicVerified: true };
}

export async function fetchDesktopRuntimeCoordinationFragments({
  workflowCommit,
  fetchImpl = fetch,
}) {
  if (!SHA40.test(workflowCommit ?? "")) {
    throw new Error("desktop Runtime coordination workflow identity is invalid");
  }
  const fragments = [];
  for (const [platform, components] of [...PLATFORMS.entries()]
    .sort(([left], [right]) => left.localeCompare(right, "en"))) {
    for (const component of [...components].sort((left, right) => left.localeCompare(right, "en"))) {
      const objectKey = desktopRuntimeCoordinationFragmentKey({
        workflowCommit, platform, component,
      });
      const publicUrl = `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`;
      const response = await fetchImpl(publicUrl, {
        cache: "no-store",
        headers: { "Accept-Encoding": "identity" },
        redirect: "error",
        signal: AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
      });
      if (!response.ok || !response.body) {
        throw new Error(`desktop Runtime coordination fragment is unavailable: ${platform}/${component}`);
      }
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (contentType !== "application/json") {
        throw new Error(`desktop Runtime coordination fragment content type differs: ${platform}/${component}`);
      }
      const bytes = await readBoundedBody(response, 1_000_000);
      if (bytes.length === 0) {
        throw new Error(`desktop Runtime coordination fragment length is invalid: ${platform}/${component}`);
      }
      const fragment = JSON.parse(bytes.toString("utf8"));
      if (fragment?.workflowCommit !== workflowCommit || fragment?.platform !== platform
        || fragment?.component?.name !== component) {
        throw new Error(`desktop Runtime coordination fragment identity differs: ${platform}/${component}`);
      }
      fragments.push(fragment);
    }
  }
  return fragments;
}

export async function planDesktopRuntimeObjects({
  descriptor,
  componentsRoot,
  component = null,
}) {
  validateDescriptor(descriptor, { component });
  const canonicalRoot = path.resolve(componentsRoot);
  const result = [];
  for (const component of descriptor.components) {
    const archiveParts = component.archive.split("/");
    const filename = archiveParts.at(-1);
    const expectedArchive = `${component.name}/${component.contentId}/${component.contentId}.zip`;
    if (component.archive !== expectedArchive) {
      throw new Error(`${component.name} archive path is not content addressed`);
    }
    const filePath = path.resolve(canonicalRoot, ...archiveParts);
    if (!isContained(canonicalRoot, filePath)) {
      throw new Error(`${component.name} archive escapes the components root`);
    }
    const metadata = await lstat(filePath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error(`${component.name} archive is not a regular file`);
    }
    if (metadata.size !== component.length) {
      throw new Error(`${component.name} archive length differs from its descriptor`);
    }
    const digest = await sha256File(filePath);
    if (digest !== component.sha256) {
      throw new Error(`${component.name} archive SHA-256 differs from its descriptor`);
    }
    const objectKey = desktopRuntimeObjectKey({
      platform: descriptor.platform,
      component: component.name,
      contentId: component.contentId,
      archiveSha256: component.sha256,
      filename: `${component.sha256}.zip`,
    });
    result.push({
      platform: descriptor.platform,
      name: component.name,
      contentId: component.contentId,
      inputFingerprint: component.inputFingerprint,
      sourceIdentity: component.sourceIdentity,
      filePath,
      objectKey,
      publicUrl: `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`,
      length: component.length,
      sha256: component.sha256,
      manifestSha256: component.manifestSha256,
      fileCount: component.fileCount,
      unpackedLength: component.unpackedLength,
      contentType: "application/zip",
      cacheControl: DESKTOP_RUNTIME_CACHE_CONTROL,
    });
  }
  return result;
}

export async function publishDesktopRuntimeObject(planned, { client, fetchImpl = fetch }) {
  if (!client || typeof client.put !== "function") throw new Error("OSS client is required");
  validatePlannedObject(planned);
  const handle = await open(
    planned.filePath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  let alreadyExisted = false;
  try {
    const contentMd5 = await verifyOpenArchive(handle, planned);
    const stream = handle.createReadStream({ autoClose: false, start: 0 });
    try {
      await client.put(planned.objectKey, stream, {
        contentLength: planned.length,
        headers: {
          "Cache-Control": planned.cacheControl,
          "Content-MD5": contentMd5,
          "Content-Type": planned.contentType,
          "x-oss-forbid-overwrite": "true",
        },
      });
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      alreadyExisted = true;
    } finally {
      stream.destroy();
    }
  } finally {
    await handle.close();
  }
  await verifyPublicDesktopRuntimeObject(planned, { fetchImpl });
  return { ...planned, alreadyExisted, publicVerified: true };
}

export async function assertDesktopRuntimeBucketSupportsImmutableWrites(client, { bucket }) {
  if (!client || typeof client.getBucketVersioning !== "function"
    || typeof client.getBucketWorm !== "function") {
    throw new Error("OSS client cannot verify Bucket versioning and WORM retention");
  }
  if (typeof bucket !== "string" || bucket.length === 0) {
    throw new Error("OSS Bucket name is required for immutable publication preflight");
  }
  const versioning = await client.getBucketVersioning(bucket);
  if (versioning?.status !== 200) {
    throw new Error("desktop Runtime immutable publication cannot prove OSS Bucket versioning");
  }
  const status = versioning?.versionStatus;
  if (status !== undefined) {
    throw new Error(
      `desktop Runtime immutable publication is unsafe because OSS Bucket versioning is ${status}`,
    );
  }
  const worm = await client.getBucketWorm(bucket);
  if (worm?.status !== 200) {
    throw new Error("desktop Runtime immutable publication cannot prove OSS WORM policy");
  }
  if (worm?.state !== "Locked") {
    throw new Error(
      `desktop Runtime immutable publication is unsafe because OSS WORM policy is ${worm?.state ?? "missing"}`,
    );
  }
  const retentionDays = Number(worm.days);
  if (!Number.isSafeInteger(retentionDays)
    || retentionDays < DESKTOP_RUNTIME_WORM_MINIMUM_DAYS) {
    throw new Error(
      `desktop Runtime immutable publication is unsafe because OSS WORM retention is ${worm?.days ?? "missing"} days`,
    );
  }
  return {
    immutableWritesSupported: true,
    versioning: "Disabled",
    wormState: worm.state,
    wormRetentionDays: retentionDays,
  };
}

export async function verifyDesktopRuntimePublisherEnvironment({
  client,
  environment = process.env,
  fetchImpl = fetch,
}) {
  const config = validateDesktopRuntimeOssEnvironment(environment);
  if (!client || typeof client.put !== "function") {
    throw new Error("OSS client cannot perform the desktop Runtime publisher preflight");
  }

  await assertDesktopRuntimeBucketSupportsImmutableWrites(client, { bucket: config.bucket });

  const objectKey = DESKTOP_RUNTIME_PREFLIGHT_CANARY_KEY;
  const bytes = Buffer.from(DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY, "utf8");
  const headers = {
    "Cache-Control": "no-store",
    "Content-MD5": createHash("md5").update(bytes).digest("base64"),
    "Content-Type": "text/plain; charset=utf-8",
    "x-oss-forbid-overwrite": "true",
  };
  const publicUrl = `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`;
  const response = await fetchImpl(publicUrl, {
    cache: "no-store",
    headers: { "Accept-Encoding": "identity" },
    redirect: "error",
    signal: AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error("desktop Runtime immutable preflight canary is missing");
  }
  const publicBytes = await readBoundedBody(response, bytes.length);
  if (!publicBytes.equals(bytes)) {
    throw new Error("desktop Runtime OSS anonymous HTTPS read differs from the preflight canary");
  }

  try {
    await client.put(objectKey, bytes, { headers });
    throw new Error("desktop Runtime OSS ForbidOverwrite=true is not enforced");
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }

  return {
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: DESKTOP_RUNTIME_OSS_REGION,
    immutableWritesSupported: true,
    anonymousTlsReadSupported: true,
    prefixReadWriteSupported: true,
  };
}

export async function bootstrapDesktopRuntimePreflightCanary({
  client,
  environment = process.env,
  fetchImpl = fetch,
}) {
  const config = validateDesktopRuntimeOssEnvironment(environment);
  if (!client || typeof client.put !== "function") {
    throw new Error("OSS client cannot bootstrap the desktop Runtime preflight Canary");
  }

  await assertDesktopRuntimeBucketSupportsImmutableWrites(client, { bucket: config.bucket });

  const objectKey = DESKTOP_RUNTIME_PREFLIGHT_CANARY_KEY;
  const bytes = Buffer.from(DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY, "utf8");
  const headers = {
    "Cache-Control": "no-store",
    "Content-MD5": createHash("md5").update(bytes).digest("base64"),
    "Content-Type": "text/plain; charset=utf-8",
    "x-oss-forbid-overwrite": "true",
  };
  const publicUrl = `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`;
  const fetchCanary = () => fetchImpl(publicUrl, {
    cache: "no-store",
    headers: { "Accept-Encoding": "identity" },
    redirect: "error",
    signal: AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
  });

  let response = await fetchCanary();
  let canaryCreated = false;
  if (response.status === 404) {
    try {
      await client.put(objectKey, bytes, { headers });
      canaryCreated = true;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
    response = await fetchCanary();
  }
  if (!response.ok || !response.body) {
    throw new Error(`desktop Runtime public Canary read failed with HTTP ${response.status}`);
  }
  const publicBytes = await readBoundedBody(response, bytes.length);
  if (!publicBytes.equals(bytes)) {
    throw new Error("desktop Runtime public Canary bytes differ from the fixed bootstrap payload");
  }

  try {
    await client.put(objectKey, bytes, { headers });
    throw new Error("desktop Runtime OSS ForbidOverwrite=true is not enforced");
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }

  return {
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: DESKTOP_RUNTIME_OSS_REGION,
    immutableWritesSupported: true,
    anonymousTlsReadSupported: true,
    prefixReadWriteSupported: true,
    canaryCreated,
  };
}

export async function verifyPublicDesktopRuntimeObject(planned, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(planned.publicUrl, {
    cache: "no-store",
    headers: { "Accept-Encoding": "identity" },
    redirect: "error",
    signal: AbortSignal.timeout(ARCHIVE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(`public object is unavailable: ${planned.publicUrl}`);
  }
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== planned.contentType) {
    throw new Error(`public object content type differs: ${planned.publicUrl}`);
  }
  if (response.headers.get("cache-control") !== planned.cacheControl) {
    throw new Error(`public object cache control differs: ${planned.publicUrl}`);
  }
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) !== planned.length) {
    throw new Error(`public object length differs: ${planned.publicUrl}`);
  }
  const digest = createHash("sha256");
  let length = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > planned.length) {
      throw new Error(`public object length differs: ${planned.publicUrl}`);
    }
    digest.update(bytes);
  }
  if (length !== planned.length) {
    throw new Error(`public object length differs: ${planned.publicUrl}`);
  }
  if (digest.digest("hex") !== planned.sha256) {
    throw new Error(`public object SHA-256 differs: ${planned.publicUrl}`);
  }
  return { length, sha256: planned.sha256 };
}

export function buildPublishedDesktopRuntimePlatform({
  descriptor,
  publishedObjects,
}) {
  validateDescriptor(descriptor);
  const published = new Map(
    publishedObjects.map((component) => [component.name, component]),
  );
  const components = descriptor.components.map((component) => {
    const object = published.get(component.name);
    if (!object?.publicVerified) {
      throw new Error(`${component.name} was not publicly verified`);
    }
    for (const field of [
      "contentId", "length", "sha256", "manifestSha256", "fileCount", "unpackedLength",
    ]) {
      if (object[field] !== component[field]) {
        throw new Error(`${component.name} published metadata differs from its descriptor`);
      }
    }
    return {
      name: component.name,
      contentId: component.contentId,
      url: object.publicUrl,
      length: component.length,
      sha256: component.sha256,
      manifestSha256: component.manifestSha256,
      fileCount: component.fileCount,
      unpackedLength: component.unpackedLength,
    };
  });
  return {
    componentSetId: desktopRuntimeComponentSetId({
      platform: descriptor.platform, components, identityVersion: 2,
    }),
    components,
  };
}

export function buildDesktopRuntimePublicationAudit({ descriptor, publishedObjects }) {
  validateDescriptor(descriptor);
  if (!Array.isArray(publishedObjects)) {
    throw new Error("desktop Runtime published object evidence is invalid");
  }
  const published = new Map(publishedObjects.map((component) => [component.name, component]));
  const components = [...descriptor.components]
    .sort((left, right) => left.name.localeCompare(right.name, "en"))
    .map((component) => {
      const object = published.get(component.name);
      if (!object?.publicVerified || object.contentId !== component.contentId) {
        throw new Error(`${component.name} publication audit evidence is incomplete`);
      }
      return {
        name: component.name,
        contentId: component.contentId,
        inputFingerprint: component.inputFingerprint,
        sourceIdentity: component.sourceIdentity,
      };
    });
  if (published.size !== components.length) {
    throw new Error("desktop Runtime publication audit contains unexpected components");
  }
  return { schemaVersion: 1, platform: descriptor.platform, components };
}

export function validateDesktopRuntimeOssEnvironment(environment = process.env) {
  const accessKeyId = requiredEnvironment(environment, "CATALYST_OSS_ACCESS_KEY_ID");
  const accessKeySecret = requiredEnvironment(environment, "CATALYST_OSS_ACCESS_KEY_SECRET");
  const bucket = requiredEnvironment(environment, "CATALYST_OSS_BUCKET");
  const endpoint = requiredEnvironment(environment, "CATALYST_OSS_ENDPOINT");
  if (bucket !== DESKTOP_RUNTIME_OSS_BUCKET) {
    throw new Error(`CATALYST_OSS_BUCKET must equal ${DESKTOP_RUNTIME_OSS_BUCKET}`);
  }
  if (endpoint !== DESKTOP_RUNTIME_OSS_ENDPOINT) {
    throw new Error(`CATALYST_OSS_ENDPOINT must equal ${DESKTOP_RUNTIME_OSS_ENDPOINT}`);
  }
  return { accessKeyId, accessKeySecret, bucket, endpoint };
}

export function validatePublishedDesktopRuntimeLock(lock, {
  requiredPlatforms = ["darwin-arm64", "windows-x64"],
} = {}) {
  if (!hasExactFields(lock, [
    "schemaVersion", "published", "signingKeyId", "signingPublicKeyPem", "platforms",
  ]) || ![2, 3].includes(lock.schemaVersion) || lock.published !== true) {
    throw new Error("desktop Runtime lock is not active");
  }
  if (typeof lock.signingKeyId !== "string" || lock.signingKeyId.length === 0
    || typeof lock.signingPublicKeyPem !== "string" || lock.signingPublicKeyPem.length === 0) {
    throw new Error("desktop Runtime signing identity is invalid");
  }
  for (const platform of requiredPlatforms) {
    const expected = PLATFORMS.get(platform);
    const selected = lock.platforms?.[platform];
    const platformFields = lock.schemaVersion === 2
      ? ["componentSetId", "manifestDigest", "components"]
      : ["componentSetId", "components"];
    if (!hasExactFields(selected, platformFields) || !SHA256.test(selected.componentSetId ?? "")
      || (lock.schemaVersion === 2 && !SHA256.test(selected.manifestDigest ?? ""))
      || !Array.isArray(selected.components)) {
      throw new Error(`${platform} desktop Runtime lock is incomplete`);
    }
    const names = selected.components.map(({ name }) => name);
    if (names.length !== expected.size || new Set(names).size !== expected.size
      || names.some((name) => !expected.has(name))) {
      throw new Error(`${platform} desktop Runtime component set is invalid`);
    }
    for (const component of selected.components) {
      if (!hasExactFields(component, [
        "name", "contentId", "url", "length", "sha256", "manifestSha256", "fileCount",
        "unpackedLength",
      ]) || !SHA256.test(component.contentId ?? "") || !SHA256.test(component.sha256 ?? "")
        || component.manifestSha256 !== component.contentId
        || !Number.isSafeInteger(component.length) || component.length <= 0
        || component.length > DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES
        || !Number.isSafeInteger(component.fileCount) || component.fileCount <= 0
        || component.fileCount > DESKTOP_RUNTIME_FILE_COUNT_MAX
        || !Number.isSafeInteger(component.unpackedLength) || component.unpackedLength <= 0
        || component.unpackedLength > DESKTOP_RUNTIME_UNPACKED_MAX_BYTES) {
        throw new Error(`${platform} ${component.name} metadata is invalid`);
      }
      const legacy = lock.schemaVersion === 2;
      const filename = `${legacy ? component.contentId : component.sha256}.zip`;
      const expectedUrl = `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${desktopRuntimeObjectKey({
        platform,
        component: component.name,
        contentId: component.contentId,
        archiveSha256: legacy ? null : component.sha256,
        filename,
      })}`;
      if (component.url !== expectedUrl) {
        throw new Error(`${platform} ${component.name} URL is not immutable`);
      }
    }
    if (selected.componentSetId !== desktopRuntimeComponentSetId({
      platform,
      components: selected.components,
      identityVersion: lock.schemaVersion === 2 ? 1 : 2,
    })) {
      throw new Error(`${platform} desktop Runtime component-set identity differs`);
    }
  }
  return { platforms: [...requiredPlatforms].sort() };
}

export async function verifyPublishedDesktopRuntimeLock(lock, {
  requiredPlatforms = ["darwin-arm64", "windows-x64"],
  fetchImpl = fetch,
} = {}) {
  validatePublishedDesktopRuntimeLock(lock, { requiredPlatforms });
  for (const platform of requiredPlatforms) {
    for (const component of lock.platforms[platform].components) {
      await verifyPublicDesktopRuntimeObject({
        publicUrl: component.url,
        length: component.length,
        sha256: component.sha256,
        contentType: "application/zip",
        cacheControl: DESKTOP_RUNTIME_CACHE_CONTROL,
      }, { fetchImpl });
    }
  }
  return { platforms: [...requiredPlatforms].sort(), publicVerified: true };
}

export async function verifyPackagedDesktopRuntimeLock({ sourcePath, candidates }) {
  const packagedPath = candidates.find((candidate) => existsSync(candidate));
  if (!packagedPath) throw new Error("packaged desktop Runtime lock is missing");
  const [source, packaged] = await Promise.all([readFile(sourcePath), readFile(packagedPath)]);
  if (!source.equals(packaged)) {
    throw new Error("packaged desktop Runtime lock differs from the release source");
  }
  return { packagedPath };
}

export function redactDesktopRuntimeSecrets(message, environment = process.env) {
  let result = String(message);
  const secrets = new Set();
  for (const name of ["CATALYST_OSS_ACCESS_KEY_ID", "CATALYST_OSS_ACCESS_KEY_SECRET"]) {
    const secret = environment[name];
    if (typeof secret !== "string") continue;
    if (secret.length > 0) secrets.add(secret);
    if (secret.trim().length > 0) secrets.add(secret.trim());
  }
  for (const secret of [...secrets].sort((left, right) => right.length - left.length)) {
    result = result.replaceAll(secret, "[REDACTED]");
  }
  return result;
}

function validateDescriptor(descriptor, { component = null } = {}) {
  const expected = PLATFORMS.get(descriptor?.platform);
  if (!hasExactFields(descriptor, ["schemaVersion", "platform", "components"])
    || descriptor.schemaVersion !== 2 || !expected || !Array.isArray(descriptor.components)) {
    throw new Error("desktop Runtime component descriptor is invalid");
  }
  const names = descriptor.components.map(({ name }) => name);
  const selected = component === null ? expected : new Set([component]);
  if ((component !== null && !expected.has(component))
    || names.length !== selected.size || new Set(names).size !== selected.size
    || names.some((name) => !selected.has(name))) {
    throw new Error("desktop Runtime component set is invalid");
  }
  for (const component of descriptor.components) {
    if (!hasExactFields(component, [
      "name", "inputFingerprint", "sourceIdentity", "sourcePrefix", "contentId", "archive",
      "length", "sha256", "manifestSha256", "fileCount", "unpackedLength",
    ]) || component.sourcePrefix !== "funasr/models"
      || component.archive !== `${component.name}/${component.contentId}/${component.contentId}.zip`
      || !SHA256.test(component.contentId ?? "")
      || !SHA256.test(component.inputFingerprint ?? "")
      || !SHA256.test(component.sourceIdentity ?? "")
      || !SHA256.test(component.sha256 ?? "")
      || component.manifestSha256 !== component.contentId
      || !Number.isSafeInteger(component.length) || component.length <= 0
      || component.length > DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES
      || !Number.isSafeInteger(component.fileCount) || component.fileCount <= 0
      || component.fileCount > DESKTOP_RUNTIME_FILE_COUNT_MAX
      || !Number.isSafeInteger(component.unpackedLength) || component.unpackedLength <= 0
      || component.unpackedLength > DESKTOP_RUNTIME_UNPACKED_MAX_BYTES) {
      throw new Error(`${component.name ?? "component"} descriptor is invalid`);
    }
  }
}

function hasExactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

function validatePlannedObject(planned) {
  if (!planned || typeof planned !== "object" || !path.isAbsolute(planned.filePath ?? "")
    || !PLATFORMS.get(planned.platform)?.has(planned.name)
    || !SHA256.test(planned.contentId ?? "") || !SHA256.test(planned.sha256 ?? "")
    || planned.manifestSha256 !== planned.contentId
    || !Number.isSafeInteger(planned.length) || planned.length <= 0
    || planned.length > DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES
    || !Number.isSafeInteger(planned.fileCount) || planned.fileCount <= 0
    || planned.fileCount > DESKTOP_RUNTIME_FILE_COUNT_MAX
    || !Number.isSafeInteger(planned.unpackedLength) || planned.unpackedLength <= 0
    || planned.unpackedLength > DESKTOP_RUNTIME_UNPACKED_MAX_BYTES
    || planned.contentType !== "application/zip"
    || planned.cacheControl !== DESKTOP_RUNTIME_CACHE_CONTROL) {
    throw new Error("desktop Runtime planned object is invalid");
  }
  const objectKey = desktopRuntimeObjectKey({
    platform: planned.platform,
    component: planned.name,
    contentId: planned.contentId,
    archiveSha256: planned.sha256,
    filename: `${planned.sha256}.zip`,
  });
  if (planned.objectKey !== objectKey
    || planned.publicUrl !== `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`) {
    throw new Error("desktop Runtime planned object location is not canonical");
  }
}

async function verifyOpenArchive(handle, planned) {
  const [pathMetadata, metadata] = await Promise.all([
    lstat(planned.filePath),
    handle.stat(),
  ]);
  if (!pathMetadata.isFile() || pathMetadata.isSymbolicLink() || !metadata.isFile()
    || pathMetadata.dev !== metadata.dev || pathMetadata.ino !== metadata.ino
    || metadata.size !== planned.length) {
    throw new Error(`${planned.name} archive changed after publication planning`);
  }
  const digest = createHash("sha256");
  const contentMd5 = createHash("md5");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let offset = 0;
  while (offset < metadata.size) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, metadata.size - offset),
      offset,
    );
    if (bytesRead === 0) {
      throw new Error(`${planned.name} archive changed after publication planning`);
    }
    digest.update(buffer.subarray(0, bytesRead));
    contentMd5.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (digest.digest("hex") !== planned.sha256) {
    throw new Error(`${planned.name} archive changed after publication planning`);
  }
  return contentMd5.digest("base64");
}

function isAlreadyExists(error) {
  return error?.status === 409 && error?.code === "FileAlreadyExists";
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".."
    && !path.isAbsolute(relative);
}

function requiredEnvironment(environment, name) {
  const value = environment[name];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} is required`);
  if (value !== value.trim()) throw new Error(`${name} must not contain surrounding whitespace`);
  return value;
}

async function readBoundedBody(response, maximumLength) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > maximumLength) {
      throw new Error("desktop Runtime public response exceeds its maximum length");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, length);
}

async function sha256File(filePath) {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const metadata = await handle.stat();
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let offset = 0;
    while (offset < metadata.size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, metadata.size - offset),
        offset,
      );
      if (bytesRead === 0) throw new Error("desktop Runtime archive changed while hashing");
      digest.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return digest.digest("hex");
  } finally {
    await handle.close();
  }
}
