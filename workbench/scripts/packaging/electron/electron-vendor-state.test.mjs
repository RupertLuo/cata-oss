import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ELECTRON_VENDOR_FULL_SCHEMA_VERSION,
  ELECTRON_VENDOR_SCHEMA_VERSION,
  stableVendorPaths,
  vendorManifestMatches,
} from "./electron-vendor-state.mjs";
import { vendorPayloadMatches } from "./electron-vendor-cache.mjs";
import {
  createPackagedBundledManifest,
  removePackagedFunAsrModels,
  removePackagedNodeRuntime,
  validateDesktopBundledRuntime,
} from "../runtime/desktop-bundled-runtime.mjs";
import { materializeLockedAssets } from "../release-assets/locked-release-assets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const lockedAsset = {
  url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/1",
  length: 10,
  sha256: "a".repeat(64),
};
const runtime = {
  schemaVersion: 3,
  signingKeyId: "runtime-key",
  signingPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nkey\n-----END PUBLIC KEY-----\n",
  platforms: {
    "darwin-arm64": {
      releaseTag: "runtime-v0.1.0-dev.7",
      runtimeVersion: "0.1.0-dev.7",
      catalystPackageVersion: "0.1.0",
      codexRevision: "b".repeat(40),
      privateSkillBundleFormat: 3,
      privateProtocolVersion: 39,
      protocolSchemaDigest: "c".repeat(64),
      sourceCommit: "d".repeat(40),
      archive: lockedAsset,
      manifest: lockedAsset,
      signature: lockedAsset,
    },
  },
};
const manifestBytes = Buffer.from('{"schemaVersion":1}\n');
const bundleBytes = Buffer.from("private skills fixture");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function writeBundledRuntime(rootDirectory, overrides = {}) {
  const payloads = {
    "bin/catalyst-app-server": Buffer.from("app-server"),
    "codex-package.json": Buffer.from("{}\n"),
    "protocol/manifest.json": Buffer.from("{}\n"),
  };
  for (const [relative, payload] of Object.entries(payloads)) {
    const target = path.join(rootDirectory, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, payload);
  }
  const identity = {
    schemaVersion: 1,
    artifactClass: "desktop-bundled-runtime",
    platform: "darwin-arm64",
    sourceCommit: "1".repeat(40),
    codexRevision: "2".repeat(40),
    catalystPackageVersion: "0.1.0",
    privateProtocolVersion: 41,
    protocolSchemaDigest: "3".repeat(64),
  };
  const manifest = {
    ...identity,
    files: Object.entries(payloads).map(([relative, payload]) => ({
      path: relative,
      length: payload.length,
      sha256: sha256(payload),
    })),
    ...overrides,
  };
  await writeFile(
    path.join(rootDirectory, "bundled-runtime-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return { identity, manifest, payloads };
}

const skills = {
  releaseId: "skills-v1",
  manifest: { length: manifestBytes.length, sha256: sha256(manifestBytes) },
  bundle: { length: bundleBytes.length, sha256: sha256(bundleBytes) },
};
const funasr = { version: "0.1.0-rc.2", contentId: "d".repeat(64) };
const active = {
  schemaVersion: 2,
  platform: "darwin-arm64",
  runtimeVersion: runtime.platforms["darwin-arm64"].runtimeVersion,
  privateProtocolVersion: runtime.platforms["darwin-arm64"].privateProtocolVersion,
  protocolSchemaDigest: runtime.platforms["darwin-arm64"].protocolSchemaDigest,
  skillReleaseId: skills.releaseId,
  runtimeContentId: "a".repeat(64),
  skillContentId: "b".repeat(64),
  coreContentId: "c".repeat(64),
  funasrVersion: funasr.version,
  funasrContentId: funasr.contentId,
};

test("defines schema v2 for development and schema v4 for composite production vendors", () => {
  assert.equal(ELECTRON_VENDOR_FULL_SCHEMA_VERSION, 2);
  assert.equal(ELECTRON_VENDOR_SCHEMA_VERSION, 4);
  assert.deepEqual(stableVendorPaths({
    agentRuntimeExecutable: "catalyst-app-server.exe",
    localBackendExecutable: "catalyst-core-service.exe",
    funasrBinary: "bin/catalyst-funasr.exe",
    funasrConfig: "config.json",
  }), {
    appServer: "bin/catalyst-app-server.exe",
    core: "bin/catalyst-core-service.exe",
    funasrBinary: "funasr/bin/catalyst-funasr.exe",
    funasrConfig: "funasr/config.json",
    privateSkillsRelease: "skills",
  });
});

test("formal vendors require exact bundled-source and external-component identities", () => {
  const components = { funasr: "1".repeat(64) };
  const composite = {
    schemaVersion: 4,
    platform: "darwin-arm64",
    bundled: {
      sourceCommit: runtime.platforms["darwin-arm64"].sourceCommit,
      codexRevision: runtime.platforms["darwin-arm64"].codexRevision,
      catalystPackageVersion: runtime.platforms["darwin-arm64"].catalystPackageVersion,
      privateSkillBundleFormat: runtime.platforms["darwin-arm64"].privateSkillBundleFormat,
      privateProtocolVersion: active.privateProtocolVersion,
      protocolSchemaDigest: active.protocolSchemaDigest,
      coreContentId: active.coreContentId,
      skillContentId: active.skillContentId,
      skillReleaseId: active.skillReleaseId,
      manifestPath: "bundled-manifest.json",
      manifestDigest: "e".repeat(64),
      paths: {
        core: "bin/core",
        appServer: "bin/app-server",
        privateSkillsRelease: "skills",
      },
    },
    external: {
      lockRelativePath: "desktop-runtime.lock.json",
      lockDigest: "f".repeat(64),
      componentSetId: "9".repeat(64),
      components,
    },
  };
  const options = {
    requireExternal: true,
    bundledSourceLock: {
      sourceCommit: runtime.platforms["darwin-arm64"].sourceCommit,
      codexRevision: runtime.platforms["darwin-arm64"].codexRevision,
      catalystPackageVersion: runtime.platforms["darwin-arm64"].catalystPackageVersion,
      privateSkillBundleFormat: runtime.platforms["darwin-arm64"].privateSkillBundleFormat,
      privateProtocolVersion: active.privateProtocolVersion,
      protocolSchemaDigest: active.protocolSchemaDigest,
    },
    skillContentId: active.skillContentId,
    externalLockDigest: "f".repeat(64),
    componentSetId: "9".repeat(64),
    componentContentIds: components,
  };
  assert.equal(vendorManifestMatches(
    composite, runtime, skills, funasr, active.coreContentId, "darwin-arm64", options,
  ), true);
  assert.equal(vendorManifestMatches(
    active, runtime, skills, funasr, active.coreContentId, "darwin-arm64", options,
  ), false);
  assert.equal(vendorManifestMatches(
    { ...composite, external: { ...composite.external, lockDigest: "0".repeat(64) } },
    runtime, skills, funasr, active.coreContentId, "darwin-arm64", options,
  ), false);
  assert.equal(vendorManifestMatches(
    { ...composite, runtimeIdentity: { runtimeContentId: active.runtimeContentId } },
    runtime, skills, funasr, active.coreContentId, "darwin-arm64", options,
  ), false);
});

test("rejects the obsolete content-addressed schema", () => {
  assert.equal(vendorManifestMatches(
    { ...active, schemaVersion: 1 },
    runtime,
    skills,
    funasr,
    active.coreContentId,
    "darwin-arm64",
  ), false);
});

test("rejects an Electron vendor built from a stale Local Backend binary", () => {
  assert.equal(vendorManifestMatches(
    active,
    runtime,
    skills,
    funasr,
    "e".repeat(64),
    "darwin-arm64",
  ), false);
});

test("accepts an Electron vendor whose release locks and Local Backend binary match", () => {
  assert.equal(vendorManifestMatches(
    active,
    runtime,
    skills,
    funasr,
    active.coreContentId,
    "darwin-arm64",
  ), true);
});

test("rejects an Electron vendor with missing or stale FunASR identity", () => {
  assert.equal(vendorManifestMatches(
    { ...active, funasrContentId: undefined },
    runtime,
    skills,
    funasr,
    active.coreContentId,
    "darwin-arm64",
  ), false);
  assert.equal(vendorManifestMatches(
    active,
    runtime,
    skills,
    { ...funasr, contentId: "e".repeat(64) },
    active.coreContentId,
    "darwin-arm64",
  ), false);
});

test("rejects an Electron vendor with stale Runtime protocol identity", () => {
  assert.equal(vendorManifestMatches(
    { ...active, privateProtocolVersion: 38 },
    runtime,
    skills,
    funasr,
    active.coreContentId,
    "darwin-arm64",
  ), false);
  assert.equal(vendorManifestMatches(
    { ...active, protocolSchemaDigest: "e".repeat(64) },
    runtime,
    skills,
    funasr,
    active.coreContentId,
    "darwin-arm64",
  ), false);
});

test("Electron launch and packaging refresh the verified Local Backend vendor", () => {
  const desktopPackage = JSON.parse(fs.readFileSync(
    path.join(root, "apps/desktop/package.json"),
    "utf8",
  ));

  for (const script of ["electron", "electron:pack"]) {
    assert.match(
      desktopPackage.scripts[script],
      /prepare-electron-vendor\.mjs/,
      `${script} must reject or refresh a stale Local Backend vendor before launch`,
    );
  }
  assert.match(desktopPackage.scripts.electron, /--run-profile development/u);
  assert.match(desktopPackage.scripts["electron:pack"], /--run-profile adhoc/u);
  assert.match(desktopPackage.scripts["electron:pack:mac:adhoc"], /build-macos-adhoc\.mjs/u);
  const adHocMacPackage = fs.readFileSync(
    path.join(root, "scripts/release/desktop/build-macos-adhoc.mjs"),
    "utf8",
  );
  assert.match(adHocMacPackage, /prepare-electron-vendor\.mjs/u);
  assert.match(adHocMacPackage, /"--run-profile", "adhoc"/u);
  assert.match(desktopPackage.scripts["electron:pack:mac"], /build-macos-desktop\.mjs/);
  assert.match(desktopPackage.scripts["electron:pack:win"], /build-windows-desktop\.mjs/);
  const formalMacRelease = fs.readFileSync(
    path.join(root, "scripts/release/desktop/build-macos-desktop.mjs"),
    "utf8",
  );
  assert.match(formalMacRelease, /prepare-electron-vendor\.mjs/);
  assert.match(formalMacRelease, /"--force"/);
  const windowsPackage = fs.readFileSync(
    path.join(root, "scripts/release/desktop/build-windows-desktop.mjs"),
    "utf8",
  );
  assert.match(windowsPackage, /prepare-electron-vendor\.mjs/u);
});

test("vendor preparation keeps development and packaged roots separate", () => {
  const source = fs.readFileSync(path.join(root, "scripts/prepare-electron-vendor.mjs"), "utf8");
  const builder = fs.readFileSync(
    path.join(root, "apps/desktop/electron-builder.config.mjs"),
    "utf8",
  );
  assert.match(source, /runProfileVendorRoot\(desktopRoot, platform, runProfile\)/u);
  assert.match(source, /migrateReusableLegacyVendor/u);
  assert.match(builder, /const packagedVendorRoot = runProfileVendorRoot/u);
  assert.match(builder, /from: packagedVendorRoot/u);
});

test("ad-hoc and development cache hits precede Release token and gh discovery", () => {
  const preparation = fs.readFileSync(
    path.join(root, "scripts/prepare-electron-vendor.mjs"),
    "utf8",
  );
  const core = fs.readFileSync(path.join(root, "crates/core-service/src/main.rs"), "utf8");
  const cacheAttempt = preparation.indexOf("withReleaseCredentialFallback(");
  const ghFallback = preparation.indexOf("return operation(await resolveReleaseToken())");
  assert.ok(cacheAttempt >= 0 && cacheAttempt < ghFallback);
  assert.match(preparation, /const initialToken = providedReleaseToken;/u);
  const stage = core.slice(core.indexOf("async fn run_stage_production_runtime"));
  assert.match(stage, /release_token,\r?\n/u);
  assert.doesNotMatch(stage, /ok_or\(ProductionStageCliError::Authentication\)/u);
});

test("Electron vendor preparation can consume a verified local FunASR package", () => {
  const source = fs.readFileSync(path.join(root, "scripts/prepare-electron-vendor.mjs"), "utf8");
  assert.match(source, /argument\("--local-funasr-root"\)/);
  assert.match(source, /argument\("--local-funasr-manifest"\)/);
  assert.match(source, /localPackageRoot:\s*localFunAsrRoot/);
  assert.match(source, /localManifestPath:\s*localFunAsrManifest/);
});

test("Electron vendor preparation writes one shallow stable tree", () => {
  const source = fs.readFileSync(path.join(root, "scripts/prepare-electron-vendor.mjs"), "utf8");
  assert.doesNotMatch(source, /path\.join\(incomingRoot, "releases"/u);
  assert.doesNotMatch(source, /path\.join\(incomingRoot, "core", coreContentId\)/u);
  assert.doesNotMatch(source, /path\.join\(incomingRoot, "funasr", funasr\.contentId\)/u);
  assert.match(
    source,
    /cp\(path\.join\(stageRoot, "runtime"\), incomingRoot, \{ recursive: true \}\)/u,
  );
  assert.match(source, /stableVendorPaths\(config\)/u);
});

test("Electron vendor rollback failure reaches only the sanitized static recorder", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts/packaging/electron/electron-vendor-activation.mjs"),
    "utf8",
  );
  assert.match(
    source,
    /recordElectronBestEffortFailure\("electron-vendor\.rollback", rollbackError\)/u,
  );
  assert.doesNotMatch(source, /console\.error\([^\n]*rollbackError/u);
});

test("Electron vendor cache verifies materialized private skill bytes", async (context) => {
  const vendor = await mkdtemp(path.join(os.tmpdir(), "catalyst-vendor-cache-"));
  context.after(() => rm(vendor, { force: true, recursive: true }));
  const fixtureActive = {
    ...active,
    core: "bin/core.exe",
    appServer: "bin/app-server.exe",
    privateSkillsRelease: "skills",
    funasrBinary: "funasr/bin/funasr.exe",
    funasrConfig: "funasr/config.json",
  };
  for (const relative of [
    fixtureActive.core, fixtureActive.appServer, fixtureActive.funasrBinary,
    fixtureActive.funasrConfig, "funasr/funasr-nano-sidecar",
    "funasr/lib/libfunasr.dylib", "funasr/licenses/FunASR-LICENSE.txt",
  ]) {
    const target = path.join(vendor, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "fixture");
  }
  await mkdir(path.join(vendor, "skills"), { recursive: true });
  await writeFile(path.join(vendor, "skills/private-skills-manifest.json"), manifestBytes);
  await writeFile(path.join(vendor, "skills/private-skills.bundle"), bundleBytes);
  assert.equal(await vendorPayloadMatches(vendor, fixtureActive, skills), true);

  await writeFile(path.join(vendor, "skills/private-skills.bundle"), Buffer.alloc(bundleBytes.length));
  assert.equal(await vendorPayloadMatches(vendor, fixtureActive, skills), false);
  await writeFile(path.join(vendor, "skills/private-skills.bundle"), "");
  assert.equal(await vendorPayloadMatches(vendor, fixtureActive, skills), false);
});

test("Electron vendor cache rejects an incomplete or corrupt key FunASR payload", async (context) => {
  const vendor = await mkdtemp(path.join(os.tmpdir(), "catalyst-funasr-probe-"));
  context.after(() => rm(vendor, { force: true, recursive: true }));
  const fixtureActive = {
    ...active,
    core: "bin/core",
    appServer: "bin/app-server",
    privateSkillsRelease: "skills",
    funasrBinary: "funasr/funasr",
    funasrConfig: "funasr/config.json",
  };
  const sidecar = path.join(vendor, "funasr/funasr-nano-sidecar");
  const bundledModel = path.join(vendor, "funasr/models/model.bin");
  for (const relative of [
    fixtureActive.core,
    fixtureActive.appServer,
    fixtureActive.funasrBinary,
    fixtureActive.funasrConfig,
    "funasr/funasr-nano-sidecar",
    "funasr/lib/libfunasr.dylib",
    "funasr/licenses/FunASR-LICENSE.txt",
  ]) {
    const target = path.join(vendor, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "fixture");
  }
  await mkdir(path.join(vendor, "skills"), { recursive: true });
  await writeFile(path.join(vendor, "skills/private-skills-manifest.json"), manifestBytes);
  await writeFile(path.join(vendor, "skills/private-skills.bundle"), bundleBytes);

  assert.equal(await vendorPayloadMatches(vendor, fixtureActive, skills), true);
  await unlink(sidecar);
  assert.equal(await vendorPayloadMatches(vendor, fixtureActive, skills), false);
  await writeFile(sidecar, "fixture");
  await mkdir(path.dirname(bundledModel), { recursive: true });
  await writeFile(bundledModel, "models must remain external");
  assert.equal(await vendorPayloadMatches(vendor, fixtureActive, skills), false);
});

test("formal vendor preparation assembles and verifies a model-external schema-v4 tree", () => {
  const source = fs.readFileSync(path.join(root, "scripts/prepare-electron-vendor.mjs"), "utf8");
  assert.match(source, /CATALYST_MACOS_RELEASE/u);
  assert.match(source, /CATALYST_WINDOWS_RELEASE/u);
  assert.match(source, /validateDesktopBundledRuntime\(sourceRoot/u);
  assert.match(source, /createPackagedBundledManifest\(incoming/u);
  assert.match(
    source,
    /copyFile\(externalLockPath, path\.join\(incoming, "desktop-runtime\.lock\.json"\)\)/u,
  );
  assert.match(source, /schemaVersion:\s*ELECTRON_VENDOR_SCHEMA_VERSION/u);
});

test("schema-v4 cache verification accepts bundled runtimes but rejects bundled FunASR models", async (context) => {
  const vendor = await mkdtemp(path.join(os.tmpdir(), "catalyst-composite-vendor-"));
  context.after(() => rm(vendor, { force: true, recursive: true }));
  const payloads = {
    "bin/core": Buffer.from("core"),
    "bin/app-server": Buffer.from("app-server"),
    "skills/private-skills-manifest.json": manifestBytes,
    "skills/private-skills.bundle": bundleBytes,
    "protocol/schema.json": Buffer.from("protocol"),
    "runtime/python/bin/python3": Buffer.from("python"),
    "runtime/pandoc/bin/pandoc": Buffer.from("pandoc"),
    "funasr/bin/funasr": Buffer.from("funasr"),
    "funasr/config.json": Buffer.from("{}\n"),
    "desktop-runtime.lock.json": Buffer.from("lock"),
  };
  for (const [relative, payload] of Object.entries(payloads)) {
    const target = path.join(vendor, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, payload);
  }
  const bundledPayloads = Object.fromEntries(
    Object.entries(payloads).filter(([relative]) => relative !== "desktop-runtime.lock.json"),
  );
  const bundledManifest = {
    schemaVersion: 2,
    platform: "darwin-arm64",
    sourceCommit: runtime.platforms["darwin-arm64"].sourceCommit,
    codexRevision: runtime.platforms["darwin-arm64"].codexRevision,
    files: Object.entries(bundledPayloads).map(([relative, payload]) => ({
      path: relative,
      length: payload.length,
      sha256: sha256(payload),
      executable: false,
    })),
    links: [],
  };
  const bundledBytes = Buffer.from(`${JSON.stringify(bundledManifest)}\n`);
  await writeFile(path.join(vendor, "bundled-manifest.json"), bundledBytes);
  const composite = {
    schemaVersion: 4,
    platform: "darwin-arm64",
    bundled: {
      sourceCommit: runtime.platforms["darwin-arm64"].sourceCommit,
      codexRevision: runtime.platforms["darwin-arm64"].codexRevision,
      catalystPackageVersion: runtime.platforms["darwin-arm64"].catalystPackageVersion,
      privateSkillBundleFormat: runtime.platforms["darwin-arm64"].privateSkillBundleFormat,
      privateProtocolVersion: active.privateProtocolVersion,
      protocolSchemaDigest: active.protocolSchemaDigest,
      coreContentId: active.coreContentId,
      skillContentId: active.skillContentId,
      skillReleaseId: active.skillReleaseId,
      manifestPath: "bundled-manifest.json",
      manifestDigest: sha256(bundledBytes),
      paths: {
        core: "bin/core",
        appServer: "bin/app-server",
        privateSkillsRelease: "skills",
      },
    },
    external: {
      lockRelativePath: "desktop-runtime.lock.json",
      lockDigest: "f".repeat(64),
      componentSetId: "9".repeat(64),
      components: { funasr: "1".repeat(64) },
    },
  };
  await writeFile(path.join(vendor, "active.json"), JSON.stringify(composite));
  assert.equal(await vendorPayloadMatches(vendor, composite, skills), true);
  await writeFile(path.join(vendor, "desktop-runtime.lock.json"), "new independent lock");
  assert.equal(await vendorPayloadMatches(vendor, composite, skills), true);
  const bundledModel = path.join(vendor, "funasr", "models", "model.bin");
  await mkdir(path.dirname(bundledModel), { recursive: true });
  await writeFile(bundledModel, "must remain external");
  assert.equal(await vendorPayloadMatches(vendor, composite, skills), false);
});

test("Electron vendor preserves portable relative FunASR symlinks", () => {
  const source = fs.readFileSync(path.join(root, "scripts/prepare-electron-vendor.mjs"), "utf8");
  assert.match(
    source,
    /cp\(funasr\.root, funasrDirectory, \{ recursive: true, verbatimSymlinks: true \}\)/,
  );
});

test("locked Skill assets are streamed through a content-addressed cache", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-locked-assets-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const payload = Buffer.from("locked private skill");
  const asset = {
    url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/1",
    length: payload.length,
    sha256: sha256(payload),
    relativePath: "skills/private-skills.bundle",
  };
  let requests = 0;
  const first = await materializeLockedAssets({
    assets: [asset],
    cacheRoot: path.join(temporary, "cache"),
    outputRoot: path.join(temporary, "stage-one"),
    token: "secret-token",
    fetchImpl: async (url, options) => {
      requests += 1;
      assert.equal(url, asset.url);
      assert.equal(options.headers.authorization, "Bearer secret-token");
      return new Response(payload, { status: 200 });
    },
  });
  assert.equal(requests, 1);
  assert.equal(first[0].sha256, asset.sha256);
  assert.deepEqual(
    await readFile(path.join(temporary, "stage-one", asset.relativePath)),
    payload,
  );
  await materializeLockedAssets({
    assets: [asset],
    cacheRoot: path.join(temporary, "cache"),
    outputRoot: path.join(temporary, "stage-two"),
    token: "different-token",
    fetchImpl: async () => { throw new Error("cache hit must not fetch"); },
  });
  assert.deepEqual(
    await readFile(path.join(temporary, "stage-two", asset.relativePath)),
    payload,
  );
});

test("locked asset materialization rejects corrupt bytes and unpinned redirect hosts", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-locked-assets-invalid-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const payload = Buffer.from("expected");
  const asset = {
    url: "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/2",
    length: payload.length,
    sha256: sha256(payload),
    relativePath: "skills/private-skills-manifest.json",
  };
  await assert.rejects(
    materializeLockedAssets({
      assets: [asset],
      cacheRoot: path.join(temporary, "cache-corrupt"),
      outputRoot: path.join(temporary, "output-corrupt"),
      token: "token",
      fetchImpl: async () => new Response(Buffer.from("corrupt!"), { status: 200 }),
    }),
    /locked asset (?:length|digest)/i,
  );
  await assert.rejects(
    materializeLockedAssets({
      assets: [asset],
      cacheRoot: path.join(temporary, "cache-redirect"),
      outputRoot: path.join(temporary, "output-redirect"),
      token: "token",
      fetchImpl: async () => new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/payload" },
      }),
    }),
    /redirect host/i,
  );
});

