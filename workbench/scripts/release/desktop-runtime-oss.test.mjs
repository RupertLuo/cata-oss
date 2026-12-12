import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertDesktopRuntimeBucketSupportsImmutableWrites,
  bootstrapDesktopRuntimePreflightCanary,
  DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES,
  DESKTOP_RUNTIME_CACHE_CONTROL,
  DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY,
  DESKTOP_RUNTIME_PREFLIGHT_CANARY_KEY,
  DESKTOP_RUNTIME_PUBLIC_BASE_URL,
  buildDesktopRuntimePublicationAudit,
  buildPublishedDesktopRuntimePlatform,
  desktopRuntimeComponentSetId,
  desktopRuntimeCoordinationFragmentKey,
  desktopRuntimeObjectKey,
  fetchDesktopRuntimeCoordinationFragments,
  planDesktopRuntimeObjects,
  publishDesktopRuntimeCoordinationFragment,
  publishDesktopRuntimeObject,
  redactDesktopRuntimeSecrets,
  validatePublishedDesktopRuntimeLock,
  validateDesktopRuntimeOssEnvironment,
  verifyDesktopRuntimePublisherEnvironment,
  verifyPublishedDesktopRuntimeLock,
} from "./desktop-runtime-oss.mjs";
import { verifyCompleteLock } from "./publish-desktop-runtime-components.mjs";
import { publishDesktopRuntimeComponent } from "./publish-desktop-runtime-components.mjs";

const SHA = "a".repeat(64);
const PRODUCTION_BUCKET = "catalyst-desktop-runtime-prod-hz";
const PRODUCTION_ENDPOINT = "oss-cn-hangzhou.aliyuncs.com";
const MINIMUM_WORM_DAYS = 3650;

function descriptor({ platform = "windows-x64", bytes = Buffer.from("runtime component") } = {}) {
  const names = ["funasr"];
  return {
    schemaVersion: 2,
    platform,
    components: names.map((name, index) => {
      const contentId = String.fromCharCode("a".charCodeAt(0) + index).repeat(64);
      const componentBytes = index === 0 ? bytes : Buffer.from(`runtime component ${name}`);
      return {
        name,
        inputFingerprint: String.fromCharCode("1".charCodeAt(0) + index).repeat(64),
        sourceIdentity: ["7", "8", "9", "a", "b", "c"][index].repeat(64),
        sourcePrefix: "funasr/models",
        contentId,
        archive: `${name}/${contentId}/${contentId}.zip`,
        length: componentBytes.length,
        sha256: createHash("sha256").update(componentBytes).digest("hex"),
        manifestSha256: contentId,
        fileCount: 3,
        unpackedLength: 45,
        bytes: componentBytes,
      };
    }),
  };
}

function dataOnlyEvidence(platform, component, published) {
  return {
    schemaVersion: 1,
    platform,
    component,
    contentId: published.contentId,
    archiveSha256: published.sha256,
    fileCount: published.fileCount,
    unpackedLength: published.unpackedLength,
    kind: "data-only",
    verified: true,
  };
}

function activeV3Lock(platform, component) {
  return {
    schemaVersion: 3,
    published: true,
    signingKeyId: "fixture",
    signingPublicKeyPem: "public key",
    platforms: {
      [platform]: {
        componentSetId: desktopRuntimeComponentSetId({
          platform, components: [component], identityVersion: 2,
        }),
        components: [component],
      },
    },
  };
}

async function componentFixture(options) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-runtime-oss-"));
  const bytes = Buffer.from("runtime component");
  const document = descriptor({ ...options, bytes });
  for (const component of document.components) {
    const archive = path.join(root, ...component.archive.split("/"));
    await mkdir(path.dirname(archive), { recursive: true });
    await writeFile(archive, component.bytes);
    delete component.bytes;
  }
  return { root, descriptor: document, bytes };
}

test("uses the exact immutable desktop Runtime object key", () => {
  assert.equal(desktopRuntimeComponentSetId({
    platform: "darwin-arm64",
    identityVersion: 2,
    components: [{ name: "funasr", contentId: "f".repeat(64), sha256: "a".repeat(64) }],
  }), "2c833f728121436d426f5bfc51b7c19eabee124292d6e085f42eb46fcd2d0762");
  assert.equal(desktopRuntimeObjectKey({
    platform: "windows-x64",
    component: "python",
    contentId: SHA,
    filename: `${SHA}.zip`,
  }), `desktop-runtime/v1/windows-x64/python/${SHA}/${SHA}.zip`);
  assert.equal(desktopRuntimeObjectKey({
    platform: "darwin-arm64",
    component: "funasr",
    contentId: "d".repeat(64),
    filename: `${"d".repeat(64)}.zip`,
  }), `desktop-runtime/v1/darwin-arm64/funasr/${"d".repeat(64)}/${"d".repeat(64)}.zip`);
  assert.equal(desktopRuntimeObjectKey({
    platform: "darwin-arm64",
    component: "funasr",
    contentId: "d".repeat(64),
    archiveSha256: "e".repeat(64),
    filename: `${"e".repeat(64)}.zip`,
  }), `desktop-runtime/v3/darwin-arm64/funasr/${"d".repeat(64)}/${"e".repeat(64)}.zip`);
  assert.throws(() => desktopRuntimeObjectKey({
    platform: "windows-x64",
    component: "officecli",
    contentId: SHA,
    filename: `${SHA}.zip`,
  }), /desktop Runtime platform or component is invalid/u);
  assert.throws(() => desktopRuntimeObjectKey({
    platform: "windows-x64",
    component: "python",
    contentId: SHA,
    filename: "../payload.zip",
  }), /desktop Runtime filename/u);
});

