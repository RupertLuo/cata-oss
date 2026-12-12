import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse, stringify } from "yaml";

import {
  finalizationDecision,
  validateDesktopReleaseForFinalization,
} from "./finalize-desktop-github-release.mjs";
import { expectedDesktopRelease } from "./desktop-release-manifest.mjs";

const version = "0.1.99";
const tag = `desktop-v${version}`;
const commit = "c".repeat(40);
const runtimeLockDigest = "d".repeat(64);
const windowsPublisher = "Shanghai WiseToken Technology Co., Ltd.";
const windowsThumbprint = "A".repeat(40);
const macApplicationIdentity =
  "Developer ID Application: Example Co (ABCDEFGHIJ)";
const ffmpegRecoveryIdentity = JSON.parse(
  await readFile(
    new URL(
      "../../../apps/desktop/build/windows-electron-recovery.lock.json",
      import.meta.url,
    ),
    "utf8",
  ),
).files["ffmpeg.dll"];

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sha512 = (value) => createHash("sha512").update(value).digest("base64");

function completeFixture(releaseStatus = "cross-platform-complete") {
  const expected = expectedDesktopRelease({
    version,
    tag,
    commit,
    runtimeLockDigest,
    releaseStatus,
  });
  const primary = {
    "windows-x64": `Cata-${version}-x64-setup.exe`,
    "darwin-arm64": `Cata-${version}-arm64.zip`,
  };
  const bytes = {};
  for (const platform of Object.keys(expected.platforms)) {
    for (const name of expected.platforms[platform].assets)
      bytes[name] = `bytes:${name}`;
  }
  const windowsProvenance = {
    schemaVersion: 2,
    version,
    workbenchCommit: commit,
    runtimeSourceCommit: "e".repeat(40),
    codexRevision: "f".repeat(40),
    platform: "win32",
    architecture: "x64",
    runtimeLockDigest,
    files: [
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
    ].map((path) =>
      path === "ffmpeg.dll" || path === "ffmpeg.dll.bak"
        ? { ...ffmpegRecoveryIdentity, path }
        : {
            length: Buffer.byteLength(`installed:${path}`),
            path,
            sha256: sha256(`installed:${path}`),
          },
    ),
    completedAt: "2026-08-14T04:40:00.000Z",
    signingProbe: {
      schemaVersion: 1,
      generatedAt: "2026-08-14T04:00:00.000Z",
      certificate: {
        hasPrivateKey: true,
        thumbprint: windowsThumbprint,
        publisher: windowsPublisher,
        notAfter: "2027-08-14T04:00:00.000Z",
      },
      signature: {
        status: "Valid",
        thumbprint: windowsThumbprint,
        publisher: windowsPublisher,
        timestampSubject: "CN=Sectigo Time Stamping Signer",
        digestAlgorithm: "sha256",
      },
    },
  };
  const authenticode = {
    schemaVersion: 2,
    generatedAt: "2026-08-14T04:39:00.000Z",
    files: [
      "Cata.exe",
      "Cata Launcher.exe",
      "Cata Process Supervisor.exe",
    ].map((path) => ({
      path,
      owner: "catalyst",
      status: "Valid",
      thumbprint: windowsThumbprint,
      publisher: windowsPublisher,
      subject: `CN=${windowsPublisher}`,
      timestampSubject: "CN=Sectigo Time Stamping Signer",
      digestAlgorithm: "sha256",
    })),
  };
  const macEvidence = {
    schemaVersion: 1,
    version,
    workbenchCommit: commit,
    platform: "darwin",
    architecture: "arm64",
    runtimeLockDigest,
    teamId: "ABCDEFGHIJ",
    applicationIdentity: macApplicationIdentity,
    developerIdVerified: true,
    gatekeeperVerified: true,
    startedAt: "2026-08-14T04:00:00.000Z",
    completedAt: "2026-08-14T04:45:00.000Z",
    notarization: {
      dmg: { id: "dmg-submission", status: "Accepted", stapled: true },
    },
  };
  bytes["desktop-build-provenance.json"] =
    `${JSON.stringify(windowsProvenance)}\n`;
  bytes["windows-authenticode-report.json"] =
    `${JSON.stringify(authenticode)}\n`;
  bytes["windows-install-verifier-result.json"] = `${JSON.stringify({
    schemaVersion: 2,
    requestId: "0198ce4f-e1a2-7f1b-8a0c-001122334455",
    installerSha256: sha256(bytes[primary["windows-x64"]]),
    version,
    sourceCommit: commit,
    status: "success",
    code: "CAT-INSTALL-VERIFY-OK",
    phase: "completed",
    startedAt: "2026-08-14T04:40:00.000Z",
    completedAt: "2026-08-14T04:41:00.000Z",
  })}\n`;
  if (expected.platforms["darwin-arm64"]) {
    bytes["macos-signing-notarization-report.json"] =
      `${JSON.stringify(macEvidence)}\n`;
  }

  for (const [platform, manifest] of Object.entries({
    "windows-x64": "latest.yml",
    "darwin-arm64": "latest-mac.yml",
  })) {
    if (!expected.platforms[platform]) continue;
    const primaryBytes = bytes[primary[platform]];
    bytes[manifest] = stringify({
      version,
      files: [
        {
          url: primary[platform],
          size: Buffer.byteLength(primaryBytes),
          sha512: sha512(primaryBytes),
          ...(platform === "windows-x64"
            ? { isAdminRightsRequired: true }
            : {}),
        },
      ],
      path: primary[platform],
      sha512: sha512(primaryBytes),
    });
  }

  const inventories = {};
  for (const [platform, contract] of Object.entries(expected.platforms)) {
    inventories[platform] = {
      schemaVersion: 1,
      platform,
      version,
      tag,
      commit,
      runtimeLockDigest,
      assets: contract.assets.map((name) => ({
        name,
        length: Buffer.byteLength(bytes[name]),
        sha256: sha256(bytes[name]),
        sha512: sha512(bytes[name]),
      })),
    };
    bytes[contract.inventory] = `${JSON.stringify(inventories[platform])}\n`;
  }
  bytes["desktop-release-expected.json"] = `${JSON.stringify(expected)}\n`;
  const remoteAssets = Object.entries(bytes).map(([name, value]) => ({
    name,
    size: Buffer.byteLength(value),
    digest: `sha256:${sha256(value)}`,
  }));
  return {
    expected,
    inventories,
    smallFiles: Object.fromEntries(
      Object.entries(bytes).filter(
        ([name]) => name.endsWith(".json") || name.endsWith(".yml"),
      ),
    ),
    release: {
      tagName: tag,
      targetCommitish: commit,
      isDraft: true,
      isPrerelease: true,
      url: "https://github.example/release",
      assets: remoteAssets,
    },
  };
}