test("desktop bundled Runtime validation accepts an exact tree and rejects tampering", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-bundled-validation-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const fixture = await writeBundledRuntime(temporary);
  const expected = {
    ...fixture.identity,
    privateSkillBundleFormat: 5,
  };
  const validated = await validateDesktopBundledRuntime(temporary, expected);
  assert.equal(validated.paths.appServer, "bin/catalyst-app-server");
  assert.equal(validated.manifest.platform, "darwin-arm64");
  await writeFile(path.join(temporary, "bin/catalyst-app-server"), "tampered");
  await assert.rejects(
    validateDesktopBundledRuntime(temporary, expected),
    /bundled Runtime (?:length|digest)/i,
  );
});

test("formal Electron vendor preserves verified FunASR aliases before manifesting", () => {
  const source = fs.readFileSync(path.join(root, "scripts/prepare-electron-vendor.mjs"), "utf8");
  assert.match(
    source,
    /cp\(funasr\.root, path\.join\(incoming, "funasr"\), \{[\s\S]*?verbatimSymlinks: true,[\s\S]*?\}\)/u,
  );
  assert.doesNotMatch(source, /materializeContainedFileSymlinks/u);
});

test("formal bundled Runtime manifests contained file symlinks without materializing them", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-bundled-links-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const rootDirectory = path.join(temporary, "root");
  await mkdir(path.join(rootDirectory, "lib"), { recursive: true });
  await writeFile(path.join(rootDirectory, "lib", "libfst.26.dylib"), "signed dylib bytes");
  const alias = path.join(rootDirectory, "lib", "libfst.dylib");
  try {
    await symlink("libfst.26.dylib", alias, "file");
  } catch (error) {
    if (error?.code === "EPERM") return context.skip("file symlinks require an elevated Windows test process");
    throw error;
  }

  const identity = {
    platform: "darwin-arm64",
    sourceCommit: "1".repeat(40),
    codexRevision: "2".repeat(40),
    catalystPackageVersion: "0.1.0",
    privateSkillBundleFormat: 5,
    privateProtocolVersion: 41,
    protocolSchemaDigest: "3".repeat(64),
  };
  const packaged = await createPackagedBundledManifest(rootDirectory, { identity });
  assert.equal(packaged.manifest.schemaVersion, 2);
  assert.deepEqual(packaged.manifest.links, [{
    path: "lib/libfst.dylib",
    target: "libfst.26.dylib",
  }]);

  await writeFile(path.join(temporary, "outside.dylib"), "outside");
  await rm(path.join(rootDirectory, "lib", "libfst.dylib"));
  await symlink("../../outside.dylib", alias, "file");
  await assert.rejects(
    createPackagedBundledManifest(rootDirectory, { identity }),
    /symlink (?:target is invalid|escaped its root)/i,
  );
});

