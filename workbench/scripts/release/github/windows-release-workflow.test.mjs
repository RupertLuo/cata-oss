import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  releaseAssetBasenames,
  validateWindowsReleaseEvidence,
  windowsFaynoAssetNames,
  windowsReleaseAssetNames,
} from "./publish-windows-release.mjs";

const root = new URL("../../../", import.meta.url);
const workflow = await readFile(new URL(".github/workflows/desktop-release-windows.yml", root), "utf8");
const windowsOnlyWorkflow = await readFile(
  new URL(".github/workflows/desktop-release-windows-only.yml", root),
  "utf8",
);
const desktopWorkflow = await readFile(
  new URL(".github/workflows/desktop-release.yml", root),
  "utf8",
);

function report() {
  return {
    schemaVersion: 2,
    generatedAt: "2026-08-12T00:00:00.000Z",
    files: [{
      path: "Cata.exe",
      owner: "catalyst",
      status: "Valid",
      thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      publisher: "Shanghai WiseToken Technology Co., Ltd.",
      subject: "CN=WiseToken",
      timestampSubject: "CN=Sectigo",
      digestAlgorithm: "sha256",
    }],
  };
}

test("Windows Fayno and GitHub asset sets are explicit", () => {
  assert.deepEqual(windowsFaynoAssetNames("9.9.9"), [
    "Cata-9.9.9-x64-setup.exe",
    "Cata-9.9.9-x64-setup.exe.blockmap",
    "latest.yml",
  ]);
  assert.deepEqual(windowsReleaseAssetNames("9.9.9"), [
    ...windowsFaynoAssetNames("9.9.9"),
    "windows-authenticode-report.json",
    "desktop-build-provenance.json",
    "windows-install-verifier-result.json",
  ]);
  assert.deepEqual(releaseAssetBasenames(["release/setup.exe", "release/latest.yml"]), [
    "setup.exe",
    "latest.yml",
  ]);
});

test("publisher validates immutable provenance and Authenticode evidence", () => {
  const expected = {
    version: "9.9.9",
    commit: "c".repeat(40),
    publisher: "Shanghai WiseToken Technology Co., Ltd.",
    thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
  };
  const evidence = {
    provenance: {
      version: expected.version,
      workbenchCommit: expected.commit,
      platform: "win32",
      architecture: "x64",
    },
    authenticode: report(),
    installVerifier: {
      schemaVersion: 2,
      requestId: "0198ce4f-e1a2-7f1b-8a0c-001122334455",
      installerSha256: "a".repeat(64),
      version: expected.version,
      sourceCommit: expected.commit,
      status: "success",
      code: "CAT-INSTALL-VERIFY-OK",
      phase: "completed",
      startedAt: "2026-08-14T04:40:00.000Z",
      completedAt: "2026-08-14T04:41:00.000Z",
    },
  };
  expected.installerSha256 = evidence.installVerifier.installerSha256;
  assert.equal(validateWindowsReleaseEvidence(evidence, expected).provenance, evidence.provenance);
  assert.throws(() => validateWindowsReleaseEvidence({
    ...evidence,
    provenance: { ...evidence.provenance, workbenchCommit: "d".repeat(40) },
  }, expected), /provenance/u);
  assert.throws(() => validateWindowsReleaseEvidence({
    ...evidence,
    installVerifier: { ...evidence.installVerifier, status: "failure" },
  }, expected), /install-verifier/u);
  assert.throws(() => validateWindowsReleaseEvidence({
    ...evidence,
    installVerifier: {
      ...evidence.installVerifier,
      installerSha256: "b".repeat(64),
    },
  }, expected), /install-verifier/u);
});

test("Windows publisher verifies the public Runtime lock and its packaged copy before GitHub", async () => {
  const publisher = await readFile(
    new URL("scripts/release/github/publish-windows-release.mjs", root),
    "utf8",
  );
  assert.match(publisher, /verifyPublishedDesktopRuntimeLock/u);
  assert.match(publisher, /verifyPackagedDesktopRuntimeLock/u);
  assert.match(publisher, /uploadDesktopReleaseAssets/u);
  assert.match(publisher, /DRAFT_RELEASE_ID/u);
  assert.match(publisher, /expected\.platforms\["windows-x64"\]\.inventory/u);
  assert.ok(
    publisher.indexOf("verifyPublishedDesktopRuntimeLock")
      < publisher.indexOf("uploadDesktopReleaseAssets({"),
  );
  assert.doesNotMatch(publisher, /--clobber/u);
});