function validate(fixture) {
  return validateDesktopReleaseForFinalization({
    ...fixture,
    expectedIdentity: { version, tag, commit, runtimeLockDigest },
    windowsIdentity: {
      publisher: windowsPublisher,
      thumbprint: windowsThumbprint,
    },
    macIdentity: {
      teamId: "ABCDEFGHIJ",
      applicationIdentity: macApplicationIdentity,
    },
  });
}

test("finalizer accepts only an exact complete signed matrix", () => {
  const fixture = completeFixture();
  const result = validate(fixture);
  assert.equal(result.releaseUrl, fixture.release.url);
  assert.equal(result.assetCount, fixture.release.assets.length);
});

test("finalizer rejects every extra remote asset outside the exact reviewed matrix", () => {
  for (const name of [
    `Cata-${version}-x64-portable.exe`,
    "release-notes.json",
  ]) {
    const fixture = completeFixture();
    const value = `unreviewed:${name}`;
    fixture.release.assets.push({
      name,
      size: Buffer.byteLength(value),
      digest: `sha256:${sha256(value)}`,
    });
    assert.throws(
      () => validate(fixture),
      /exact reviewed asset matrix/i,
      name,
    );
  }
});

test("finalizer fails when either platform inventory is missing", () => {
  for (const platform of ["windows-x64", "darwin-arm64"]) {
    const fixture = completeFixture();
    const inventory = fixture.expected.platforms[platform].inventory;
    fixture.release.assets = fixture.release.assets.filter(
      ({ name }) => name !== inventory,
    );
    delete fixture.smallFiles[inventory];
    assert.throws(() => validate(fixture), new RegExp(platform, "u"));
  }
});

test("finalizer rejects wrong updater package name, size, or SHA-512", () => {
  for (const mutate of [
    (document) => {
      document.files[0].url = "wrong.exe";
    },
    (document) => {
      document.files[0].size += 1;
    },
    (document) => {
      document.files[0].sha512 = sha512("wrong");
    },
  ]) {
    const fixture = completeFixture();
    const document = parse(fixture.smallFiles["latest.yml"]);
    mutate(document);
    replaceSmallFile(fixture, "latest.yml", stringify(document));
    assert.throws(() => validate(fixture), /updater/i);
  }
});

test("finalizer requires exactly one expected updater file on Windows and macOS", () => {
  for (const manifest of ["latest.yml", "latest-mac.yml"]) {
    const fixture = completeFixture();
    const document = parse(fixture.smallFiles[manifest]);
    document.files.push({
      url: "unverified-extra-package.zip",
      size: 1,
      sha512: sha512("unverified"),
    });
    replaceSmallFile(fixture, manifest, stringify(document));
    assert.throws(() => validate(fixture), /updater/i, manifest);
  }
});