test("ad-hoc bundled Runtime accepts absent FunASR models and removes any accidental payload", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-bundled-funasr-models-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const engine = path.join(temporary, "funasr", "funasr");
  await mkdir(path.dirname(engine), { recursive: true });
  await writeFile(engine, "engine");

  await removePackagedFunAsrModels(temporary);
  assert.equal(fs.existsSync(engine), true);

  const model = path.join(temporary, "funasr", "models", "model.bin");
  await mkdir(path.dirname(model), { recursive: true });
  await writeFile(model, "external model payload");
  await removePackagedFunAsrModels(temporary);
  assert.equal(fs.existsSync(model), false);
  assert.equal(await readFile(engine, "utf8"), "engine");
});

test("packaged desktop removes the standalone Node runtime and its stale launchers", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-bundled-node-runtime-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  for (const relative of [
    "runtime/node/bin/node",
    "runtime/runtime-manifest.json",
    "codex-path/node",
    "codex-path/npm",
    "codex-path/npx",
    "codex-path/corepack",
    "runtime/python/bin/python3",
  ]) {
    const target = path.join(temporary, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, relative);
  }

  await removePackagedNodeRuntime(temporary);

  for (const relative of [
    "runtime/node",
    "runtime/runtime-manifest.json",
    "codex-path/node",
    "codex-path/npm",
    "codex-path/npx",
    "codex-path/corepack",
  ]) assert.equal(fs.existsSync(path.join(temporary, relative)), false, relative);
  assert.equal(fs.existsSync(path.join(temporary, "runtime/python/bin/python3")), true);
});

