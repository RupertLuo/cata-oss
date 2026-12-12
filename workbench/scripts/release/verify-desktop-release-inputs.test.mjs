import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildReleaseInputs,
  parseArguments,
  stableJson,
  validateReleaseIdentity,
} from "./verify-desktop-release-inputs.mjs";
import { componentSourceIdentity } from "./desktop-runtime-component-identity.mjs";
import { desktopRuntimeComponentSetId } from "./desktop-runtime-oss.mjs";

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function write(root, relativePath, value) {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof value === "string" ? value : json(value));
}

function asset(id) {
  return {
    url: `https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/${id}`,
    length: 10,
    sha256: "9".repeat(64),
  };
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "catalyst-desktop-release-inputs-"));
  write(root, "apps/desktop/package.json", { name: "@catalyst/desktop", version: "0.1.4" });
  write(root, "runtime/runtime-release.lock.json", {
    schemaVersion: 3,
    signingKeyId: "runtime-release-root-2026-01",
    signingPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nkey\n-----END PUBLIC KEY-----\n",
    platforms: {
      "darwin-arm64": {
        releaseTag: "runtime-v0.1.0-dev.19", runtimeVersion: "0.1.0-dev.19",
        catalystPackageVersion: "0.1.0", codexRevision: "a".repeat(40),
        privateSkillBundleFormat: 4, privateProtocolVersion: 39,
        protocolSchemaDigest: "b".repeat(64), sourceCommit: "c".repeat(40),
        archive: asset(1), manifest: asset(2), signature: asset(3),
      },
      "windows-x64": {
        releaseTag: "runtime-v0.1.0-dev.20", runtimeVersion: "0.1.0-dev.20",
        catalystPackageVersion: "0.1.0", codexRevision: "d".repeat(40),
        privateSkillBundleFormat: 4, privateProtocolVersion: 40,
        protocolSchemaDigest: "e".repeat(64), sourceCommit: "f".repeat(40),
        archive: asset(4), manifest: asset(5), signature: asset(6),
      },
    },
  });
  write(root, "runtime/skill-release.lock.json", {
    schemaVersion: 2,
    releaseId: "skills-v2026.07.17.1",
    releaseSequence: 9,
    bundleFormatVersion: 4,
    minimumAppServerVersion: "0.1.0",
    maximumAppServerVersion: "0.1.0",
    minimumPrivateProtocolVersion: 39,
    maximumPrivateProtocolVersion: 40,
  });
  const funasrLock = {
    schemaVersion: 3,
    signingKeyId: "runtime-release-root-2026-01",
    signingPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA7pY8hSVTkBJmHx7dyR5Yt6Z9dlgIoZKVm8AHPlA9H5s=\n-----END PUBLIC KEY-----\n",
    platforms: {
      "darwin-arm64": {
        releaseTag: "v0.1.0-rc.3", version: "0.1.0-rc.3", sourceCommit: "c".repeat(40),
      },
      "windows-x64": {
        releaseTag: "v0.1.0-rc.4", version: "0.1.0-rc.4", sourceCommit: "e".repeat(40),
        sourceRevision: "d".repeat(40),
      },
    },
  };
  write(root, "runtime/funasr-release.lock.json", funasrLock);
  write(root, "runtime/desktop-bundled-source.lock.json", {
    schemaVersion: 1,
    repository: "RupertLuo/catalyst-codex-private",
    sourceCommit: "f".repeat(40),
    codexRepository: "RupertLuo/codex",
    codexRevision: "d".repeat(40),
    catalystPackageVersion: "0.1.0",
    privateSkillBundleFormat: 4,
    privateProtocolVersion: 40,
    protocolSchemaDigest: "e".repeat(64),
  });
  const desktopRuntimeLock = desktopRuntimeLockFixture();
  write(root, "runtime/desktop-runtime.lock.json", desktopRuntimeLock);
  // Provenance attests the same component bytes the published lock points at; the
  // sourceIdentity is retained because the component pipeline still records it, but the
  // release gate no longer derives it from the FunASR lock.
  write(root, "runtime/desktop-runtime.provenance.json", {
    schemaVersion: 1,
    platforms: Object.fromEntries(Object.entries(funasrLock.platforms).map(
      ([platform, lockedSource]) => [platform, {
        schemaVersion: 1,
        platform,
        components: [{
          name: "funasr",
          contentId: desktopRuntimeLock.platforms[platform].components
            .find(({ name }) => name === "funasr").contentId,
          sourceIdentity: componentSourceIdentity({ ...lockedSource, payload: "models-only" }),
        }],
      }],
    )),
  });
  return root;
}