test("plans only descriptor-matching local archives and public URLs", async () => {
  const fixture = await componentFixture();
  try {
    const [planned] = await planDesktopRuntimeObjects({
      descriptor: fixture.descriptor,
      componentsRoot: fixture.root,
    });
    assert.equal(
      planned.objectKey,
      `desktop-runtime/v3/windows-x64/funasr/${SHA}/${planned.sha256}.zip`,
    );
    assert.equal(planned.publicUrl, `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${planned.objectKey}`);
    assert.equal(planned.contentType, "application/zip");
    assert.equal(planned.cacheControl, DESKTOP_RUNTIME_CACHE_CONTROL);
    assert.equal(planned.length, fixture.bytes.length);
    assert.equal(planned.sha256, createHash("sha256").update(fixture.bytes).digest("hex"));

    await writeFile(planned.filePath, "changed");
    await assert.rejects(() => planDesktopRuntimeObjects({
      descriptor: fixture.descriptor,
      componentsRoot: fixture.root,
    }), /archive length differs/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("rejects a component archive that is a symbolic link", async (t) => {
  const fixture = await componentFixture();
  const archive = path.join(fixture.root, ...fixture.descriptor.components[0].archive.split("/"));
  const outside = path.join(path.dirname(fixture.root), `${path.basename(fixture.root)}-outside.zip`);
  try {
    await writeFile(outside, fixture.bytes);
    await rm(archive);
    try {
      await symlink(outside, archive, "file");
    } catch (error) {
      if (error?.code === "EPERM") {
        t.skip("file symlinks require an elevated Windows test process");
        return;
      }
      throw error;
    }
    await assert.rejects(() => planDesktopRuntimeObjects({
      descriptor: fixture.descriptor,
      componentsRoot: fixture.root,
    }), /archive is not a regular file/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

test("uploads with atomic no-overwrite headers and verifies the public GET", async () => {
  const fixture = await componentFixture();
  const calls = [];
  try {
    const [planned] = await planDesktopRuntimeObjects({
      descriptor: fixture.descriptor,
      componentsRoot: fixture.root,
    });
    const client = {
      put: async (key, stream, options) => {
        const chunks = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        assert.deepEqual(Buffer.concat(chunks), fixture.bytes);
        calls.push({ key, options });
        return { status: 200 };
      },
    };
    const fetchImpl = async (url, options) => {
      calls.push({ url, fetchOptions: options });
      return new Response(fixture.bytes, {
        status: 200,
        headers: {
          "content-length": String(fixture.bytes.length),
          "content-type": "application/zip",
          "cache-control": DESKTOP_RUNTIME_CACHE_CONTROL,
        },
      });
    };
    const verified = await publishDesktopRuntimeObject(planned, { client, fetchImpl });
    assert.equal(verified.publicVerified, true);
    assert.deepEqual(calls[0].options.headers, {
      "Cache-Control": DESKTOP_RUNTIME_CACHE_CONTROL,
      "Content-MD5": createHash("md5").update(fixture.bytes).digest("base64"),
      "Content-Type": "application/zip",
      "x-oss-forbid-overwrite": "true",
    });
    assert.equal(calls[0].options.contentLength, fixture.bytes.length);
    const { signal, ...fetchOptions } = calls[1].fetchOptions;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(fetchOptions, {
      cache: "no-store",
      headers: { "Accept-Encoding": "identity" },
      redirect: "error",
    });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("revalidates the opened archive immediately before immutable upload", async () => {
  const fixture = await componentFixture();
  try {
    const [planned] = await planDesktopRuntimeObjects({
      descriptor: fixture.descriptor,
      componentsRoot: fixture.root,
    });
    await writeFile(planned.filePath, Buffer.alloc(fixture.bytes.length, "x"));
    let puts = 0;
    await assert.rejects(() => publishDesktopRuntimeObject(planned, {
      client: { put: async () => { puts += 1; } },
      fetchImpl: async () => { throw new Error("public read must not run"); },
    }), /archive changed after publication planning/u);
    assert.equal(puts, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("requires an unversioned OSS bucket with locked ten-year WORM retention", async () => {
  const calls = [];
  await assert.rejects(
    () => assertDesktopRuntimeBucketSupportsImmutableWrites({
      getBucketVersioning: async (bucket) => {
        calls.push(bucket);
        return { status: 200, versionStatus: "Enabled" };
      },
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: 3650 }),
    }, { bucket: "runtime-bucket" }),
    /versioning is Enabled/u,
  );
  await assert.rejects(
    () => assertDesktopRuntimeBucketSupportsImmutableWrites({
      getBucketVersioning: async () => ({ status: 200, versionStatus: "Suspended" }),
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: 3650 }),
    }, { bucket: "runtime-bucket" }),
    /versioning is Suspended/u,
  );
  await assert.rejects(
    () => assertDesktopRuntimeBucketSupportsImmutableWrites({
      getBucketVersioning: async () => ({ status: 200, versionStatus: undefined }),
      getBucketWorm: async () => ({ status: 200, state: "InProgress", days: 3650 }),
    }, { bucket: "runtime-bucket" }),
    /WORM policy is InProgress/u,
  );
  await assert.rejects(
    () => assertDesktopRuntimeBucketSupportsImmutableWrites({
      getBucketVersioning: async () => ({ status: 200, versionStatus: undefined }),
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: 3649 }),
    }, { bucket: "runtime-bucket" }),
    /WORM retention is 3649 days/u,
  );
  await assert.doesNotReject(
    () => assertDesktopRuntimeBucketSupportsImmutableWrites({
      getBucketVersioning: async () => ({ status: 200, versionStatus: undefined }),
      getBucketWorm: async (bucket) => {
        calls.push(`worm:${bucket}`);
        return { status: 200, state: "Locked", days: String(MINIMUM_WORM_DAYS) };
      },
    }, { bucket: "runtime-bucket" }),
  );
  assert.deepEqual(calls, ["runtime-bucket", "worm:runtime-bucket"]);
  await assert.rejects(
    () => assertDesktopRuntimeBucketSupportsImmutableWrites({
      getBucketVersioning: async () => ({ versionStatus: undefined }),
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: 3650 }),
    }, { bucket: "runtime-bucket" }),
    /cannot prove OSS Bucket versioning/u,
  );
});

test("never overwrites an existing object and still verifies its immutable bytes", async () => {
  const fixture = await componentFixture();
  try {
    const [planned] = await planDesktopRuntimeObjects({
      descriptor: fixture.descriptor,
      componentsRoot: fixture.root,
    });
    let putCount = 0;
    const client = {
      put: async () => {
        putCount += 1;
        const error = new Error("FileAlreadyExists");
        error.status = 409;
        error.code = "FileAlreadyExists";
        throw error;
      },
    };
    const verified = await publishDesktopRuntimeObject(planned, {
      client,
      fetchImpl: async () => new Response(fixture.bytes, {
        status: 200,
        headers: {
          "content-length": String(fixture.bytes.length),
          "content-type": "application/zip",
          "cache-control": DESKTOP_RUNTIME_CACHE_CONTROL,
        },
      }),
    });
    assert.equal(putCount, 1);
    assert.equal(verified.alreadyExisted, true);

    await assert.rejects(() => publishDesktopRuntimeObject(planned, {
      client,
      fetchImpl: async () => new Response("different", {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "cache-control": DESKTOP_RUNTIME_CACHE_CONTROL,
        },
      }),
    }), /public object (length|SHA-256) differs/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("single-component reuse performs authenticated HEAD and public verification with zero writes", async () => {
  const bytes = Buffer.from("reused funasr models");
  const contentId = "d".repeat(64);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const clientComponent = {
    name: "funasr",
    contentId,
    url: `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/desktop-runtime/v3/windows-x64/funasr/${contentId}/${sha256}.zip`,
    length: bytes.length,
    sha256,
    manifestSha256: contentId,
    fileCount: 1,
    unpackedLength: bytes.length,
  };
  let heads = 0;
  let puts = 0;
  let evidenceChecks = 0;
  const publish = (selected = clientComponent) => publishDesktopRuntimeComponent({
    platform: "windows-x64",
    component: "funasr",
    decision: "reuse",
    inputFingerprint: "1".repeat(64),
    sourceIdentity: "2".repeat(64),
    workflowCommit: "3".repeat(40),
    manifestDigest: "4".repeat(64),
    activeLock: activeV3Lock("windows-x64", selected),
    activeProvenance: {
      platforms: {
        "windows-x64": {
          schemaVersion: 2,
          platform: "windows-x64",
          components: [{
            name: "funasr", contentId, inputFingerprint: "1".repeat(64), sourceIdentity: "2".repeat(64),
          }],
        },
      },
      verificationEvidence: {
        "windows-x64": {
          funasr: dataOnlyEvidence("windows-x64", "funasr", clientComponent),
        },
      },
    },
    client: {
      head: async (key) => {
        heads += 1;
        assert.equal(key, `desktop-runtime/v3/windows-x64/funasr/${contentId}/${sha256}.zip`);
        return { status: 200 };
      },
      put: async () => { puts += 1; },
    },
    fetchImpl: async () => new Response(bytes, {
      status: 200,
      headers: {
        "content-length": String(bytes.length),
        "content-type": "application/zip",
        "cache-control": DESKTOP_RUNTIME_CACHE_CONTROL,
      },
    }),
    verifyBuildEvidence: async () => { evidenceChecks += 1; },
  });
  await assert.rejects(
    () => publish({ ...clientComponent, url: "https://example.com/models.zip" }),
    /URL is not immutable/u,
  );
  await assert.rejects(
    () => publish({ ...clientComponent, length: DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES + 1 }),
    /metadata is invalid/u,
  );
  assert.equal(heads, 0);
  const fragment = await publish();
  assert.equal(heads, 1);
  assert.equal(puts, 0);
  assert.equal(evidenceChecks, 0);
  assert.equal(fragment.component.contentId, contentId);
  assert.equal(fragment.component.inputFingerprint, "1".repeat(64));
  assert.equal(fragment.component.published, true);
});

test("single-component build verifies platform evidence before one immutable upload", async () => {
  const fixture = await componentFixture();
  try {
    const descriptor = {
      ...fixture.descriptor,
      components: fixture.descriptor.components.filter(({ name }) => name === "funasr"),
    };
    const [plannedObject] = await planDesktopRuntimeObjects({
      descriptor,
      componentsRoot: fixture.root,
      component: "funasr",
    });
    plannedObject.inputFingerprint = "1".repeat(64);
    plannedObject.sourceIdentity = "2".repeat(64);
    let evidenceChecks = 0;
    let puts = 0;
    const fragment = await publishDesktopRuntimeComponent({
      platform: "windows-x64",
      component: "funasr",
      decision: "build",
      inputFingerprint: plannedObject.inputFingerprint,
      sourceIdentity: plannedObject.sourceIdentity,
      workflowCommit: "3".repeat(40),
      manifestDigest: "4".repeat(64),
      plannedObject,
      client: {
        put: async () => { puts += 1; return { status: 200 }; },
      },
      fetchImpl: async () => new Response(fixture.bytes, {
        status: 200,
        headers: {
          "content-length": String(fixture.bytes.length),
          "content-type": "application/zip",
          "cache-control": DESKTOP_RUNTIME_CACHE_CONTROL,
        },
      }),
      verifyBuildEvidence: async (object) => {
        evidenceChecks += 1;
        assert.equal(object, plannedObject);
        return dataOnlyEvidence("windows-x64", "funasr", plannedObject);
      },
    });
    assert.equal(evidenceChecks, 1);
    assert.equal(puts, 1);
    assert.equal(fragment.component.contentId, plannedObject.contentId);
    assert.equal(fragment.component.url, plannedObject.publicUrl);
    assert.deepEqual(
      fragment.component.verificationEvidence,
      dataOnlyEvidence("windows-x64", "funasr", plannedObject),
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("activates a platform lock only from publicly verified objects", async () => {
  const fixture = await componentFixture();
  try {
    const planned = await planDesktopRuntimeObjects({
      descriptor: fixture.descriptor,
      componentsRoot: fixture.root,
    });
    assert.throws(() => buildPublishedDesktopRuntimePlatform({
      descriptor: fixture.descriptor,
      manifestDigest: "e".repeat(64),
      publishedObjects: planned,
    }), /publicly verified/u);
    const selected = buildPublishedDesktopRuntimePlatform({
      descriptor: fixture.descriptor,
      manifestDigest: "e".repeat(64),
      publishedObjects: planned.map((component) => ({ ...component, publicVerified: true })),
    });
    assert.equal(selected.components[0].url, planned[0].publicUrl);
    assert.equal(selected.components[0].sha256, planned[0].sha256);
    assert.equal(selected.components[0].contentId, SHA);
    assert.equal("filePath" in selected.components[0], false);
    assert.equal("inputFingerprint" in selected.components[0], false);
    assert.equal("sourceIdentity" in selected.components[0], false);
    assert.equal(
      selected.componentSetId,
      desktopRuntimeComponentSetId({
        platform: fixture.descriptor.platform,
        components: selected.components,
        identityVersion: 2,
      }),
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("keeps component planning provenance in a repository audit document, not the client lock", async () => {
  const fixture = await componentFixture();
  try {
    const planned = await planDesktopRuntimeObjects({
      descriptor: fixture.descriptor,
      componentsRoot: fixture.root,
    });
    const audit = buildDesktopRuntimePublicationAudit({
      descriptor: fixture.descriptor,
      publishedObjects: planned.map((component) => ({ ...component, publicVerified: true })),
    });
    assert.equal(audit.schemaVersion, 1);
    assert.equal(audit.platform, "windows-x64");
    assert.deepEqual(Object.keys(audit.components[0]), [
      "name", "contentId", "inputFingerprint", "sourceIdentity",
    ]);
    const source = fixture.descriptor.components.find(({ name }) => name === audit.components[0].name);
    assert.equal(audit.components[0].inputFingerprint, source.inputFingerprint);
    assert.equal(audit.components[0].sourceIdentity, source.sourceIdentity);
    const selected = buildPublishedDesktopRuntimePlatform({
      descriptor: fixture.descriptor,
      manifestDigest: "e".repeat(64),
      publishedObjects: planned.map((component) => ({ ...component, publicVerified: true })),
    });
    assert.equal("inputFingerprint" in selected.components[0], false);
    assert.equal("sourceIdentity" in selected.components[0], false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("requires the production OSS environment and never emits its credentials", () => {
  const environment = {
    CATALYST_OSS_ACCESS_KEY_ID: "LTAI-sensitive-id",
    CATALYST_OSS_ACCESS_KEY_SECRET: "sensitive-secret",
    CATALYST_OSS_BUCKET: PRODUCTION_BUCKET,
    CATALYST_OSS_ENDPOINT: PRODUCTION_ENDPOINT,
  };
  assert.deepEqual(validateDesktopRuntimeOssEnvironment(environment), {
    accessKeyId: environment.CATALYST_OSS_ACCESS_KEY_ID,
    accessKeySecret: environment.CATALYST_OSS_ACCESS_KEY_SECRET,
    bucket: PRODUCTION_BUCKET,
    endpoint: PRODUCTION_ENDPOINT,
  });
  assert.equal(
    redactDesktopRuntimeSecrets(
      `failed ${environment.CATALYST_OSS_ACCESS_KEY_ID} ${environment.CATALYST_OSS_ACCESS_KEY_SECRET}`,
      environment,
    ),
    "failed [REDACTED] [REDACTED]",
  );
  assert.throws(
    () => validateDesktopRuntimeOssEnvironment({}),
    /CATALYST_OSS_ACCESS_KEY_ID is required/u,
  );
  assert.throws(
    () => validateDesktopRuntimeOssEnvironment({
      ...environment,
      CATALYST_OSS_BUCKET: "catalyst-downloads-prod-hz",
    }),
    /CATALYST_OSS_BUCKET must equal catalyst-desktop-runtime-prod-hz/u,
  );
  assert.throws(
    () => validateDesktopRuntimeOssEnvironment({
      ...environment,
      CATALYST_OSS_ENDPOINT: "runtime-download.wisetokenai.com",
    }),
    /CATALYST_OSS_ENDPOINT must equal oss-cn-hangzhou.aliyuncs.com/u,
  );
  assert.throws(
    () => validateDesktopRuntimeOssEnvironment({
      ...environment,
      CATALYST_OSS_ACCESS_KEY_SECRET: " sensitive-secret ",
    }),
    /must not contain surrounding whitespace/u,
  );
  assert.equal(
    redactDesktopRuntimeSecrets("failed sensitive-secret", {
      CATALYST_OSS_ACCESS_KEY_SECRET: " sensitive-secret ",
    }),
    "failed [REDACTED]",
  );
  assert.equal(
    redactDesktopRuntimeSecrets("failed abcDEF", {
      CATALYST_OSS_ACCESS_KEY_ID: "abc",
      CATALYST_OSS_ACCESS_KEY_SECRET: "abcDEF",
    }),
    "failed [REDACTED]",
  );
});

test("verify-only preflight proves the exact production OSS boundary without creating an object", async () => {
  const environment = {
    CATALYST_OSS_ACCESS_KEY_ID: "LTAI-preflight-id",
    CATALYST_OSS_ACCESS_KEY_SECRET: "preflight-secret",
    CATALYST_OSS_BUCKET: PRODUCTION_BUCKET,
    CATALYST_OSS_ENDPOINT: PRODUCTION_ENDPOINT,
  };
  const calls = [];
  const canaryBytes = Buffer.from(DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY, "utf8");
  const client = {
    getBucketVersioning: async (bucket) => {
      calls.push(["versioning", bucket]);
      return { status: 200, versionStatus: undefined };
    },
    getBucketWorm: async (bucket) => {
      calls.push(["worm", bucket]);
      return { status: 200, state: "Locked", days: String(MINIMUM_WORM_DAYS) };
    },
    put: async (key, bytes, options) => {
      calls.push(["put", key, options]);
      assert.deepEqual(Buffer.from(bytes), canaryBytes);
      const error = new Error("FileAlreadyExists");
      error.status = 409;
      error.code = "FileAlreadyExists";
      throw error;
    },
  };
  const result = await verifyDesktopRuntimePublisherEnvironment({
    client,
    environment,
    now: new Date("2026-08-14T00:00:00.000Z"),
    fetchImpl: async (url, options) => {
      calls.push(["fetch", url, options]);
      return new Response(canaryBytes, { status: 200 });
    },
  });

  assert.deepEqual(result, {
    bucket: PRODUCTION_BUCKET,
    endpoint: PRODUCTION_ENDPOINT,
    region: "oss-cn-hangzhou",
    immutableWritesSupported: true,
    anonymousTlsReadSupported: true,
    prefixReadWriteSupported: true,
  });
  assert.equal(calls.some(([kind]) => ["info", "list", "get"].includes(kind)), false);
  const puts = calls.filter(([kind]) => kind === "put");
  assert.equal(puts.length, 1, "the only PUT must be rejected before changing bytes");
  assert.equal(puts[0][1], DESKTOP_RUNTIME_PREFLIGHT_CANARY_KEY);
  assert.deepEqual(puts[0][2].headers, {
    "Cache-Control": "no-store",
    "Content-MD5": createHash("md5").update(canaryBytes).digest("base64"),
    "Content-Type": "text/plain; charset=utf-8",
    "x-oss-forbid-overwrite": "true",
  });
  assert.equal(calls.some(([kind]) => kind === "delete"), false);
  const publicRead = calls.find(([kind]) => kind === "fetch");
  assert.equal(publicRead[1], `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${DESKTOP_RUNTIME_PREFLIGHT_CANARY_KEY}`);
  const { signal: publicReadSignal, ...publicReadOptions } = publicRead[2];
  assert.ok(publicReadSignal instanceof AbortSignal);
  assert.deepEqual(publicReadOptions, {
    cache: "no-store",
    headers: { "Accept-Encoding": "identity" },
    redirect: "error",
  });
});

test("verify-only preflight fails closed on a missing public canary and overwrite protection", async () => {
  const environment = {
    CATALYST_OSS_ACCESS_KEY_ID: "LTAI-preflight-id",
    CATALYST_OSS_ACCESS_KEY_SECRET: "preflight-secret",
    CATALYST_OSS_BUCKET: PRODUCTION_BUCKET,
    CATALYST_OSS_ENDPOINT: PRODUCTION_ENDPOINT,
  };
  const baseClient = {
    getBucketVersioning: async () => ({ status: 200, versionStatus: undefined }),
    getBucketWorm: async () => ({ status: 200, state: "Locked", days: MINIMUM_WORM_DAYS }),
    put: async () => {
      const error = new Error("FileAlreadyExists");
      error.status = 409;
      error.code = "FileAlreadyExists";
      throw error;
    },
  };

  await assert.rejects(() => verifyDesktopRuntimePublisherEnvironment({
    client: baseClient,
    environment,
    fetchImpl: async () => new Response("missing", { status: 404 }),
  }), /immutable preflight canary is missing/u);

  let puts = 0;
  await assert.rejects(() => verifyDesktopRuntimePublisherEnvironment({
    client: {
      ...baseClient,
      put: async () => { puts += 1; },
    },
    environment,
    fetchImpl: async () => new Response(DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY, { status: 200 }),
  }), /ForbidOverwrite=true is not enforced/u);
  assert.equal(puts, 1);
});

test("bootstrap creates only the fixed missing Canary and proves overwrite rejection", async () => {
  const environment = {
    CATALYST_OSS_ACCESS_KEY_ID: "LTAI-bootstrap-id",
    CATALYST_OSS_ACCESS_KEY_SECRET: "bootstrap-secret",
    CATALYST_OSS_BUCKET: PRODUCTION_BUCKET,
    CATALYST_OSS_ENDPOINT: PRODUCTION_ENDPOINT,
  };
  const canaryBytes = Buffer.from(DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY, "utf8");
  const puts = [];
  let fetches = 0;
  const result = await bootstrapDesktopRuntimePreflightCanary({
    environment,
    client: {
      getBucketVersioning: async () => ({ status: 200, versionStatus: undefined }),
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: MINIMUM_WORM_DAYS }),
      put: async (key, bytes, options) => {
        puts.push({ key, bytes: Buffer.from(bytes), options });
        if (puts.length === 2) {
          const error = new Error("FileAlreadyExists");
          error.status = 409;
          error.code = "FileAlreadyExists";
          throw error;
        }
        return { status: 200 };
      },
    },
    fetchImpl: async () => {
      fetches += 1;
      return fetches === 1
        ? new Response("missing", { status: 404 })
        : new Response(canaryBytes, { status: 200 });
    },
  });

  assert.deepEqual(result, {
    bucket: PRODUCTION_BUCKET,
    endpoint: PRODUCTION_ENDPOINT,
    region: "oss-cn-hangzhou",
    immutableWritesSupported: true,
    anonymousTlsReadSupported: true,
    prefixReadWriteSupported: true,
    canaryCreated: true,
  });
  assert.equal(fetches, 2);
  assert.equal(puts.length, 2);
  for (const put of puts) {
    assert.equal(put.key, DESKTOP_RUNTIME_PREFLIGHT_CANARY_KEY);
    assert.deepEqual(put.bytes, canaryBytes);
    assert.deepEqual(put.options.headers, {
      "Cache-Control": "no-store",
      "Content-MD5": createHash("md5").update(canaryBytes).digest("base64"),
      "Content-Type": "text/plain; charset=utf-8",
      "x-oss-forbid-overwrite": "true",
    });
  }
});

test("bootstrap reuses an exact public Canary without a successful write", async () => {
  const environment = {
    CATALYST_OSS_ACCESS_KEY_ID: "LTAI-bootstrap-id",
    CATALYST_OSS_ACCESS_KEY_SECRET: "bootstrap-secret",
    CATALYST_OSS_BUCKET: PRODUCTION_BUCKET,
    CATALYST_OSS_ENDPOINT: PRODUCTION_ENDPOINT,
  };
  let puts = 0;
  const result = await bootstrapDesktopRuntimePreflightCanary({
    environment,
    client: {
      getBucketVersioning: async () => ({ status: 200, versionStatus: undefined }),
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: MINIMUM_WORM_DAYS }),
      put: async () => {
        puts += 1;
        const error = new Error("FileAlreadyExists");
        error.status = 409;
        error.code = "FileAlreadyExists";
        throw error;
      },
    },
    fetchImpl: async () => new Response(DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY, { status: 200 }),
  });

  assert.equal(result.canaryCreated, false);
  assert.equal(puts, 1);
});

test("bootstrap fails closed before PUT on unsafe storage or unexpected public bytes", async () => {
  const environment = {
    CATALYST_OSS_ACCESS_KEY_ID: "LTAI-bootstrap-id",
    CATALYST_OSS_ACCESS_KEY_SECRET: "bootstrap-secret",
    CATALYST_OSS_BUCKET: PRODUCTION_BUCKET,
    CATALYST_OSS_ENDPOINT: PRODUCTION_ENDPOINT,
  };
  let fetches = 0;
  let puts = 0;
  await assert.rejects(() => bootstrapDesktopRuntimePreflightCanary({
    environment,
    client: {
      getBucketVersioning: async () => ({ status: 200, versionStatus: "Enabled" }),
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: MINIMUM_WORM_DAYS }),
      put: async () => { puts += 1; },
    },
    fetchImpl: async () => { fetches += 1; return new Response("missing", { status: 404 }); },
  }), /Bucket versioning is Enabled/u);
  assert.equal(fetches, 0);
  assert.equal(puts, 0);

  await assert.rejects(() => bootstrapDesktopRuntimePreflightCanary({
    environment,
    client: {
      getBucketVersioning: async () => ({ status: 200, versionStatus: undefined }),
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: MINIMUM_WORM_DAYS }),
      put: async () => { puts += 1; },
    },
    fetchImpl: async () => new Response("unexpected", { status: 200 }),
  }), /public Canary bytes differ/u);
  assert.equal(puts, 0);
});

test("bootstrap rejects a same-key PUT that unexpectedly succeeds", async () => {
  const environment = {
    CATALYST_OSS_ACCESS_KEY_ID: "LTAI-bootstrap-id",
    CATALYST_OSS_ACCESS_KEY_SECRET: "bootstrap-secret",
    CATALYST_OSS_BUCKET: PRODUCTION_BUCKET,
    CATALYST_OSS_ENDPOINT: PRODUCTION_ENDPOINT,
  };
  await assert.rejects(() => bootstrapDesktopRuntimePreflightCanary({
    environment,
    client: {
      getBucketVersioning: async () => ({ status: 200, versionStatus: undefined }),
      getBucketWorm: async () => ({ status: 200, state: "Locked", days: MINIMUM_WORM_DAYS }),
      put: async () => ({ status: 200 }),
    },
    fetchImpl: async () => new Response(DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY, { status: 200 }),
  }), /ForbidOverwrite=true is not enforced/u);
});

test("publishes one immutable workflow-scoped coordination fragment and verifies public bytes", async () => {
  const workflowCommit = "a".repeat(40);
  const fragment = {
    schemaVersion: 1,
    workflowCommit,
    platform: "windows-x64",
    component: { name: "funasr" },
  };
  const objectKey = desktopRuntimeCoordinationFragmentKey({
    workflowCommit,
    platform: fragment.platform,
    component: fragment.component.name,
  });
  const expectedBytes = Buffer.from(`${JSON.stringify(fragment, null, 2)}\n`, "utf8");
  const puts = [];
  const result = await publishDesktopRuntimeCoordinationFragment(fragment, {
    client: {
      put: async (key, bytes, options) => {
        puts.push({ key, bytes: Buffer.from(bytes), options });
        return { status: 200 };
      },
    },
    fetchImpl: async (url) => {
      assert.equal(url, `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${objectKey}`);
      return new Response(expectedBytes, {
        status: 200,
        headers: {
          "cache-control": DESKTOP_RUNTIME_CACHE_CONTROL,
          "content-length": String(expectedBytes.length),
          "content-type": "application/json",
        },
      });
    },
  });

  assert.equal(result.objectKey, objectKey);
  assert.equal(result.alreadyExisted, false);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].key, objectKey);
  assert.deepEqual(puts[0].bytes, expectedBytes);
  assert.deepEqual(puts[0].options.headers, {
    "Cache-Control": DESKTOP_RUNTIME_CACHE_CONTROL,
    "Content-MD5": createHash("md5").update(expectedBytes).digest("base64"),
    "Content-Type": "application/json",
    "x-oss-forbid-overwrite": "true",
  });
});

test("fetches the exact complete coordination fragment set without listing OSS", async () => {
  const workflowCommit = "b".repeat(40);
  const fragmentsByUrl = new Map();
  for (const [platform, components] of [
    ["darwin-arm64", ["funasr"]],
    ["windows-x64", ["funasr"]],
  ]) {
    for (const component of components) {
      const fragment = {
        schemaVersion: 1,
        workflowCommit,
        platform,
        component: { name: component },
      };
      const key = desktopRuntimeCoordinationFragmentKey({ workflowCommit, platform, component });
      fragmentsByUrl.set(
        `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/${key}`,
        `${JSON.stringify(fragment, null, 2)}\n`,
      );
    }
  }
  const requested = [];
  const fragments = await fetchDesktopRuntimeCoordinationFragments({
    workflowCommit,
    fetchImpl: async (url) => {
      requested.push(url);
      const body = fragmentsByUrl.get(url);
      return new Response(body ?? "missing", {
        status: body ? 200 : 404,
        headers: body ? { "content-type": "application/json" } : {},
      });
    },
  });

  assert.equal(fragments.length, 2);
  assert.equal(requested.length, 2);
  assert.equal(new Set(requested).size, 2);
  assert.ok(fragments.every((fragment) => fragment.workflowCommit === workflowCommit));
});

test("the publisher source never prints or serializes production credentials", async () => {
  const source = await readFile(
    new URL("./publish-desktop-runtime-components.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /JSON\.stringify\([^\n]*(?:accessKey|credential|environment)/iu);
  assert.doesNotMatch(source, /console\.(?:log|error)\([^\n]*(?:accessKey|secret)/iu);
});

test("the OSS verifier requires the explicit verify-only boundary", async () => {
  const source = await readFile(
    new URL("./verify-desktop-runtime-oss.mjs", import.meta.url),
    "utf8",
  );
  assert.match(source, /--verify-only/u);
  assert.match(source, /verifyDesktopRuntimePublisherEnvironment/u);
  assert.doesNotMatch(source, /planDesktopRuntimeObjects|publishDesktopRuntimeObject/u);
});

test("the OSS bootstrap CLI can only create the fixed preflight Canary", async () => {
  const source = await readFile(
    new URL("./bootstrap-desktop-runtime-oss.mjs", import.meta.url),
    "utf8",
  );
  assert.match(source, /--bootstrap-canary/u);
  assert.match(source, /bootstrapDesktopRuntimePreflightCanary/u);
  assert.doesNotMatch(source, /planDesktopRuntimeObjects|publishDesktopRuntimeObject/u);
});

test("Windows component preparation signs unsigned PE payloads and verifies every payload", async () => {
  const source = await readFile(
    new URL("../packaging/platform/windows/sign-runtime-components.ps1", import.meta.url),
    "utf8",
  );
  assert.match(source, /Get-AuthenticodeSignature/u);
  assert.match(source, /signtool\.exe/u);
  assert.match(source, /\/fd\s+sha256/iu);
  assert.match(source, /\/tr\s+\$Timestamp\.AbsoluteUri/iu);
  assert.match(source, /'\.exe', '\.dll', '\.pyd', '\.node'/u);
  assert.match(source, /runtime\\python/u);
  assert.match(source, /runtime\\pandoc/u);
  assert.doesNotMatch(source, /runtime\\officecli/u);
  assert.match(source, /runtime\\node/u);
  assert.match(source, /runtime\\powershell/u);
  assert.match(source, /funasr/u);
  assert.match(source, /\$Component/u);
  assert.match(source, /Test-AcceptableAuthenticodeSignature/u);
  assert.match(source, /if \(-not \$AllowUntrusted\) \{ return \$false \}/u);
  assert.match(source, /Status -ne 'UnknownError'/u);
  assert.match(source, /certificate\.Thumbprint -eq \$ExpectedThumbprint/u);
});

test("Windows component preparation preserves hash-locked PowerShell vendor signatures", async () => {
  const source = await readFile(
    new URL("../packaging/platform/windows/sign-runtime-components.ps1", import.meta.url),
    "utf8",
  );
  assert.match(source, /function Test-ReviewedVendorAuthenticodeSignature/u);
  assert.match(source, /runtime\/powershell\/7\//u);
  assert.match(source, /Microsoft Corporation/u);
  assert.match(source, /'\.NET'/u);
  assert.match(source, /Microsoft Windows/u);
  assert.match(source, /Microsoft 3rd Party Application Component/u);
  assert.match(source, /Microsoft Windows Software Compatibility Publisher/u);
  assert.match(source, /'\.NET DAC'/u);
  assert.match(source, /\$filesToSign \+= \$file/u);
  assert.doesNotMatch(source, /if \(\$signature\.Status -eq 'Valid'\) \{ return \$true \}/u);
});

test("Windows component signing preserves array semantics for a single PE payload", async () => {
  const source = await readFile(
    new URL("../packaging/platform/windows/sign-runtime-components.ps1", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /\$files\s*=\s*@\(\s*@\([\s\S]*?\)\s*\|\s*Sort-Object -Unique\s*\)/u,
    "a singleton sorted PE inventory must remain an array before .Count is read",
  );
  assert.match(
    source,
    /\$records\s*=\s*@\(\s*foreach\s*\(\$file in \$files\)/u,
    "a singleton verification record must remain an array before .Count is read",
  );
});

test("Windows component signing repairs an unsigned dangling PE certificate table before SignTool", async () => {
  const source = await readFile(
    new URL("../packaging/platform/windows/sign-runtime-components.ps1", import.meta.url),
    "utf8",
  );
  const repair = source.indexOf("Repair-DanglingCertificateTable -Path $file");
  const signing = source.indexOf("Invoke-SignBatch `");
  assert.notEqual(repair, -1);
  assert.ok(repair < signing, "the malformed certificate directory must be repaired before signing");
  assert.match(source, /certificateEnd\s+-gt\s+\$stream\.Length/u);
  assert.match(source, /Write\(\[byte\[\]\]::new\(8\)/u);
});

test("Windows component signing retries a transient SimplySign batch and still fails closed", async () => {
  const source = await readFile(
    new URL("../packaging/platform/windows/sign-runtime-components.ps1", import.meta.url),
    "utf8",
  );
  assert.match(source, /function Invoke-SignBatch/u);
  assert.match(source, /for \(\$attempt = 1; \$attempt -le 4; \$attempt\+\+\)/u);
  assert.match(source, /Start-Sleep -Seconds 15/u);
  assert.match(source, /if \(\$attempt -eq 4\) \{\s*throw/u);
});

test("Windows ad-hoc release is an explicit fail-closed break-glass path", async () => {
  const [preparation, signer] = await Promise.all([
    readFile(new URL("../prepare-electron-vendor.mjs", import.meta.url), "utf8"),
    readFile(new URL("../packaging/platform/windows/sign-runtime-components.ps1", import.meta.url), "utf8"),
  ]);
  assert.match(preparation, /CATALYST_WINDOWS_ADHOC_RELEASE\s*===\s*"1"/u);
  assert.match(preparation, /-AllowUntrustedCertificate/u);
  assert.match(signer, /\[switch\]\$AllowUntrustedCertificate/u);
  assert.match(signer, /\$signature\.Status\s+-ne\s+'UnknownError'/u);
  assert.match(signer, /\$certificate\.Thumbprint\s+-eq\s+\$ExpectedThumbprint/u);
  assert.match(signer, /GetNameInfo\([\s\S]*?\)\s+-eq\s+\$ExpectedPublisher/u);
});

test("formal macOS packaging preserves valid upstream Runtime signatures", async () => {
  const source = await readFile(
    new URL("../prepare-electron-vendor.mjs", import.meta.url),
    "utf8",
  );
  assert.match(source, /MACOS_CATALYST_OWNED_RUNTIME_PREFIXES/u);
  assert.doesNotMatch(
    source,
    /const ownedRelativePrefixes = \[[^\]]*runtime\/(?:pandoc|node)/su,
  );
});

test("release preflight accepts only a complete published content-addressed lock", async () => {
  const lock = publishedLockFixture();
  assert.deepEqual(validatePublishedDesktopRuntimeLock(lock).platforms, [
    "darwin-arm64", "windows-x64",
  ]);
  const v3 = publishedLockFixture(3);
  assert.deepEqual(validatePublishedDesktopRuntimeLock(v3).platforms, [
    "darwin-arm64", "windows-x64",
  ]);
  const mixed = structuredClone(v3);
  mixed.platforms["darwin-arm64"].manifestDigest = "3".repeat(64);
  assert.throws(() => validatePublishedDesktopRuntimeLock(mixed), /lock is incomplete/u);
  assert.throws(
    () => validatePublishedDesktopRuntimeLock({ ...lock, published: false }),
    /not active/u,
  );
  const tampered = structuredClone(lock);
  tampered.platforms["windows-x64"].components[0].url = "https://example.com/python.zip";
  assert.throws(() => validatePublishedDesktopRuntimeLock(tampered), /URL is not immutable/u);

  let gets = 0;
  await verifyPublishedDesktopRuntimeLock(lock, {
    fetchImpl: async (url) => {
      gets += 1;
      const component = Object.values(lock.platforms).flatMap(({ components }) => components)
        .find((candidate) => candidate.url === url);
      const bytes = Buffer.from(component.name);
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-length": String(bytes.length),
          "content-type": "application/zip",
          "cache-control": DESKTOP_RUNTIME_CACHE_CONTROL,
        },
      });
    },
  });
  assert.equal(gets, 2);
});

test("activation rejects a platform whose component set is incomplete before public reads", async () => {
  const lock = publishedLockFixture();
  lock.published = false;
  lock.platforms["darwin-arm64"].components = [];
  let fetches = 0;
  await assert.rejects(
    () => verifyCompleteLock(lock, {
      fetchImpl: async () => {
        fetches += 1;
        return new Response();
      },
    }),
    /component set is invalid/u,
  );
  assert.equal(fetches, 0);
});

function publishedLockFixture(schemaVersion = 2) {
  const platforms = {};
  for (const [platform, names] of Object.entries({
    "darwin-arm64": ["funasr"],
    "windows-x64": ["funasr"],
  })) {
    const components = names.map((name, index) => {
        const contentId = (index + (platform === "darwin-arm64" ? 4 : 10)).toString(16).repeat(64);
        const bytes = Buffer.from(name);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const archiveIdentity = schemaVersion === 2 ? contentId : sha256;
        return {
          name,
          contentId,
          url: `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/desktop-runtime/v${schemaVersion === 2 ? 1 : 3}/${platform}/${name}/${contentId}/${archiveIdentity}.zip`,
          length: bytes.length,
          sha256,
          manifestSha256: contentId,
          fileCount: 1,
          unpackedLength: 1,
        };
      });
    platforms[platform] = {
      componentSetId: desktopRuntimeComponentSetId({
        platform, components, identityVersion: schemaVersion === 2 ? 1 : 2,
      }),
      ...(schemaVersion === 2 ? { manifestDigest: "3".repeat(64) } : {}),
      components,
    };
  }
  return {
    schemaVersion,
    published: true,
    signingKeyId: "runtime-release-root-2026-01",
    signingPublicKeyPem: "public key",
    platforms,
  };
}