test("desktop bundled Runtime validation accepts inventoried zero-byte package files", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-bundled-empty-file-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const emptyRelative = "runtime/python/Lib/site-packages/example/py.typed";
  const emptyTarget = path.join(temporary, emptyRelative);
  await mkdir(path.dirname(emptyTarget), { recursive: true });
  await writeFile(emptyTarget, Buffer.alloc(0));
  const fixture = await writeBundledRuntime(temporary);
  const manifest = {
    ...fixture.manifest,
    files: [
      ...fixture.manifest.files,
      { path: emptyRelative, length: 0, sha256: sha256(Buffer.alloc(0)) },
    ],
  };
  await writeFile(
    path.join(temporary, "bundled-runtime-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  const validated = await validateDesktopBundledRuntime(temporary, {
    ...fixture.identity,
    privateSkillBundleFormat: 5,
  });
  assert.ok(validated.manifest.files.some(({ path: relative }) => relative === emptyRelative));
});

test("desktop bundled Runtime validation rejects stale identity and path escape", async (context) => {
  const staleRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-bundled-stale-"));
  const escapedRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-bundled-escape-"));
  context.after(() => Promise.all([
    rm(staleRoot, { recursive: true, force: true }),
    rm(escapedRoot, { recursive: true, force: true }),
  ]));
  const stale = await writeBundledRuntime(staleRoot);
  await assert.rejects(
    validateDesktopBundledRuntime(staleRoot, {
      ...stale.identity,
      sourceCommit: "9".repeat(40),
      privateSkillBundleFormat: 5,
    }),
    /bundled Runtime identity/i,
  );
  const escaped = await writeBundledRuntime(escapedRoot, {
    files: [{ path: "../escape", length: 1, sha256: "a".repeat(64) }],
  });
  await assert.rejects(
    validateDesktopBundledRuntime(escapedRoot, {
      ...escaped.identity,
      privateSkillBundleFormat: 5,
    }),
    /bundled Runtime path/i,
  );
});

test("packaged bundled manifest covers Local Backend, Agent Runtime, protocol, and locked Skills", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-packaged-bundled-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const fixture = await writeBundledRuntime(temporary);
  await mkdir(path.join(temporary, "skills"), { recursive: true });
  await writeFile(path.join(temporary, "bin/core"), "core");
  await writeFile(path.join(temporary, "skills/private-skills.bundle"), bundleBytes);
  await writeFile(path.join(temporary, "skills/private-skills-manifest.json"), manifestBytes);
  const packaged = await createPackagedBundledManifest(temporary, {
    identity: { ...fixture.identity, privateSkillBundleFormat: 5 },
    excludedPaths: ["bundled-runtime-manifest.json"],
    outputRelativePath: "bundled-manifest.json",
  });
  assert.ok(packaged.manifest.files.some(({ path: relative }) => relative === "bin/core"));
  assert.ok(packaged.manifest.files.some(
    ({ path: relative }) => relative === "skills/private-skills.bundle",
  ));
  assert.match(packaged.digest, /^[0-9a-f]{64}$/u);
});