test("Windows release keeps signing gates and uses FaynoSync artifacts", () => {
  for (const required of [
    "workflow_call:",
    "workflow_dispatch:",
    "catalyst-signing",
    "probe-windows-signing.ps1",
    "build-runtime-release.ps1",
    "-DesktopBundled",
    "verify-windows-authenticode.ps1",
    "write-windows-build-provenance.mjs",
    "--signing-probe",
    "publish-windows-release.mjs",
    "scripts/release/desktop/build-windows-desktop.mjs",
    "CATALYST_SIGNING_DEADLINE",
    "-HealthyOnly",
    "request-windows-install-verification.ps1",
    "windows-install-verifier-result.json",
  ]) assert.ok(workflow.includes(required), required);
  for (const forbidden of [
    "windows_signing_authorization_id",
    "simplysign-fresh-session.ps1",
    "CATALYST_SIMPLYSIGN_",
    "CATALYST_SIGNING_AUTHORIZATION_",
    "CATALYST_DESKTOP_UPDATE_PRIVATE_KEY_BASE64",
    "CATALYST_OSS_",
    "FAYNOSYNC_",
    "node --test",
    "--dir",
  ]) assert.ok(!workflow.includes(forbidden), forbidden);
  assert.ok(
    workflow.indexOf("verify-windows-authenticode.ps1")
      < workflow.indexOf("write-windows-build-provenance.mjs"),
  );
  assert.equal(
    (workflow.match(/scripts\/release\/desktop\/build-windows-desktop\.mjs/gu) ?? []).length,
    2,
  );
  assert.doesNotMatch(workflow, /scripts\/release\/build-windows-desktop\.mjs/u);
  assert.ok(workflow.indexOf("--prepare-only") < workflow.indexOf("Require live signing session"));
  assert.ok(workflow.indexOf("Require live signing session") < workflow.indexOf("--sign-only"));
  assert.match(
    workflow,
    /timeout-minutes: 160/u,
    "the outer job must outlive the 110-minute signing window and 40-minute install qualification",
  );
  assert.ok(
    workflow.indexOf("--sign-only")
      < workflow.indexOf("request-windows-install-verification.ps1"),
  );
  assert.ok(
    workflow.indexOf("request-windows-install-verification.ps1")
      < workflow.indexOf("publish-windows-release.mjs"),
  );
  const verifierStep = workflow.slice(
    workflow.indexOf("- name: Qualify the signed installer"),
    workflow.indexOf("- name: Upload only missing immutable Windows assets"),
  );
  assert.match(
    verifierStep,
    /CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64: \$\{\{ secrets\.CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64 \}\}/u,
  );
  assert.equal(
    (workflow.match(/secrets\.CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64/gu) ?? []).length,
    1,
  );
});

test("Windows release fails immediately when a native Node validator rejects the package", () => {
  assert.match(
    workflow,
    /windows-authenticode-contract\.mjs[\s\S]*?if \(\$LASTEXITCODE -ne 0\) \{ throw 'Windows Authenticode contract validation failed\.' \}/u,
  );
  assert.match(
    workflow,
    /write-windows-build-provenance\.mjs[\s\S]*?if \(\$LASTEXITCODE -ne 0\) \{ throw 'Windows provenance generation failed\.' \}/u,
  );
  assert.match(workflow, /cancel-in-progress: false/u);
});

test("Windows release exposes all checked-out repositories as ephemeral safe directories", () => {
  assert.match(workflow, /GIT_CONFIG_COUNT=3/u);
  assert.match(workflow, /GIT_CONFIG_VALUE_0=\$workspace/u);
  assert.match(workflow, /GIT_CONFIG_VALUE_1=.*catalyst-codex-private/u);
  assert.match(workflow, /GIT_CONFIG_VALUE_2=.*codex/u);
  assert.match(workflow, /git -c "safe\.directory=\$env:GITHUB_WORKSPACE" rev-parse HEAD/u);
  assert.match(workflow, /repository: RupertLuo\/codex[\s\S]*path: codex/u);
  assert.doesNotMatch(workflow, /path: catalyst-codex-private\/codex/u);
});

test("Windows release reuses an integrity-verified persistent bundled Runtime", () => {
  assert.match(workflow, /_catalyst-cache/u);
  assert.match(workflow, /desktop-bundled-runtime[\\/]windows-x64/u);
  assert.match(workflow, /verify-desktop-bundled-runtime\.mjs/u);
  assert.match(workflow, /\.incoming-/u);
  assert.doesNotMatch(
    workflow,
    /\$bundled = Join-Path \$env:RUNNER_TEMP 'catalyst-bundled-runtime'/u,
  );
  assert.ok(
    workflow.indexOf("verify-desktop-bundled-runtime.mjs")
      < workflow.indexOf("build-runtime-release.ps1"),
  );
});

test("Windows release keeps compilation and download caches outside the checkout", () => {
  assert.match(workflow, /CARGO_TARGET_DIR/u);
  assert.match(workflow, /build[\\/]windows-x64[\\/]cargo-target-rust-1\.95\.0/u);
  assert.match(workflow, /Join-Path \$env:CARGO_TARGET_DIR 'document-runtime-cache'/u);
  assert.doesNotMatch(workflow, /downloads[\\/]windows-x64[\\/]document-runtime/u);
  assert.match(workflow, /-CacheDir \$runtimeDownloadCache/u);
  assert.doesNotMatch(workflow, /CARGO_TARGET_DIR[^\n]*(?:bundled_runtime_revision|codex_revision)/u);
});

test("Windows-only release delivers GitHub and FaynoSync without starting macOS", () => {
  for (const required of [
    "workflow_dispatch:",
    "--release-status windows-complete",
    "desktop-release-windows.yml",
    "finalize-desktop-github-release.mjs",
    "stage-faynosync-release.mjs",
    "publish-faynosync-release.mjs",
    "platform: win32",
  ]) assert.ok(windowsOnlyWorkflow.includes(required), required);
  for (const forbidden of [
    "desktop-release-macos.yml",
    "APPLE_",
    "platform: darwin",
    "latest-mac.yml",
  ]) assert.ok(!windowsOnlyWorkflow.includes(forbidden), forbidden);
});

test("both production callers pass only the protected install-verifier key to Windows", () => {
  for (const caller of [desktopWorkflow, windowsOnlyWorkflow]) {
    assert.match(
      caller,
      /windows:[\s\S]*?uses: \.\/\.github\/workflows\/desktop-release-windows\.yml[\s\S]*?secrets:[\s\S]*?CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64: \$\{\{ secrets\.CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64 \}\}/u,
    );
    assert.equal(
      (caller.match(/CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64/gu) ?? []).length,
      2,
    );
  }
});
