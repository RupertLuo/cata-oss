import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import builderConfig, { windowsRuntimeSignExclusions } from "../electron-builder.config.mjs";
import {
  MACOS_CATALYST_OWNED_RUNTIME_PREFIXES,
} from "../../../scripts/packaging/platform/macos/macos-code-signing.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("keeps bundled Runtime executables outside electron-builder signing", () => {
  const ignoredPatterns = Array.isArray(builderConfig.mac.signIgnore)
    ? builderConfig.mac.signIgnore
    : [builderConfig.mac.signIgnore].filter(Boolean);
  const ignored = ignoredPatterns.map((pattern) => new RegExp(pattern));

  const runtimePython = "/tmp/Cata Preview.app/Contents/Resources/catalyst/runtime/python/bin/python3";
  const electronExecutable = "/tmp/Cata Preview.app/Contents/MacOS/Cata Preview";

  assert.ok(ignored.some((pattern) => pattern.test(runtimePython)));
  assert.ok(ignored.every((pattern) => !pattern.test(electronExecutable)));
});

test("keeps the pre-signed macOS XLSX sidecar outside electron-builder signing", () => {
  const ignored = builderConfig.mac.signIgnore.map((pattern) => new RegExp(pattern));
  const sidecar = [
    "/tmp/Cata.app/Contents/Resources/app.asar.unpacked",
    "build/cata-office/native/xlsx-sidecar",
  ].join("/");
  assert.ok(ignored.some((pattern) => pattern.test(sidecar)));
});

test("preserves valid upstream Developer ID signatures in the macOS Runtime", () => {
  assert.deepEqual([...MACOS_CATALYST_OWNED_RUNTIME_PREFIXES], [
    "bin",
    "funasr",
    "runtime/python",
  ]);
});

test("verifies the model-external Cata tree after macOS signing", () => {
  assert.equal(typeof builderConfig.afterSign, "function");
  assert.match(builderConfig.afterSign.toString(), /verifySlimCatalystPackage/);
  assert.match(builderConfig.afterSign.toString(), /verifyMacAudioInputEntitlement/);
  assert.doesNotMatch(builderConfig.afterSign.toString(), /verify(?:Managed|FunAsr|PowerShell)RuntimeSmoke/);
  assert.doesNotMatch(builderConfig.afterSign.toString(), /restoreWindowsPowerShellRuntime/);
});

test("refreshes and verifies Cata Office after platform signing", () => {
  assert.match(builderConfig.afterSign.toString(), /refreshCataOfficeSidecarManifest/);
  assert.match(builderConfig.afterSign.toString(), /resolveCataOfficeEditorLayout/);
});

test("keeps pre-signed Windows Runtime executables byte-identical during Electron packaging", () => {
  assert.deepEqual(windowsRuntimeSignExclusions({
    files: [
      { path: "bin/catalyst-app-server.exe" },
      { path: "runtime/python/python.exe" },
      { path: "runtime/python/python312.dll" },
    ],
  }, "\\"), [
    "!\\resources\\catalyst\\bin\\catalyst-app-server.exe",
    "!\\resources\\catalyst\\runtime\\python\\python.exe",
  ]);
});

test("loads Windows signing exclusions from the packaged RunProfile vendor", () => {
  const config = fs.readFileSync(
    path.join(root, "apps/desktop/electron-builder.config.mjs"),
    "utf8",
  );
  assert.match(
    config,
    /loadWindowsRuntimeSignExclusions\(\s*path\.join\(\s*packagedVendorRoot,\s*"bundled-manifest\.json"/u,
  );
});

test("caps the signed macOS update ZIP below one GiB", () => {
  assert.equal(typeof builderConfig.afterAllArtifactBuild, "function");
  assert.match(builderConfig.afterAllArtifactBuild.toString(), /verifyMacUpdateArchiveSize/);
});

test("configures microphone access only on the signed macOS application", () => {
  assert.equal(builderConfig.mac.entitlements, "build/entitlements.mac.plist");
  assert.equal(builderConfig.mac.entitlementsInherit, "build/entitlements.mac.inherit.plist");
  assert.match(builderConfig.mac.extendInfo.NSMicrophoneUsageDescription, /会议|转录|麦克风/u);
});

test("declares the supported macOS compatibility floor", () => {
  assert.equal(builderConfig.mac.minimumSystemVersion, "13.5");
});

test("rejects packaging before Electron when the renderer bundle is absent", () => {
  assert.equal(typeof builderConfig.beforePack, "function");
});

test("formal macOS packaging is fail-closed and notarized", () => {
  const config = fs.readFileSync(
    path.join(root, "apps/desktop/electron-builder.config.mjs"),
    "utf8",
  );
  const desktopPackage = JSON.parse(fs.readFileSync(
    path.join(root, "apps/desktop/package.json"),
    "utf8",
  ));
  const formalMacosBuild = fs.readFileSync(
    path.join(root, "scripts/release/desktop/build-macos-desktop.mjs"),
    "utf8",
  );

  assert.match(config, /CATALYST_MACOS_RELEASE/);
  assert.match(config, /forceCodeSigning:\s*macosRelease\s*\|\|\s*windowsRelease/);
  assert.match(
    config,
    /notarize:\s*false/,
    "the release script notarizes the final outer DMG instead of the intermediate App ZIP",
  );
  assert.match(config, /APPLE_SIGNING_IDENTITY/);
  assert.match(desktopPackage.scripts["electron:pack:mac"], /build-macos-desktop\.mjs/u);
  assert.match(formalMacosBuild, /CATALYST_MACOS_RELEASE:\s*"1"/u);
});

test("formal vendor preparation signs Local Backend and rejects ad-hoc nested Mach-O files", () => {
  const preparation = fs.readFileSync(
    path.join(root, "scripts/prepare-electron-vendor.mjs"),
    "utf8",
  );

  assert.match(preparation, /signMacExecutable/);
  assert.match(preparation, /verifyMacDeveloperIdTree/);
  assert.match(preparation, /CATALYST_MACOS_RELEASE/);
});

test("formal vendor preparation signs the macOS XLSX sidecar before finalizing its manifest", () => {
  const preparation = fs.readFileSync(
    path.join(root, "scripts/prepare-electron-vendor.mjs"),
    "utf8",
  );
  const sign = preparation.indexOf("await signMacExecutable(cataOfficeSidecar");
  const refresh = preparation.indexOf("await refreshCataOfficeSidecarManifest");
  assert.ok(sign >= 0);
  assert.ok(refresh > sign);
});