test("finalizer rejects non-relative updater URLs and paths on Windows and macOS", () => {
  for (const manifest of ["latest.yml", "latest-mac.yml"]) {
    for (const mutate of [
      (document) => {
        document.files[0].url = `https://foreign.example/releases/${document.files[0].url}`;
      },
      (document) => {
        document.path = `releases/${document.path}`;
      },
    ]) {
      const fixture = completeFixture();
      const document = parse(fixture.smallFiles[manifest]);
      mutate(document);
      replaceSmallFile(fixture, manifest, stringify(document));
      assert.throws(() => validate(fixture), /updater/i, manifest);
    }
  }
});

test("finalizer requires exact Windows admin-rights updater metadata", () => {
  for (const mutate of [
    (document) => {
      delete document.files[0].isAdminRightsRequired;
    },
    (document) => {
      document.files[0].isAdminRightsRequired = false;
    },
    (document) => {
      document.files[0].isAdminRightsRequired = "true";
    },
  ]) {
    const fixture = completeFixture();
    const document = parse(fixture.smallFiles["latest.yml"]);
    mutate(document);
    replaceSmallFile(fixture, "latest.yml", stringify(document));
    assert.throws(() => validate(fixture), /admin-rights/i);
  }
});

test("finalizer rejects legacy top-level Windows admin-rights metadata", () => {
  const fixture = completeFixture();
  const document = parse(fixture.smallFiles["latest.yml"]);
  document.isAdminRightsRequired = true;
  replaceSmallFile(fixture, "latest.yml", stringify(document));
  assert.throws(() => validate(fixture), /admin-rights/i);
});

test("finalizer rejects Windows-only admin-rights metadata in macOS YAML", () => {
  for (const mutate of [
    (document) => {
      document.isAdminRightsRequired = true;
    },
    (document) => {
      document.files[0].isAdminRightsRequired = true;
    },
  ]) {
    const fixture = completeFixture();
    const document = parse(fixture.smallFiles["latest-mac.yml"]);
    mutate(document);
    replaceSmallFile(fixture, "latest-mac.yml", stringify(document));
    assert.throws(() => validate(fixture), /admin-rights/i);
  }
});

test("finalizer rejects a wrong GitHub SHA-256", () => {
  const fixture = completeFixture();
  fixture.release.assets.find(({ name }) => name.endsWith("setup.exe")).digest =
    `sha256:${"0".repeat(64)}`;
  assert.throws(() => validate(fixture), /GitHub.*digest|SHA-256/i);
});

test("finalizer rejects mismatched Runtime lock digest", () => {
  const fixture = completeFixture();
  fixture.inventories["windows-x64"].runtimeLockDigest = "0".repeat(64);
  replaceSmallFile(
    fixture,
    fixture.expected.platforms["windows-x64"].inventory,
    `${JSON.stringify(fixture.inventories["windows-x64"])}\n`,
  );
  assert.throws(() => validate(fixture), /Runtime lock/i);
});

test("finalizer rejects invalid signing or notarization evidence", () => {
  for (const [name, mutate] of [
    [
      "windows-authenticode-report.json",
      (value) => {
        value.files[0].status = "UnknownError";
      },
    ],
    [
      "macos-signing-notarization-report.json",
      (value) => {
        value.notarization.dmg.stapled = false;
      },
    ],
  ]) {
    const fixture = completeFixture();
    const value = JSON.parse(fixture.smallFiles[name]);
    mutate(value);
    replaceSmallFile(fixture, name, `${JSON.stringify(value)}\n`);
    assert.throws(() => validate(fixture), /Authenticode|notari|stapl/i);
  }
});

test("finalizer rejects elevated Windows install evidence unless it completed successfully", () => {
  for (const [field, value] of [
    ["schemaVersion", 1],
    ["status", "failure"],
    ["code", "CAT-INSTALL-VERIFY-FAILED"],
    ["phase", "installing"],
  ]) {
    const fixture = completeFixture();
    const name = "windows-install-verifier-result.json";
    const result = JSON.parse(fixture.smallFiles[name]);
    result[field] = value;
    replaceSmallFile(fixture, name, `${JSON.stringify(result)}\n`);
    assert.throws(() => validate(fixture), /install-verifier/u);
  }
});

test("finalizer binds elevated Windows install evidence to the reviewed installer and commit", () => {
  for (const [field, value] of [
    ["installerSha256", "0".repeat(64)],
    ["version", "0.1.98"],
    ["sourceCommit", "0".repeat(40)],
  ]) {
    const fixture = completeFixture();
    const name = "windows-install-verifier-result.json";
    const result = JSON.parse(fixture.smallFiles[name]);
    result[field] = value;
    replaceSmallFile(fixture, name, `${JSON.stringify(result)}\n`);
    assert.throws(() => validate(fixture), /install-verifier/u);
  }
});

