import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { mergeDesktopRuntimeLockFragments } from "./merge-desktop-runtime-lock-fragments.mjs";
import { planDesktopRuntimeComponents } from "./desktop-runtime-component-plan.mjs";

const PUBLIC_BASE = "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v3";
const REQUIRED = {
  "darwin-arm64": ["funasr"],
  "windows-x64": ["funasr"],
};

function fixture() {
  const fragments = [];
  const bytesByUrl = new Map();
  let fill = 4;
  for (const [platform, names] of Object.entries(REQUIRED)) {
    for (const name of names) {
      const contentId = fill.toString(16).repeat(64);
      fill += 1;
      const bytes = Buffer.from(`${platform}:${name}`);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const url = `${PUBLIC_BASE}/${platform}/${name}/${contentId}/${sha256}.zip`;
      bytesByUrl.set(url, bytes);
      fragments.push({
        schemaVersion: 2,
        workflowCommit: "a".repeat(40),
        platform,
        component: {
          name,
          inputFingerprint: createHash("sha256").update(`input:${platform}:${name}`).digest("hex"),
          sourceIdentity: createHash("sha256").update(`source:${platform}:${name}`).digest("hex"),
          published: true,
          verificationEvidence: {
            schemaVersion: 1,
            platform,
            component: name,
            contentId,
            archiveSha256: sha256,
            fileCount: 1,
            unpackedLength: bytes.length,
            kind: "data-only",
            verified: true,
          },
          contentId,
          url,
          length: bytes.length,
          sha256,
          manifestSha256: contentId,
          fileCount: 1,
          unpackedLength: bytes.length,
        },
      });
    }
  }
  return {
    baseLock: {
      schemaVersion: 2,
      published: false,
      signingKeyId: "runtime-release-root-2026-01",
      signingPublicKeyPem: "public key",
      platforms: {},
    },
    bytesByUrl,
    fragments,
  };
}

function publicFetch(bytesByUrl) {
  return async (url) => {
    const bytes = bytesByUrl.get(url);
    return new Response(bytes ?? "missing", {
      status: bytes ? 200 : 404,
      headers: bytes ? {
        "content-length": String(bytes.length),
        "content-type": "application/zip",
        "cache-control": "public,max-age=31536000,immutable",
      } : {},
    });
  };
}

test("merges complete fragments deterministically and records lock/audit provenance", async () => {
  const input = fixture();
  const result = await mergeDesktopRuntimeLockFragments({
    baseLock: input.baseLock,
    fragments: [...input.fragments].reverse(),
    requiredPlatforms: Object.keys(REQUIRED),
    workflowCommit: "a".repeat(40),
    fetchImpl: publicFetch(input.bytesByUrl),
  });
  assert.equal(result.lock.schemaVersion, 3);
  assert.equal(result.lock.published, true);
  assert.deepEqual(Object.keys(result.lock.platforms).sort(), Object.keys(REQUIRED).sort());
  for (const platform of Object.keys(REQUIRED)) {
    assert.deepEqual(
      result.lock.platforms[platform].components.map(({ name }) => name),
      [...REQUIRED[platform]].sort(),
    );
    assert.equal("inputFingerprint" in result.lock.platforms[platform].components[0], false);
  }
  assert.equal(result.provenance.schemaVersion, 2);
  assert.equal(result.provenance.workflowCommit, "a".repeat(40));
  assert.equal(
    result.provenance.lockDigest,
    createHash("sha256").update(`${JSON.stringify(result.lock, null, 2)}\n`).digest("hex"),
  );
  assert.ok(result.provenance.platforms["windows-x64"].components.every(
    ({ inputFingerprint, sourceIdentity }) => /^[0-9a-f]{64}$/u.test(inputFingerprint)
      && /^[0-9a-f]{64}$/u.test(sourceIdentity),
  ));
  assert.equal(result.provenance.platforms["windows-x64"].schemaVersion, 2);
  const active = result.provenance.platforms["windows-x64"];
  const nextPlan = planDesktopRuntimeComponents({
    platform: "windows-x64",
    desired: {
      schemaVersion: 2,
      platform: "windows-x64",
      components: active.components.map(({ name, inputFingerprint, sourceIdentity }) => ({
        name, fingerprint: inputFingerprint, sourceIdentity,
      })),
    },
    activeLock: active,
  });
  assert.deepEqual(nextPlan.components.map(({ decision }) => decision), ["reuse"]);
});

test("explicit recovery derives canonical URLs for immutable fragments from the affected publisher", async () => {
  const input = fixture();
  for (const fragment of input.fragments) delete fragment.component.url;
  const requested = [];

  const result = await mergeDesktopRuntimeLockFragments({
    baseLock: input.baseLock,
    fragments: input.fragments,
    requiredPlatforms: Object.keys(REQUIRED),
    workflowCommit: "a".repeat(40),
    recoverMissingComponentUrl: true,
    fetchImpl: async (url, options) => {
      requested.push(url);
      assert.equal(options.method, undefined);
      const bytes = input.bytesByUrl.get(url);
      return new Response(bytes ?? "missing", {
        status: bytes ? 200 : 404,
        headers: bytes ? {
          "content-length": String(bytes.length),
          "content-type": "application/zip",
          "cache-control": "public,max-age=31536000,immutable",
        } : {},
      });
    },
  });

  assert.equal(requested.length, 2);
  for (const [platform, { components }] of Object.entries(result.lock.platforms)) {
    for (const component of components) {
      assert.equal(
        component.url,
        `${PUBLIC_BASE}/${platform}/${component.name}/${component.contentId}/${component.sha256}.zip`,
      );
    }
  }
});

test("rejects missing, duplicate, mixed-commit, unpublished, or unsigned fragments", async () => {
  for (const mutate of [
    (value) => value.fragments.pop(),
    (value) => value.fragments.push(structuredClone(value.fragments[0])),
    (value) => { value.fragments[0].workflowCommit = "d".repeat(40); },
    (value) => { value.fragments[0].component.published = false; },
    (value) => { value.fragments[0].component.verificationEvidence.verified = false; },
  ]) {
    const input = fixture();
    mutate(input);
    await assert.rejects(() => mergeDesktopRuntimeLockFragments({
      baseLock: input.baseLock,
      fragments: input.fragments,
      requiredPlatforms: Object.keys(REQUIRED),
      workflowCommit: "a".repeat(40),
      fetchImpl: publicFetch(input.bytesByUrl),
    }), /fragment|component|workflow|source|published|signature/u);
  }
});
