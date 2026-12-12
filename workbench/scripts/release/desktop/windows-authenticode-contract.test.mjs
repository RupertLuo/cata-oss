import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  normalizeThumbprint,
  validateAuthenticodeReport,
  validateSigningProbe,
} from "./windows-authenticode-contract.mjs";

const expected = {
  thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
  publisher: "Shanghai WiseToken Technology Co., Ltd.",
};

test("Windows Authenticode inventory normalizes the native path separator", async () => {
  const verifier = await readFile(
    new URL("./verify-windows-authenticode.ps1", import.meta.url),
    "utf8",
  );
  assert.match(
    verifier,
    /Replace\(\s*\[IO\.Path\]::DirectorySeparatorChar,\s*\[IO\.Path\]::AltDirectorySeparatorChar\s*\)/u,
  );
  assert.doesNotMatch(verifier, /\.Replace\('\\\\', '\/'\)/u);
});

test("Windows release inventory verifies the supervisor and qualifies startup through the installed Launcher", async () => {
  const inventory = await readFile(
    new URL("./verify-windows-authenticode.ps1", import.meta.url),
    "utf8",
  );
  const install = await readFile(
    new URL("../operator/windows-install-verifier/verify-windows-install.ps1", import.meta.url),
    "utf8",
  );
  const runtimeVerifier = await readFile(
    new URL("../operator/windows-install-verifier/verify-installed-runtime.mjs", import.meta.url),
    "utf8",
  );
  assert.match(inventory, /'Cata Process Supervisor\.exe'/u);
  assert.match(install, /Assert-AuthenticodeSignature -Path \$processSupervisor/u);
  assert.match(install, /schemaVersion -ne 4/u);
  assert.match(install, /\$active\.bundled\.paths\.appServer/u);
  assert.match(install, /Start-Process -FilePath \$launcher/u);
  assert.match(install, /CloseMainWindow\(\)/u);
  assert.match(install, /--type=renderer/u);
  assert.doesNotMatch(install, /Start-Process -FilePath \$processSupervisor/u);
  assert.match(runtimeVerifier, /active\?\.schemaVersion !== 4/u);
  assert.match(runtimeVerifier, /active\.bundled\.paths\.core/u);
  assert.doesNotMatch(runtimeVerifier, /active\?\.schemaVersion !== 2/u);
});

test("Windows install qualification binds both ffmpeg recovery files to the official lock", async () => {
  const install = await readFile(
    new URL("../operator/windows-install-verifier/verify-windows-install.ps1", import.meta.url),
    "utf8",
  );
  assert.match(
    install,
    /Join-Path \$PSScriptRoot 'windows-electron-recovery\.lock\.json'/u,
  );
  assert.doesNotMatch(
    install,
    /Split-Path -Parent \$InstallerPath[\s\S]*windows-electron-recovery\.lock\.json/u,
  );
  assert.match(install, /\$electronRecoveryLock\.schemaVersion -ne 1/u);
  assert.match(install, /\$electronRecoveryLock\.files\.'ffmpeg\.dll'/u);
  assert.match(install, /\[long\]\$lockedFfmpeg\.length -le 0/u);
  assert.match(install, /\[string\]\$lockedFfmpeg\.sha256 -notmatch '\^\[0-9a-fA-F\]\{64\}\$'/u);
  assert.match(
    install,
    /Assert-OfficialFfmpegFile -Path \$ffmpeg -Label 'installed ffmpeg\.dll'[\s\S]*-ExpectedLength \$expectedFfmpegLength -ExpectedSha256 \$expectedFfmpegSha256/u,
  );
  assert.match(
    install,
    /Assert-OfficialFfmpegFile -Path \$ffmpegBackup -Label 'installed ffmpeg\.dll\.bak'[\s\S]*-ExpectedLength \$expectedFfmpegLength -ExpectedSha256 \$expectedFfmpegSha256/u,
  );
  assert.match(
    install,
    /Assert-OfficialFfmpegFile -Path \$ffmpeg -Label 'restored ffmpeg\.dll'[\s\S]*-ExpectedLength \$expectedFfmpegLength -ExpectedSha256 \$expectedFfmpegSha256/u,
  );
});