test("finalizer requires the signed process supervisor in provenance", () => {
  for (const name of [
    "desktop-build-provenance.json",
    "windows-authenticode-report.json",
  ]) {
    const fixture = completeFixture();
    const value = JSON.parse(fixture.smallFiles[name]);
    value.files = value.files.filter(
      ({ path }) => path !== "Cata Process Supervisor.exe",
    );
    replaceSmallFile(fixture, name, `${JSON.stringify(value)}\n`);
    assert.throws(
      () => validate(fixture),
      /Process Supervisor|Authenticode report is incomplete/u,
    );
  }
});

test("finalizer requires the exact unique ten-file provenance order, length, and SHA-256", () => {
  for (const mutate of [
    (files) => files.reverse(),
    (files) => {
      files[4] = { ...files[3] };
    },
    (files) => {
      files[5].length = 0;
    },
    (files) => {
      files[6].sha256 = "0".repeat(63);
    },
    (files) => files.push({ ...files[0] }),
  ]) {
    const fixture = completeFixture();
    const name = "desktop-build-provenance.json";
    const provenance = JSON.parse(fixture.smallFiles[name]);
    mutate(provenance.files);
    replaceSmallFile(fixture, name, `${JSON.stringify(provenance)}\n`);
    assert.throws(
      () => validate(fixture),
      /exact ten|file order, length, or SHA-256/u,
    );
  }
});

test("finalizer binds both ffmpeg recovery files to the official lock", () => {
  for (const mutate of [
    (files) => {
      files[3].length += 1;
    },
    (files) => {
      files[4].sha256 = "0".repeat(64);
    },
  ]) {
    const fixture = completeFixture();
    const name = "desktop-build-provenance.json";
    const provenance = JSON.parse(fixture.smallFiles[name]);
    mutate(provenance.files);
    replaceSmallFile(fixture, name, `${JSON.stringify(provenance)}\n`);
    assert.throws(
      () => validate(fixture),
      /ffmpeg recovery pair.*official recovery lock/iu,
    );
  }
});

test("finalizer publishes a Windows-only contract without macOS evidence", () => {
  const fixture = completeFixture("windows-complete");
  delete fixture.smallFiles["macos-signing-notarization-report.json"];
  const result = validate(fixture);
  assert.deepEqual(result.platformAssetCounts, { "windows-x64": 6 });
  assert.deepEqual(Object.keys(result.signingDurationsMs), ["windows-x64"]);
});

test("finalizer rejects stale or mismatched Windows signing probes", () => {
  for (const mutate of [
    (probe) => {
      probe.certificate.thumbprint = "B".repeat(40);
    },
    (probe) => {
      probe.signature.timestampSubject = "";
    },
    (probe) => {
      probe.generatedAt = "2026-08-14T04:41:00.000Z";
    },
    (probe) => {
      probe.certificate.notAfter = "2026-08-14T04:39:59.000Z";
    },
  ]) {
    const fixture = completeFixture();
    const name = "desktop-build-provenance.json";
    const provenance = JSON.parse(fixture.smallFiles[name]);
    mutate(provenance.signingProbe);
    replaceSmallFile(fixture, name, `${JSON.stringify(provenance)}\n`);
    assert.throws(() => validate(fixture), /Windows Authenticode provenance/i);
  }
});

test("matching finalized prerelease is an idempotent retry", () => {
  const fixture = completeFixture();
  fixture.release.isDraft = false;
  assert.equal(
    finalizationDecision(validate(fixture), fixture.release),
    "already-finalized",
  );
  fixture.release.isPrerelease = false;
  assert.throws(
    () => finalizationDecision(validate(fixture), fixture.release),
    /prerelease/i,
  );
});

test("CLI downloads only small evidence and only changes draft state", async () => {
  const source = await readFile(
    new URL("./finalize-desktop-github-release.mjs", import.meta.url),
    "utf8",
  );
  assert.match(source, /"release",\s+"download"/u);
  assert.match(
    source,
    /"release", "edit", tag, "--draft=false", "--prerelease"/u,
  );
  assert.match(source, /const release = await ghJson/u);
  assert.match(source, /const result = await retryGitHubCommand/u);
  assert.match(source, /return JSON\.parse\(\(await gh\(args\)\)\.stdout\)/u);
  assert.doesNotMatch(source, /--clobber|"release", "create"|--title|--notes/u);
  assert.doesNotMatch(
    source,
    /Cata-\$\{expected\.version\}[^\n]*download/u,
  );
});

function replaceSmallFile(fixture, name, value) {
  fixture.smallFiles[name] = value;
  const remote = fixture.release.assets.find((asset) => asset.name === name);
  remote.size = Buffer.byteLength(value);
  remote.digest = `sha256:${sha256(value)}`;
}
