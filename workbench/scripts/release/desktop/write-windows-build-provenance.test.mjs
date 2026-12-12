import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { writeWindowsBuildProvenance } from "./write-windows-build-provenance.mjs";

const version = JSON.parse(
  await readFile(
    new URL("../../../apps/desktop/package.json", import.meta.url),
    "utf8",
  ),
).version;

function authenticodeReport() {
  return {
    schemaVersion: 2,
    generatedAt: "2026-08-12T00:00:00.000Z",
    files: [
      "Cata.exe",
      "Cata Launcher.exe",
      "Cata Process Supervisor.exe",
    ].map((filePath) => ({
      path: filePath,
      owner: "catalyst",
      status: "Valid",
      thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      publisher: "Shanghai WiseToken Technology Co., Ltd.",
      subject: 'CN="Shanghai WiseToken Technology Co., Ltd."',
      timestampSubject: "CN=Sectigo Public Time Stamping Signer R37",
      digestAlgorithm: "sha256",
    })),
  };
}

async function fixture() {
  const outputRoot = await mkdtemp(path.join(tmpdir(), "catalyst-provenance-"));
  const unpackedRoot = path.join(outputRoot, "win-unpacked");
  const files = [
    "Cata.exe",
    "Cata Launcher.exe",
    "Cata Process Supervisor.exe",
    "ffmpeg.dll",
    "ffmpeg.dll.bak",
    "resources/app.asar",
    "resources/catalyst/bin/catalyst-core-service.exe",
    "resources/catalyst/bin/catalyst-app-server.exe",
    "resources/catalyst/runtime/powershell/7/pwsh.exe",
  ];
  const ffmpegBytes = Buffer.from("signed-electron-ffmpeg-fixture");
  for (const relative of files) {
    const target = path.join(unpackedRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(
      target,
      relative === "ffmpeg.dll" || relative === "ffmpeg.dll.bak"
        ? ffmpegBytes
        : relative,
    );
  }
  await writeFile(
    path.join(unpackedRoot, "resources/catalyst/active.json"),
    JSON.stringify({
      schemaVersion: 4,
      platform: "windows-x64",
      bundled: {
        sourceCommit: "d".repeat(40),
        codexRevision: "e".repeat(40),
        paths: {
          core: "bin/catalyst-core-service.exe",
          appServer: "bin/catalyst-app-server.exe",
        },
      },
      external: { lockDigest: "a".repeat(64) },
    }),
  );
  return {
    outputRoot,
    unpackedRoot,
    ffmpegRecoveryIdentity: {
      length: ffmpegBytes.length,
      sha256: createHash("sha256").update(ffmpegBytes).digest("hex"),
    },
  };
}

test("writes provenance without any custom updater manifest", async () => {
  const { outputRoot, unpackedRoot, ffmpegRecoveryIdentity } =
    await fixture();
  const activePath = path.join(unpackedRoot, "resources/catalyst/active.json");
  const active = JSON.parse(await readFile(activePath, "utf8"));
  active.external.lockDigest = "b".repeat(64);
  await writeFile(activePath, JSON.stringify(active));
  const parameters = {
    tag: `desktop-v${version}`,
    authenticodeReport: authenticodeReport(),
    signingPublisher: "Shanghai WiseToken Technology Co., Ltd.",
    signingThumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
    outputRoot,
    unpackedRoot,
    commit: "c".repeat(40),
    runtimeSourceCommit: "d".repeat(40),
    codexRevision: "e".repeat(40),
    runtimeLockDigest: "a".repeat(64),
    acceptedRuntimeLockDigests: ["a".repeat(64), "b".repeat(64)],
    signingProbe: {
      schemaVersion: 1,
      generatedAt: "2026-08-14T04:00:00.000Z",
      certificate: {
        hasPrivateKey: true,
        thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
        publisher: "Shanghai WiseToken Technology Co., Ltd.",
        notAfter: "2027-08-14T04:00:00.000Z",
      },
      signature: {
        status: "Valid",
        thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
        publisher: "Shanghai WiseToken Technology Co., Ltd.",
        timestampSubject: "CN=Sectigo Public Time Stamping Signer R37",
        digestAlgorithm: "sha256",
      },
    },
    ffmpegRecoveryIdentity,
  };
  const result = await writeWindowsBuildProvenance(parameters);

  await assert.rejects(
    writeWindowsBuildProvenance({
      ...parameters,
      ffmpegRecoveryIdentity: undefined,
    }),
    /ffmpeg recovery pair.*official recovery lock/iu,
  );

  assert.equal(result.provenance.version, version);
  assert.equal(result.provenance.platform, "win32");
  assert.equal(result.provenance.files.length, 10);
  assert.deepEqual(
    result.provenance.files.slice(0, 3).map(({ path: filePath }) => filePath),
    [
      "Cata.exe",
      "Cata Launcher.exe",
      "Cata Process Supervisor.exe",
    ],
  );
  assert.equal(result.provenance.runtimeLockDigest, "a".repeat(64));
  assert.deepEqual(result.provenance.signingProbe, {
    schemaVersion: 1,
    generatedAt: "2026-08-14T04:00:00.000Z",
    certificate: {
      hasPrivateKey: true,
      thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      publisher: "Shanghai WiseToken Technology Co., Ltd.",
      notAfter: "2027-08-14T04:00:00.000Z",
    },
    signature: {
      status: "Valid",
      thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      publisher: "Shanghai WiseToken Technology Co., Ltd.",
      timestampSubject: "CN=Sectigo Public Time Stamping Signer R37",
      digestAlgorithm: "sha256",
    },
  });
  assert.equal(result.provenance.signingAuthorization, undefined);
  assert.deepEqual(
    JSON.parse(
      await readFile(
        path.join(outputRoot, "desktop-build-provenance.json"),
        "utf8",
      ),
    ),
    result.provenance,
  );
  for (const obsolete of [
    "desktop-release-draft.json",
    "desktop-release-windows-x64.json",
    "desktop-release-windows-x64.sig.json",
    "desktop-release-windows-x64.sha256",
  ])
    await assert.rejects(readFile(path.join(outputRoot, obsolete)));
});

test("rejects signing probes without a matching live private-key signature", async () => {
  const { outputRoot, unpackedRoot, ffmpegRecoveryIdentity } =
    await fixture();
  await assert.rejects(
    writeWindowsBuildProvenance({
      tag: `desktop-v${version}`,
      authenticodeReport: authenticodeReport(),
      signingPublisher: "Shanghai WiseToken Technology Co., Ltd.",
      signingThumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      outputRoot,
      unpackedRoot,
      commit: "c".repeat(40),
      runtimeSourceCommit: "d".repeat(40),
      codexRevision: "e".repeat(40),
      runtimeLockDigest: "a".repeat(64),
      signingProbe: {
        schemaVersion: 1,
        generatedAt: "2026-08-14T04:00:00.000Z",
        certificate: { hasPrivateKey: false },
        signature: { status: "NotSigned" },
      },
      ffmpegRecoveryIdentity,
    }),
    /signing probe/i,
  );
});

test("rejects an incomplete Authenticode inventory", async () => {
  const { outputRoot, unpackedRoot, ffmpegRecoveryIdentity } =
    await fixture();
  const report = authenticodeReport();
  report.files = report.files.filter(
    ({ path: filePath }) => filePath !== "Cata Process Supervisor.exe",
  );
  await assert.rejects(
    writeWindowsBuildProvenance({
      tag: `desktop-v${version}`,
      authenticodeReport: report,
      signingPublisher: "Shanghai WiseToken Technology Co., Ltd.",
      signingThumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      outputRoot,
      unpackedRoot,
      commit: "c".repeat(40),
      runtimeSourceCommit: "d".repeat(40),
      codexRevision: "e".repeat(40),
      runtimeLockDigest: "a".repeat(64),
      ffmpegRecoveryIdentity,
    }),
    /Cata Process Supervisor\.exe/u,
  );
});

test("requires the formal schema 4 bundled paths and matching Runtime identity", async () => {
  for (const mutate of [
    (active) => {
      active.schemaVersion = 2;
    },
    (active) => {
      active.bundled.paths.core = "../outside.exe";
    },
    (active) => {
      active.bundled.codexRevision = "f".repeat(40);
    },
    (active) => {
      active.external.lockDigest = "0".repeat(64);
    },
  ]) {
    const { outputRoot, unpackedRoot, ffmpegRecoveryIdentity } =
      await fixture();
    const activePath = path.join(
      unpackedRoot,
      "resources/catalyst/active.json",
    );
    const active = JSON.parse(await readFile(activePath, "utf8"));
    mutate(active);
    await writeFile(activePath, JSON.stringify(active));
    await assert.rejects(
      writeWindowsBuildProvenance({
        tag: `desktop-v${version}`,
        authenticodeReport: authenticodeReport(),
        signingPublisher: "Shanghai WiseToken Technology Co., Ltd.",
        signingThumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
        outputRoot,
        unpackedRoot,
        commit: "c".repeat(40),
        runtimeSourceCommit: "d".repeat(40),
        codexRevision: "e".repeat(40),
        runtimeLockDigest: "a".repeat(64),
        signingProbe: {
          schemaVersion: 1,
          generatedAt: "2026-08-14T04:00:00.000Z",
          certificate: {
            hasPrivateKey: true,
            thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
            publisher: "Shanghai WiseToken Technology Co., Ltd.",
            notAfter: "2027-08-14T04:00:00.000Z",
          },
          signature: {
            status: "Valid",
            thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
            publisher: "Shanghai WiseToken Technology Co., Ltd.",
            timestampSubject: "CN=Sectigo Public Time Stamping Signer R37",
            digestAlgorithm: "sha256",
          },
        },
        ffmpegRecoveryIdentity,
      }),
      /schema 4|Runtime identity/u,
    );
  }
});

test("rejects an ffmpeg recovery pair that differs from its locked identity", async () => {
  const { outputRoot, unpackedRoot, ffmpegRecoveryIdentity } =
    await fixture();
  await writeFile(path.join(unpackedRoot, "ffmpeg.dll.bak"), "wrong-backup");
  await assert.rejects(
    writeWindowsBuildProvenance({
      tag: `desktop-v${version}`,
      authenticodeReport: authenticodeReport(),
      signingPublisher: "Shanghai WiseToken Technology Co., Ltd.",
      signingThumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      outputRoot,
      unpackedRoot,
      commit: "c".repeat(40),
      runtimeSourceCommit: "d".repeat(40),
      codexRevision: "e".repeat(40),
      runtimeLockDigest: "a".repeat(64),
      signingProbe: {
        schemaVersion: 1,
        generatedAt: "2026-08-14T04:00:00.000Z",
        certificate: {
          hasPrivateKey: true,
          thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
          publisher: "Shanghai WiseToken Technology Co., Ltd.",
          notAfter: "2027-08-14T04:00:00.000Z",
        },
        signature: {
          status: "Valid",
          thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
          publisher: "Shanghai WiseToken Technology Co., Ltd.",
          timestampSubject: "CN=Sectigo Public Time Stamping Signer R37",
          digestAlgorithm: "sha256",
        },
      },
      ffmpegRecoveryIdentity,
    }),
    /ffmpeg recovery pair.*official recovery lock/iu,
  );
});

test("CLI provenance identity comes from the slim bundled source lock", async () => {
  const source = await readFile(
    new URL("./write-windows-build-provenance.mjs", import.meta.url),
    "utf8",
  );
  assert.match(source, /desktop-bundled-source\.lock\.json/u);
  assert.doesNotMatch(source, /runtime-release\.lock\.json/u);
});