function validSignature(overrides = {}) {
  return {
    owner: "catalyst",
    path: "Cata.exe",
    status: "Valid",
    thumbprint: expected.thumbprint,
    publisher: expected.publisher,
    subject: `CN=${expected.publisher}`,
    timestampSubject: "CN=Sectigo Public Time Stamping Signer R37",
    digestAlgorithm: "sha256",
    ...overrides,
  };
}

test("normalizes a displayed certificate thumbprint", () => {
  assert.equal(
    normalizeThumbprint("dc07 5a15 78c9 06aa 1aa8 b8d2 9464 fecc 7685 9727"),
    expected.thumbprint,
  );
  assert.throws(() => normalizeThumbprint("xyz"), /thumbprint/u);
});

test("rejects a service-profile signing probe", () => {
  assert.throws(() => validateSigningProbe({
    schemaVersion: 1,
    identity: "NT AUTHORITY\\NETWORK SERVICE",
    userProfile: "C:\\Windows\\ServiceProfiles\\NetworkService",
    certificate: null,
    signature: null,
  }, expected), /service profile/u);
});

test("accepts a current certificate and valid live signature", () => {
  const report = validateSigningProbe({
    schemaVersion: 1,
    identity: "KELLENSTRIX\\kailu",
    userProfile: "C:\\Users\\kailu",
    certificate: {
      hasPrivateKey: true,
      thumbprint: expected.thumbprint,
      publisher: expected.publisher,
      notAfter: "2027-08-06T05:00:58.000Z",
    },
    signature: validSignature({ path: "signing-probe.exe" }),
  }, expected, Date.parse("2026-08-07T00:00:00.000Z"));
  assert.equal(report.identity, "KELLENSTRIX\\kailu");
});

test("accepts only valid, timestamped SHA-256 inventory entries", () => {
  const report = validateAuthenticodeReport({
    schemaVersion: 2,
    generatedAt: "2026-08-07T00:00:00.000Z",
    files: [validSignature()],
  }, expected);
  assert.equal(report.files.length, 1);
  assert.throws(() => validateAuthenticodeReport({
    ...report,
    files: [validSignature({ timestampSubject: null })],
  }, expected), /timestamp/u);
});

test("accepts Microsoft-owned PowerShell executables without requiring the Catalyst thumbprint", () => {
  const report = validateAuthenticodeReport({
    schemaVersion: 2,
    generatedAt: "2026-08-07T00:00:00.000Z",
    files: [
      validSignature(),
      validSignature({
        owner: "microsoft",
        path: "resources/catalyst/runtime/powershell/7/pwsh.exe",
        thumbprint: "AB172913A2960A224809EE8A0C371CD47A079B72",
        publisher: "Microsoft Corporation",
        subject: "CN=Microsoft Corporation",
      }),
      validSignature({
        owner: "microsoft",
        path: "resources/catalyst/runtime/powershell/7/createdump.exe",
        thumbprint: "BB793DB742624269BB5F4515BBE9A3DF418F588D",
        publisher: ".NET",
        subject: "CN=.NET",
      }),
    ],
  }, expected);
  assert.equal(report.files.length, 3);
});

test("rejects re-signing or mislabelling the private PowerShell subtree", () => {
  for (const signature of [
    validSignature({
      path: "resources/catalyst/runtime/powershell/7/pwsh.exe",
      owner: "catalyst",
    }),
    validSignature({
      path: "Cata.exe",
      owner: "microsoft",
      publisher: "Microsoft Corporation",
    }),
    validSignature({
      path: "resources/catalyst/runtime/powershell/7/pwsh.exe",
      owner: "microsoft",
      publisher: expected.publisher,
    }),
  ]) {
    assert.throws(() => validateAuthenticodeReport({
      schemaVersion: 2,
      generatedAt: "2026-08-07T00:00:00.000Z",
      files: [signature],
    }, expected), /owner|publisher|PowerShell/u);
  }
});