function desktopRuntimeLockFixture() {
  const platforms = {};
  for (const [platform, names] of Object.entries({
    "darwin-arm64": ["funasr"],
    "windows-x64": ["funasr"],
  })) {
    const components = names.map((name, index) => {
      const contentId = (index + (platform === "darwin-arm64" ? 4 : 10)).toString(16).repeat(64);
      return {
        name, contentId,
        url: `https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v1/${platform}/${name}/${contentId}/${contentId}.zip`,
        length: 10, sha256: "9".repeat(64), manifestSha256: contentId,
        fileCount: 1, unpackedLength: 10,
      };
    });
    platforms[platform] = {
      componentSetId: desktopRuntimeComponentSetId({ platform, components }),
      manifestDigest: "3".repeat(64),
      components,
    };
  }
  return {
    schemaVersion: 2, published: true, signingKeyId: "runtime-release-root-2026-01",
    signingPublicKeyPem: "public-key", platforms,
  };
}

test("requires the desktop tag to match the package version", () => {
  assert.equal(validateReleaseIdentity({
    tag: "desktop-v0.1.4",
    version: "0.1.4",
    releaseStatus: "windows-complete",
  }).version, "0.1.4");
  assert.throws(() => validateReleaseIdentity({
    tag: "desktop-v0.1.5",
    version: "0.1.4",
    releaseStatus: "windows-complete",
  }), /tag_version_mismatch/u);
});

test("accepts only explicit complete release states", () => {
  for (const releaseStatus of ["windows-complete", "cross-platform-complete"]) {
    assert.equal(validateReleaseIdentity({
      tag: "desktop-v0.1.4",
      version: "0.1.4",
      releaseStatus,
    }).releaseStatus, releaseStatus);
  }
  assert.throws(() => validateReleaseIdentity({
    tag: "desktop-v0.1.4",
    version: "0.1.4",
    releaseStatus: "stable",
  }), /release_status_invalid/u);
});

