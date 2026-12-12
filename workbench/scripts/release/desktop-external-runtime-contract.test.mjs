import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../", import.meta.url);

async function source(relative) {
  return readFile(new URL(relative, root), "utf8");
}

test("formal desktop releases keep exactly the approved large Runtime components external", async () => {
  const [partitioner, verifier] = await Promise.all([
    source("scripts/release/pack-single-desktop-runtime-component.py"),
    source("scripts/verify-packaged-catalyst.mjs"),
  ]);
  assert.match(partitioner, /"funasr": "funasr\/models"/u);
  assert.doesNotMatch(partitioner, /"python": "runtime\/python"/u);
  assert.match(verifier, /components.*funasr/su);
  assert.match(verifier, /schemaVersion !== 4/u);
  assert.match(verifier, /external Runtime was bundled/u);
});

test("startup prepares models without blocking and the Meeting gate keeps cache hits local", async () => {
  const [main, installer] = await Promise.all([
    source("apps/desktop/electron/main.mjs"),
    source("crates/release-runtime/src/desktop_component_install.rs"),
  ]);
  const bootstrapStart = main.indexOf("async function bootstrapDesktop()");
  const bootstrapEnd = main.indexOf("void bootstrapDesktop()", bootstrapStart);
  const bootstrapBody = main.slice(bootstrapStart, bootstrapEnd);
  assert.ok(main.indexOf("await resolveElectronVendor({") > bootstrapStart);
  assert.doesNotMatch(bootstrapBody, /await ensureDesktopModelsPrepared/u);
  assert.match(bootstrapBody, /void ensureDesktopModelsPrepared\(\)\.catch/u);
  assert.doesNotMatch(main, /createRuntimePreparationWindow|runtime-preparation:(?:action|state)/u);
  assert.match(main, /return gateMeetingTranscriptionStart\(request, \{/u);
  assert.match(main, /ensurePrepared: ensureDesktopModelsRecoveryPrepared/u);
  assert.match(main, /externalRuntimeRoot: modelRuntimeRoot/u);
  assert.match(main, /prepareFunasrModelConfig/u);
  const installComponent = installer.slice(installer.indexOf("async fn install_component"));
  assert.ok(
    installComponent.indexOf("if target.join(COMPLETION_NAME).is_file()")
      < installComponent.indexOf("download_component(client"),
  );
});

test("FaynoSync owns app updates while model installation remains an in-app background task", async () => {
  const [main, macBuilder, nsis, guide] = await Promise.all([
    source("apps/desktop/electron/main.mjs"),
    source("scripts/release/desktop/build-macos-desktop.mjs"),
    source("apps/desktop/build/installer.nsh"),
    source("docs/300-operations/360-runtime-components.md"),
  ]);
  assert.match(main, /from "electron-updater"/u);
  assert.doesNotMatch(macBuilder, /buildMacosNetworkPkg|\.pkg/u);
  assert.doesNotMatch(nsis, /install-desktop-runtime/u);
  assert.match(guide, /唯一允许外置的内容是[^\n]*`funasr\/models`/u);
  for (const term of [
    "模型变化", "不可变", "data-only", "客户端 cache",
    "首次下载", "不创建窗口", "回滚", "GC", "新增第二个外置 component",
  ]) assert.match(guide, new RegExp(term));
});

test("formal desktop packaging consumes a reviewed slim bundled root", async () => {
  const [preparer, macBuilder, windowsBuilder] = await Promise.all([
    source("scripts/prepare-electron-vendor.mjs"),
    source("scripts/release/desktop/build-macos-desktop.mjs"),
    source("scripts/release/desktop/build-windows-desktop.mjs"),
  ]);
  assert.match(preparer, /argument\("--bundled-runtime-root"\)/u);
  assert.match(preparer, /desktop-bundled-source\.lock\.json/u);
  assert.match(preparer, /validateDesktopBundledRuntime/u);
  assert.match(preparer, /CATALYST_LOCAL_PROTOCOL_IDENTITY/u);
  assert.match(preparer, /createProtocolBuildIdentity/u);
  assert.match(preparer, /assertCoreBinaryProtocolIdentity/u);
  assert.match(macBuilder, /--bundled-runtime-root/u);
  assert.match(windowsBuilder, /--bundled-runtime-root/u);
});

test("ad-hoc macOS packaging builds the same schema-v4 slim vendor required at startup", async () => {
  const [desktopPackage, adHocBuilder, preparer, builder] = await Promise.all([
    source("apps/desktop/package.json"),
    source("scripts/release/desktop/build-macos-adhoc.mjs"),
    source("scripts/prepare-electron-vendor.mjs"),
    source("apps/desktop/electron-builder.config.mjs"),
  ]);
  const scripts = JSON.parse(desktopPackage).scripts;
  assert.match(scripts["electron:pack:mac:adhoc"], /build-macos-adhoc\.mjs/u);
  assert.match(adHocBuilder, /"--external-runtime"/u);
  const stripModels = preparer.indexOf("await removePackagedFunAsrModels(incomingRoot);");
  assert.notEqual(stripModels, -1);
  assert.match(preparer, /removePackagedFunAsrModels\(incomingRoot\)/u);
  const adHocSigning = preparer.indexOf("await signMacAdHocTree(incomingRoot", stripModels);
  const manifest = preparer.indexOf("createPackagedBundledManifest(incomingRoot", stripModels);
  assert.ok(stripModels < adHocSigning && adHocSigning < manifest);
  assert.match(preparer, /platform === "darwin-arm64"/u);
  assert.match(preparer, /ownedRelativePrefixes: MACOS_ADHOC_RUNTIME_PREFIXES/u);
  assert.match(preparer, /createPackagedBundledManifest\(incomingRoot/u);
  assert.match(preparer, /schemaVersion: ELECTRON_VENDOR_SCHEMA_VERSION/u);
  assert.match(preparer, /componentSetId: desktopRuntimeSelection\.componentSetId/u);
  assert.match(preparer, /bundledSourceLock: identity/u);
  assert.match(preparer, /externalLockDigest: desktopRuntimeLockDigest/u);
  assert.match(preparer, /componentContentIds: Object\.fromEntries/u);
  assert.match(builder, /verifySlimCatalystPackage/u);
});

test("every public packaged entry prepares and verifies a schema-v4 vendor", async () => {
  const [desktopPackage, adHocMacBuilder, builder, windowsBuilder] = await Promise.all([
    source("apps/desktop/package.json"),
    source("scripts/release/desktop/build-macos-adhoc.mjs"),
    source("apps/desktop/electron-builder.config.mjs"),
    source("scripts/release/desktop/build-windows-desktop.mjs"),
  ]);
  const scripts = JSON.parse(desktopPackage).scripts;
  assert.match(scripts["electron:pack"], /prepare-electron-vendor\.mjs[^&]*--external-runtime/u);
  assert.match(scripts["electron:pack"], /run-without-release-credentials\.mjs pnpm build/u);
  assert.match(scripts["electron:pack"], /run-without-release-credentials\.mjs cross-env CATALYST_WORKBENCH_COMMIT= electron-builder/u);
  assert.match(scripts["electron:pack:mac:adhoc"], /build-macos-adhoc\.mjs/u);
  assert.match(adHocMacBuilder, /prepare-electron-vendor\.mjs/u);
  assert.match(adHocMacBuilder, /"--external-runtime"/u);
  assert.match(adHocMacBuilder, /\.\.\.withoutReleaseCredentials\(\)/u);
  assert.match(adHocMacBuilder, /await run\("pnpm", \["build"\]/u);
  assert.match(adHocMacBuilder, /"exec", "electron-builder"/u);
  assert.match(scripts["electron:pack:win"], /build-windows-desktop\.mjs/u);
  assert.match(windowsBuilder, /prepare-electron-vendor\.mjs/u);
  assert.match(windowsBuilder, /"--external-runtime"/u);
  assert.match(windowsBuilder, /\.\.\.withoutReleaseCredentials\(\)/u);
  assert.match(windowsBuilder, /await run\("pnpm", \["build"\]/u);
  assert.match(windowsBuilder, /"exec", "electron-builder"/u);
  const beforePack = builder.slice(
    builder.indexOf("beforePack:"),
    builder.indexOf("afterPack:"),
  );
  assert.match(beforePack, /verifySlimCatalystPackage/u);
  assert.doesNotMatch(beforePack, /if\s*\(externalRuntimePackage\)/u);
});

test("formal desktop packaging adds the locked FunASR engine but removes its models", async () => {
  const preparer = await source("scripts/prepare-electron-vendor.mjs");
  const formalStart = preparer.indexOf("async function prepareFormalVendor");
  assert.notEqual(formalStart, -1);
  const formal = preparer.slice(formalStart);
  assert.match(formal, /materializeFunAsrRelease/u);
  assert.match(formal, /rm\(path\.join\(incoming, "funasr", "models"\)/u);
  assert.doesNotMatch(formal, /stage-production-runtime/u);
  assert.doesNotMatch(formal, /buildDesktopRuntimeComponents/u);
  assert.doesNotMatch(formal, /signMacAdHocTree/u);
  assert.match(formal, /materializeLockedAssets/u);
  assert.match(formal, /desktop-runtime\.lock\.json/u);
});

test("formal releases fail closed without an explicit bundled Runtime root", async () => {
  const preparer = await source("scripts/prepare-electron-vendor.mjs");
  assert.match(
    preparer,
    /Formal Windows\/macOS vendor preparation requires --bundled-runtime-root/u,
  );
});

test("formal Windows packaging signs the bundled native tree after removing standalone Node", async () => {
  const [preparer, signer] = await Promise.all([
    source("scripts/prepare-electron-vendor.mjs"),
    source("scripts/packaging/platform/windows/sign-runtime-components.ps1"),
  ]);
  assert.match(
    preparer,
    /await removePackagedNodeRuntime\(incoming\);[\s\S]*?"-Component", "bundled"/u,
  );
  const bundledRoots = signer.match(
    /\$componentRoots = if \(\$Component -eq 'bundled'\) \{([\s\S]*?)\} elseif/u,
  )?.[1];
  assert.ok(bundledRoots);
  for (const root of ["bin", "runtime\\python", "runtime\\pandoc", "runtime\\powershell", "funasr"]) {
    assert.match(bundledRoots, new RegExp(root.replaceAll("\\", "\\\\")));
  }
  assert.doesNotMatch(bundledRoots, /runtime\\node/u);
});
