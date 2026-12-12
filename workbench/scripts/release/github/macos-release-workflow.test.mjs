import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../", import.meta.url);

test("macOS release workflow imports ephemeral credentials and always cleans them", async () => {
  const [workflow, credentialImport] = await Promise.all([
    readFile(new URL(".github/workflows/desktop-release-macos.yml", root), "utf8"),
    readFile(new URL("scripts/release/desktop/import-apple-signing-credentials.sh", root), "utf8"),
  ]);

  assert.match(workflow, /runs-on: \[self-hosted, macOS, ARM64, catalyst-signing\]/u);
  assert.match(workflow, /environment: desktop-release/u);
  assert.doesNotMatch(
    workflow,
    /^\s{6}CATALYST_MACOS_RELEASE:/mu,
    "test processes must not inherit the formal-packaging flag from the whole job",
  );
  assert.match(workflow, /APPLE_CERTIFICATE_P12_BASE64/u);
  assert.match(workflow, /APPLE_API_KEY_P8_BASE64/u);
  assert.match(credentialImport, /security create-keychain/u);
  assert.match(credentialImport, /security set-key-partition-list/u);
  assert.ok(
    credentialImport.indexOf("CATALYST_SIGNING_KEYCHAIN=")
      < credentialImport.indexOf("security create-keychain"),
    "cleanup paths must be exported before credential import can fail",
  );
  assert.match(workflow, /node scripts\/release\/desktop\/build-macos-desktop\.mjs/u);
  assert.match(workflow, /workflow_call:/u);
  assert.match(workflow, /build-runtime-release\.sh/u);
  assert.match(workflow, /--desktop-bundled/u);
  assert.doesNotMatch(workflow, /node --test/u);
  assert.match(workflow, /if: always\(\)/u);
  assert.match(workflow, /remove-apple-signing-credentials\.sh/u);

  const releaseBuilder = await readFile(
    new URL("scripts/release/desktop/build-macos-desktop.mjs", root),
    "utf8",
  );
  const builderConfig = await readFile(
    new URL("apps/desktop/electron-builder.config.mjs", root),
    "utf8",
  );
  assert.match(releaseBuilder, /notarizeAndVerifyMacArtifacts/u);
  assert.doesNotMatch(releaseBuilder, /buildMacosNetworkPkg|arm64\.pkg/u);
  assert.match(releaseBuilder, /Cata-\$\{desktopPackage\.version\}-arm64\.dmg/u);
  assert.match(
    builderConfig,
    /notarize:\s*false/u,
    "electron-builder must not notarize the intermediate App ZIP; the release script notarizes only the outer DMG",
  );
});

test("macOS production delivers through the Release while manual rebuilds use an artifact", async () => {
  const [workflow, publisher] = await Promise.all([
    readFile(new URL(".github/workflows/desktop-release-macos.yml", root), "utf8"),
    readFile(new URL("scripts/release/github/publish-macos-release.mjs", root), "utf8"),
  ]);

  assert.match(
    workflow,
    /node scripts\/release\/github\/publish-macos-release\.mjs --tag "\$RELEASE_TAG"/u,
  );
  // Uploading assets needs contents: write. `contents: read` still lets the job read the Release,
  // so the whole build succeeds and only the upload 403s — desktop-v0.1.20 lost a signed,
  // notarized DMG that way.
  assert.match(workflow, /permissions:[\s\S]*contents: write/u);
  assert.match(workflow, /workflow_dispatch:[\s\S]*commit:[\s\S]*version:[\s\S]*bundled_runtime_revision:/u);
  assert.match(workflow, /workflow_call:[\s\S]*publish_release:[\s\S]*default: true/u);
  assert.match(
    workflow,
    /if: \$\{\{ inputs\.publish_release \}\}[\s\S]*publish-macos-release\.mjs/u,
  );
  assert.match(workflow, /actions\/upload-artifact@[0-9a-f]{40}/u);
  assert.match(
    workflow,
    /if: \$\{\{ !inputs\.publish_release \}\}[\s\S]*runtime\/desktop-bundled-source\.lock\.json/u,
  );

  const { required } = await import("./publish-macos-release.mjs")
    .then((module) => module.macosReleaseAssetNames("9.9.9"));
  // latest-mac.yml and the zip are what an installed copy updates through; without them the
  // Release is a one-time download rather than an update channel.
  assert.deepEqual(required, [
    "Cata-9.9.9-arm64.dmg",
    "Cata-9.9.9-arm64.zip",
    "Cata-9.9.9-arm64.zip.blockmap",
    "latest-mac.yml",
    "macos-signing-notarization-report.json",
  ]);
  assert.match(
    publisher,
    /const RELEASE_REPOSITORY = "RupertLuo\/catalyst-workbench-private"/u,
  );
  assert.match(publisher, /uploadDesktopReleaseAssets/u);
  assert.match(publisher, /DRAFT_RELEASE_ID/u);
  assert.match(publisher, /expected\.platforms\["darwin-arm64"\]\.inventory/u);
  assert.doesNotMatch(publisher, /--clobber/u);
});