test("reads all release identities from lock files without overrides", () => {
  const root = fixture();
  try {
    assert.deepEqual(buildReleaseInputs({
      root,
      tag: "desktop-v0.1.4",
      releaseStatus: "windows-complete",
    }), {
      schemaVersion: 2,
      tag: "desktop-v0.1.4",
      version: "0.1.4",
      releaseStatus: "windows-complete",
      bundledSource: {
        catalystPackageVersion: "0.1.0",
        codexRevision: "d".repeat(40),
        privateSkillBundleFormat: 4,
        privateProtocolVersion: 40,
        protocolSchemaDigest: "e".repeat(64),
        sourceCommit: "f".repeat(40),
      },
      skills: {
        releaseId: "skills-v2026.07.17.1",
        releaseSequence: 9,
        bundleFormatVersion: 4,
        minimumAppServerVersion: "0.1.0",
        maximumAppServerVersion: "0.1.0",
        minimumPrivateProtocolVersion: 39,
        maximumPrivateProtocolVersion: 40,
      },
      funasr: {
        releaseTag: "v0.1.0-rc.4",
        version: "0.1.0-rc.4",
        sourceCommit: "e".repeat(40),
        signingKeyId: "runtime-release-root-2026-01",
        platforms: ["darwin-arm64", "windows-x64"],
        platformSourceRevisions: { "windows-x64": "d".repeat(40) },
      },
      externalRuntime: {
        platforms: ["darwin-arm64", "windows-x64"],
        componentSetIds: {
          "darwin-arm64": desktopRuntimeLockFixture().platforms["darwin-arm64"].componentSetId,
          "windows-x64": desktopRuntimeLockFixture().platforms["windows-x64"].componentSetId,
        },
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requires signed schema three FunASR and Windows assets for a Windows release", () => {
  const root = fixture();
  try {
    const lockPath = path.join(root, "runtime/funasr-release.lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    write(root, "runtime/funasr-release.lock.json", { ...lock, schemaVersion: 1 });
    assert.throws(() => buildReleaseInputs({
      root, tag: "desktop-v0.1.4", releaseStatus: "windows-complete",
    }), /funasr_lock_schema_invalid/u);

    write(root, "runtime/funasr-release.lock.json", {
      ...lock, platforms: { "darwin-arm64": {} },
    });
    assert.throws(() => buildReleaseInputs({
      root, tag: "desktop-v0.1.4", releaseStatus: "windows-complete",
    }), /windows_release_platform_missing/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release validation reads bundled compatibility from the source lock, not historical Runtime", () => {
  const root = fixture();
  try {
    write(root, "runtime/runtime-release.lock.json", { schemaVersion: 0, stale: true });
    assert.doesNotThrow(() => buildReleaseInputs({
      root, tag: "desktop-v0.1.4", releaseStatus: "cross-platform-complete",
    }));
    const lockPath = path.join(root, "runtime/desktop-bundled-source.lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    lock.privateProtocolVersion = 38;
    write(root, "runtime/desktop-bundled-source.lock.json", lock);
    assert.throws(() => buildReleaseInputs({
      root, tag: "desktop-v0.1.4", releaseStatus: "windows-complete",
    }), /runtime_skill_protocol_incompatible/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("blocks desktop release metadata while the external Runtime lock is inactive", () => {
  const root = fixture();
  try {
    const lockPath = path.join(root, "runtime/desktop-runtime.lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    write(root, "runtime/desktop-runtime.lock.json", { ...lock, published: false });
    assert.throws(() => buildReleaseInputs({
      root, tag: "desktop-v0.1.4", releaseStatus: "windows-complete",
    }), /desktop_runtime_lock_invalid/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("blocks desktop release metadata when provenance attests other component bytes", () => {
  const root = fixture();
  try {
    const provenancePath = path.join(root, "runtime/desktop-runtime.provenance.json");
    const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
    provenance.platforms["windows-x64"].components[0].contentId = "0".repeat(64);
    write(root, "runtime/desktop-runtime.provenance.json", provenance);
    assert.throws(() => buildReleaseInputs({
      root, tag: "desktop-v0.1.4", releaseStatus: "windows-complete",
    }), /desktop_runtime_source_stale/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("allows release when the model component identity no longer tracks the FunASR lock", () => {
  // FunASR releases ship binaries only; model bytes are published separately, so a
  // sourceIdentity that no longer matches the FunASR lock must not block a release.
  const root = fixture();
  try {
    const provenancePath = path.join(root, "runtime/desktop-runtime.provenance.json");
    const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
    provenance.platforms["windows-x64"].components[0].sourceIdentity = "0".repeat(64);
    write(root, "runtime/desktop-runtime.provenance.json", provenance);
    assert.doesNotThrow(() => buildReleaseInputs({
      root, tag: "desktop-v0.1.4", releaseStatus: "windows-complete",
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects command-line attempts to override locked identities", () => {
  assert.throws(
    () => parseArguments(["--tag", "desktop-v0.1.4", "--runtime-release", "other"]),
    /unknown_argument/u,
  );
});

test("emits stable newline-terminated JSON", () => {
  assert.equal(stableJson({ z: 1, a: { y: 2, b: 3 } }), '{"a":{"b":3,"y":2},"z":1}\n');
});

test("desktop release workflow delegates metadata validation to the strict script", () => {
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const workflow = readFileSync(
    path.join(repositoryRoot, ".github/workflows/desktop-release.yml"),
    "utf8",
  );
  assert.match(workflow, /node scripts\/release\/verify-desktop-release-inputs\.mjs/u);
  assert.match(workflow, /--release-status cross-platform-complete/u);
  assert.match(workflow, /gh run watch "\$ci_run"[\s\S]*--exit-status/u);
  assert.doesNotMatch(workflow, /const releaseLock = require/u);
});