test("macOS release workflow never places private credential bytes in command arguments", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-release-macos.yml", root),
    "utf8",
  );

  assert.doesNotMatch(workflow, /security import "\$\{\{ secrets\./u);
  assert.doesNotMatch(workflow, /--key "\$\{\{ secrets\./u);
  assert.doesNotMatch(workflow, /echo "\$\{\{ secrets\./u);
});

test("macOS publisher verifies the public Runtime lock and packaged copy before GitHub", async () => {
  const publisher = await readFile(
    new URL("scripts/release/github/publish-macos-release.mjs", root),
    "utf8",
  );
  assert.match(publisher, /verifyPublishedDesktopRuntimeLock/u);
  assert.match(publisher, /verifyPackagedDesktopRuntimeLock/u);
  assert.ok(
    publisher.indexOf("verifyPublishedDesktopRuntimeLock")
      < publisher.indexOf("uploadDesktopReleaseAssets({"),
  );
});

test("macOS release preserves the Runtime repositories' sibling layout and safe-directory contract", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-release-macos.yml", root),
    "utf8",
  );

  assert.match(workflow, /GIT_CONFIG_COUNT=3/u);
  assert.match(workflow, /GIT_CONFIG_VALUE_0=.*GITHUB_WORKSPACE/u);
  assert.match(workflow, /GIT_CONFIG_VALUE_1=.*catalyst-codex-private/u);
  assert.match(workflow, /GIT_CONFIG_VALUE_2=.*codex/u);
  assert.match(workflow, /git -c safe\.directory="\$GITHUB_WORKSPACE" rev-parse HEAD/u);
  assert.match(workflow, /repository: RupertLuo\/codex[\s\S]*path: codex/u);
  assert.doesNotMatch(workflow, /path: catalyst-codex-private\/codex/u);
});

test("macOS release reuses an integrity-verified persistent bundled Runtime", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-release-macos.yml", root),
    "utf8",
  );
  assert.match(workflow, /_catalyst-cache/u);
  assert.match(workflow, /desktop-bundled-runtime\/darwin-arm64/u);
  assert.match(workflow, /verify-desktop-bundled-runtime\.mjs/u);
  assert.match(workflow, /\.incoming-/u);
  assert.doesNotMatch(workflow, /bundled="\$RUNNER_TEMP\/catalyst-bundled-runtime"/u);
  assert.ok(
    workflow.indexOf("verify-desktop-bundled-runtime.mjs")
      < workflow.indexOf("build-runtime-release.sh"),
  );
});

test("macOS release keeps compilation and download caches outside the checkout", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-release-macos.yml", root),
    "utf8",
  );
  assert.match(workflow, /CARGO_TARGET_DIR/u);
  assert.match(workflow, /CATALYST_DOCUMENT_RUNTIME_CACHE_DIR/u);
  assert.match(workflow, /build\/darwin-arm64\/cargo-target-rust-1\.95\.0/u);
  assert.match(workflow, /downloads\/darwin-arm64\/document-runtime/u);
  assert.doesNotMatch(workflow, /CARGO_TARGET_DIR[^\n]*(?:bundled_runtime_revision|codex_revision)/u);
});

test("manual macOS release exposes formal async submit and single-shot finalize commands", async () => {
  const [packageSource, buildSource, finalizeSource, workflow] = await Promise.all([
    readFile(new URL("apps/desktop/package.json", root), "utf8"),
    readFile(new URL("scripts/release/desktop/build-macos-desktop.mjs", root), "utf8"),
    readFile(new URL("scripts/release/desktop/finalize-macos-desktop.mjs", root), "utf8"),
    readFile(new URL(".github/workflows/desktop-release-macos.yml", root), "utf8"),
  ]);
  const scripts = JSON.parse(packageSource).scripts;

  assert.equal(
    scripts["electron:pack:mac"],
    "node ../../scripts/release/desktop/build-macos-desktop.mjs",
  );
  assert.equal(
    scripts["electron:pack:mac:submit"],
    "node ../../scripts/release/desktop/build-macos-desktop.mjs --submit-only",
  );
  assert.equal(
    scripts["electron:pack:mac:finalize"],
    "node ../../scripts/run-without-release-credentials.mjs cross-env CATALYST_MACOS_RELEASE=1 "
      + "node ../../scripts/release/desktop/finalize-macos-desktop.mjs",
  );
  assert.match(buildSource, /CATALYST_MACOS_RELEASE:\s*"1"/u);
  assert.match(buildSource, /process\.argv\.includes\("--submit-only"\)/u);
  assert.match(buildSource, /await readReusableMacosDesktopNotarization/u);
  assert.match(buildSource, /submitMacosDesktopNotarization/u);
  assert.match(buildSource, /notarizeAndVerifyMacArtifacts/u);
  assert.match(finalizeSource, /finalizeMacosDesktopNotarization/u);
  assert.match(finalizeSource, /CATALYST_MACOS_RELEASE/u);
  assert.doesNotMatch(`${buildSource}\n${finalizeSource}`, /adhoc|identity:\s*"-"/iu);
  assert.ok(
    buildSource.indexOf("await readReusableMacosDesktopNotarization")
      < buildSource.indexOf("prepare-electron-vendor.mjs"),
    "pending evidence must be reused before rebuilding the Desktop artifact",
  );
  assert.match(workflow, /node scripts\/release\/desktop\/build-macos-desktop\.mjs\s*$/mu);
  assert.doesNotMatch(workflow, /electron:pack:mac:(?:submit|finalize)/u);
});
